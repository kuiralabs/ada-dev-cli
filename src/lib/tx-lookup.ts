// Where the chain recorded a transaction: its block, the block's time, and the
// fee it paid.
//
// MeshJS reads a transaction through the provider's transaction-details query,
// which every provider serves except DijkstraNet's Koios (no `tx_info`, run on
// 22 Nov 2026). There, a transaction's block is found from how many blocks
// confirm it, counted back from the tip, and checked against the block's own
// list of transactions, since a block can arrive between the two reads. Its fee
// is not served there, so it is reported missing, and why.

import { KoiosProvider } from '@meshsdk/core';
import type { Provider } from './mesh.ts';
import { fetchTip } from './mesh.ts';
import { koiosBaseUrl } from './cli-config.ts';
import type { ResolvedNetwork } from './cli-config.ts';
import { KOIOS_ENDPOINTS } from './constants.ts';
import { resolveSlotConfig, slotToMs } from './slot-config.ts';

/** How long one chain-service request may take. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Why a fee is missing where the chain service does not serve a transaction's details. */
export const FEE_NOT_SERVED = "this network's chain service does not serve a transaction's fee";

export interface OnChain {
  slot?: number;
  /** The block's height. */
  block?: number;
  blockHash?: string;
  /** When the block was made, ISO 8601. */
  blockTime?: string;
  /** The fee it paid, in lovelace; undefined with `feeUnavailable` saying why. */
  feeLovelace?: string;
  feeUnavailable?: string;
  /** How many blocks confirm it, counting its own. */
  confirmations?: number;
}

/** Where the chain recorded `hash`, or undefined while it has not. */
export async function confirmedAt(
  provider: Provider, network: ResolvedNetwork, hash: string,
): Promise<OnChain | undefined> {
  if (provider instanceof KoiosProvider) {
    const base = koiosBaseUrl(network);
    const confirmations = await koiosConfirmations(base, hash);
    if (confirmations === undefined) return undefined;
    const details = await fromTxInfo(provider, network, hash);
    if (!details) return { ...await fromBlocks(provider, base, hash, confirmations), confirmations };
    // MeshJS's Koios details name the block by hash only; its height is the block's own.
    const height = details.block ?? (details.blockHash ? await koiosBlockHeight(base, details.blockHash) : undefined);
    return { ...details, ...(height !== undefined ? { block: height } : {}), confirmations };
  }
  return fromTxInfo(provider, network, hash);
}

/**
 * From the provider's transaction details. Providers disagree on the shape:
 * Yaci returns `{fees, hash, slot}` with no block height at all, so presence of
 * a record whose `hash` matches is the confirmation, and the rest is detail.
 */
async function fromTxInfo(provider: Provider, network: ResolvedNetwork, hash: string): Promise<OnChain | undefined> {
  let info: { hash?: unknown; slot?: unknown; block?: unknown; blockHeight?: unknown; fees?: unknown };
  try {
    info = await provider.fetchTxInfo(hash) as typeof info;
  } catch {
    // Not found is the ordinary answer for something still in flight, and every
    // provider spells it differently. Absence is the signal, not the wording.
    return undefined;
  }
  if (!info || String(info.hash ?? '').toLowerCase() !== hash) return undefined;
  const slot = positive(info.slot);
  const block = positive(info.blockHeight);
  const blockHash = typeof info.block === 'string' && /^[0-9a-f]{64}$/i.test(info.block) ? info.block.toLowerCase() : undefined;
  const fee = typeof info.fees === 'string' || typeof info.fees === 'number' ? String(info.fees) : undefined;
  return {
    ...(slot !== undefined ? { slot } : {}),
    ...(block !== undefined ? { block } : {}),
    ...(blockHash ? { blockHash } : {}),
    ...(slot !== undefined ? await timeOfSlot(provider, network, slot) : {}),
    ...(fee !== undefined && /^\d+$/.test(fee) ? { feeLovelace: fee } : { feeUnavailable: 'the chain service did not say the fee' }),
  };
}

/** When a slot began, by the network's timing, only when that timing agrees with the tip. */
async function timeOfSlot(provider: Provider, network: ResolvedNetwork, slot: number): Promise<{ blockTime?: string }> {
  try {
    const tip = await fetchTip(provider);
    if (tip.slot === null) return {};
    const timing = await resolveSlotConfig(network, { slot: tip.slot, time: tip.time });
    return timing.verified ? { blockTime: new Date(slotToMs(slot, timing.config)).toISOString() } : {};
  } catch {
    return {};
  }
}

/** How many blocks confirm `hash` on a Koios; undefined while none does. */
async function koiosConfirmations(base: string, hash: string): Promise<number | undefined> {
  const rows = await koios(base, KOIOS_ENDPOINTS.txStatus, { _tx_hashes: [hash] }) as { num_confirmations?: unknown }[];
  return positive(rows[0]?.num_confirmations);
}

/** A block's height, read from the block itself. */
async function koiosBlockHeight(base: string, blockHash: string): Promise<number | undefined> {
  const rows = await koios(base, `${KOIOS_ENDPOINTS.blocks}?hash=eq.${blockHash}&select=block_height`) as { block_height?: unknown }[];
  return positive(rows[0]?.block_height);
}

interface KoiosBlock { hash: string; block_height: number; block_time: number; abs_slot: number }

/** The block holding `hash`, found from its confirmations and checked against the block's own transactions. */
async function fromBlocks(provider: Provider, base: string, hash: string, confirmations: number): Promise<OnChain> {
  const tip = await fetchTip(provider);
  const unplaced: OnChain = { feeUnavailable: FEE_NOT_SERVED };
  if (tip.height === null) return unplaced;
  const counted = tip.height - confirmations + 1;
  // A block made between the two reads moves the count by one either way.
  for (const height of [counted, counted - 1, counted + 1]) {
    const blocks = await koios(base, `${KOIOS_ENDPOINTS.blocks}?block_height=eq.${height}&select=hash,block_height,block_time,abs_slot`) as KoiosBlock[];
    const block = blocks[0];
    if (!block) continue;
    const txs = await koios(base, KOIOS_ENDPOINTS.blockTxs, { _block_hashes: [block.hash] }) as { tx_hash?: string }[];
    if (!txs.some((t) => t.tx_hash?.toLowerCase() === hash)) continue;
    return {
      slot: block.abs_slot,
      block: block.block_height,
      blockHash: block.hash,
      blockTime: new Date(block.block_time * 1000).toISOString(),
      feeUnavailable: FEE_NOT_SERVED,
    };
  }
  return unplaced;
}

/** One Koios request: a GET, or a POST when `body` is given. Sends a token only when ADA_KOIOS_TOKEN is set. */
async function koios(base: string, path: string, body?: unknown): Promise<unknown[]> {
  const token = process.env.ADA_KOIOS_TOKEN;
  const res = await fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`the chain service answered ${res.status} to ${path}`);
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

function positive(value: unknown): number | undefined {
  const n = Number(value ?? NaN);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
