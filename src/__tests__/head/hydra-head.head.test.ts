// A swap inside a Hydra head, through the same commands as on the chain.
//
// A real hydra-node 2.4.2 runs an offline head (no chain behind it) holding two
// fresh wallets' coins: the maker's ADA and asset A, the taker's ADA and asset B.
// The maker builds an offer with `--head`, the taker inspects, signs and submits
// it with `--head`, and the head's coins must then be exactly swapped, with no
// fee taken, since a head's ledger charges none.
//
// The time still comes from preprod (a head has no blocks), so this needs Docker
// with the hydra-node image and preprod's public Koios:
//
//   docker pull ghcr.io/cardano-scaling/hydra-node:2.4.2
//   npm run test:head
//
// Deposits and withdrawals are not here: they need a head with a chain behind it (an offline head never answers a
// withdrawal, having no chain to pay it out on). They were run live on preprod, 26 Nov.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', '..', 'ada.ts');
const IMAGE = 'ghcr.io/cardano-scaling/hydra-node:2.4.2';
const CONTAINER = `ada-head-test-${process.pid}`;
const API_PORT = 14_500 + (process.pid % 400);
const HEAD = `http://127.0.0.1:${API_PORT}`;
const TIMEOUT_MS = 300_000;

/** Two made-up assets: the head's ledger checks values, not where an asset was minted. */
const POLICY = 'a'.repeat(56);
const ASSET_A = `${POLICY}${Buffer.from('CityGold').toString('hex')}`;
const ASSET_B = `${POLICY}${Buffer.from('CitySilk').toString('hex')}`;

const home = mkdtempSync(join(tmpdir(), 'ada-head-home-'));
const work = mkdtempSync(join(tmpdir(), 'ada-head-work-'));

/** The CLI as a user runs it, in its own home folder, parsed as its JSON contract. */
function ada(args: string[], wallet?: string): Record<string, any> {
  const argv = [...args, '--network', 'preprod', ...(wallet ? ['--wallet', wallet] : []), '--json'];
  try {
    return JSON.parse(execFileSync('npx', ['tsx', CLI, ...argv], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000,
      env: { ...process.env, HOME: home, ADA_WALLET_PASSPHRASE: '' },
    }));
  } catch (err) {
    const failure = err as { stdout?: string; stderr?: string };
    throw new Error(`ada ${args.join(' ')} failed: ${failure.stdout ?? ''} ${failure.stderr ?? ''}`.trim());
  }
}

/** The CLI's refusal, as its JSON contract writes it on stdout; throws if the command did not fail. */
function refusal(args: string[]): Record<string, any> {
  try {
    execFileSync('npx', ['tsx', CLI, ...args, '--network', 'preprod', '--json'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, env: { ...process.env, HOME: home },
    });
  } catch (err) {
    return JSON.parse((err as { stdout?: string }).stdout ?? '{}');
  }
  throw new Error(`ada ${args.join(' ')} succeeded, and was expected to refuse`);
}

function headUtxo(): Record<string, { address: string; value: Record<string, any> }> {
  return JSON.parse(execFileSync('curl', ['-sf', `${HEAD}/snapshot/utxo`], { encoding: 'utf8', timeout: 10_000 }));
}

/** What an address holds in the head: lovelace, and each asset by its unit. */
function holdings(address: string): Record<string, bigint> {
  const held: Record<string, bigint> = {};
  for (const out of Object.values(headUtxo()).filter((o) => o.address === address)) {
    for (const [policy, entry] of Object.entries(out.value)) {
      if (policy === 'lovelace') held.lovelace = (held.lovelace ?? 0n) + BigInt(entry as number);
      else for (const [name, quantity] of Object.entries(entry as Record<string, number>)) {
        held[`${policy}${name}`] = (held[`${policy}${name}`] ?? 0n) + BigInt(quantity);
      }
    }
  }
  return held;
}

async function headAnswers(): Promise<boolean> {
  for (let tries = 0; tries < 60; tries += 1) {
    try {
      execFileSync('curl', ['-sf', `${HEAD}/snapshot/utxo`], { stdio: 'ignore', timeout: 5_000 });
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  return false;
}

let maker = '';
let taker = '';

beforeAll(async () => {
  try {
    execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' });
  } catch {
    throw new Error(`the head test needs Docker and the hydra-node image: docker pull ${IMAGE}`);
  }
  ada(['wallet', 'generate', 'maker']);
  ada(['wallet', 'generate', 'taker']);
  maker = ada(['wallet', 'info'], 'maker').paymentAddress;
  taker = ada(['wallet', 'info'], 'taker').paymentAddress;

  cpSync(join(HERE, 'fixtures'), work, { recursive: true });
  const name = (unit: string) => unit.slice(56);
  writeFileSync(join(work, 'utxo.json'), JSON.stringify({
    [`${'1'.repeat(64)}#0`]: { address: maker, value: { lovelace: 50_000_000, [POLICY]: { [name(ASSET_A)]: 10 } } },
    [`${'2'.repeat(64)}#0`]: { address: taker, value: { lovelace: 50_000_000, [POLICY]: { [name(ASSET_B)]: 8 } } },
  }));
  execFileSync('docker', ['run', '--rm', '-v', `${work}:/w`, IMAGE, 'gen-hydra-key', '--output-file', '/w/hydra'], { stdio: 'ignore' });
  execFileSync('docker', ['run', '-d', '--name', CONTAINER, '-p', `127.0.0.1:${API_PORT}:4001`, '-v', `${work}:/w`, IMAGE,
    '--offline-head-seed', '0001', '--initial-utxo', '/w/utxo.json', '--ledger-genesis', '/w/preprod-shelley-genesis.json',
    '--ledger-protocol-parameters', '/w/head-protocol-parameters.json', '--hydra-signing-key', '/w/hydra.sk',
    '--persistence-dir', '/w/persistence', '--api-host', '0.0.0.0'], { stdio: 'ignore' });
  if (!(await headAnswers())) throw new Error(`the offline head did not answer at ${HEAD}: docker logs ${CONTAINER}`);
}, TIMEOUT_MS);

afterAll(() => {
  execFileSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' });
});

describe('a swap inside a Hydra head', () => {
  it('reads each wallet\'s coins from the head, not the chain, where these fresh wallets hold nothing', () => {
    const balance = ada(['balance', '--head', HEAD], 'maker');
    expect(balance).toMatchObject({ address: maker, lovelace: '50000000', assets: [{ unit: ASSET_A, quantity: '10' }] });
  }, TIMEOUT_MS);

  it('says the head is open and exactly what the wallet holds in it', () => {
    const status = ada(['head', 'status', '--head', HEAD], 'taker');
    expect(status).toMatchObject({ state: 'Open', address: taker, coins: 1 });
    expect(status.holds).toEqual([{ unit: 'lovelace', quantity: '50000000' }, { unit: ASSET_B, quantity: '8' }]);
  }, TIMEOUT_MS);

  let signedOffer = '';

  it('swaps the two assets exactly, the ADA untouched, with no fee', () => {
    const built = ada(['swap', 'build', '--with', taker, '--give', `${ASSET_A}:10`, '--want', `${ASSET_B}:8`, '--yes', '--head', HEAD], 'maker');
    const before = ada(['swap', 'inspect', built.offer, '--head', HEAD], 'taker');
    expect(before).toMatchObject({ takeable: true, spentCoins: [] });
    const signed = ada(['swap', 'sign', built.offer, '--yes', '--head', HEAD], 'taker');
    const submitted = ada(['swap', 'submit', signed.offer, '--head', HEAD], 'taker');
    signedOffer = signed.offer;

    expect(submitted.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(submitted.txHash).toBe(signed.id);
    expect(holdings(maker)).toEqual({ lovelace: 50_000_000n, [ASSET_B]: 8n });
    expect(holdings(taker)).toEqual({ lovelace: 50_000_000n, [ASSET_A]: 10n });
  }, TIMEOUT_MS);

  it('reports a swap already taken as no longer takeable, its coins spent in the head', () => {
    const after = ada(['swap', 'inspect', signedOffer, '--head', HEAD], 'taker');
    expect(after.takeable).toBe(false);
    expect(after.spentCoins).toHaveLength(2);
  }, TIMEOUT_MS);

  it('refuses to read an offer made in the head on the chain, where its coins would look spent, pointing at --head', () => {
    expect(refusal(['swap', 'inspect', signedOffer, '--wallet', 'taker'])).toMatchObject({ ok: false, code: 'offer_in_head' });
  }, TIMEOUT_MS);

  it('refuses to submit the same swap twice, the head keeping the coins it moved once', () => {
    expect(refusal(['swap', 'submit', signedOffer, '--head', HEAD, '--wallet', 'taker'])).toMatchObject({ ok: false, code: 'offer_coins_spent' });
    expect(holdings(taker)).toEqual({ lovelace: 50_000_000n, [ASSET_A]: 10n });
  }, TIMEOUT_MS);

  it('signs and submits in one run with --submit, the swap back as exact, with no fee', () => {
    // The maker now holds the 8 it was given and offers them back for the 10.
    const built = ada(['swap', 'build', '--with', taker, '--give', `${ASSET_B}:8`, '--want', `${ASSET_A}:10`, '--yes', '--head', HEAD], 'maker');
    const done = ada(['swap', 'sign', built.offer, '--yes', '--submit', '--head', HEAD], 'taker');
    expect(done).toMatchObject({ signed: true, submitted: true });
    expect(done.txHash).toBe(done.id);
    expect(holdings(maker)).toEqual({ lovelace: 50_000_000n, [ASSET_A]: 10n });
    expect(holdings(taker)).toEqual({ lovelace: 50_000_000n, [ASSET_B]: 8n });
  }, TIMEOUT_MS);

  it('throws the head\'s own reason for a transaction it cannot read, never answering as if it were taken', async () => {
    const { HeadProvider } = await import('../../lib/hydra-head.ts');
    const { KoiosProvider } = await import('@meshsdk/core');
    const head = new HeadProvider(HEAD, new KoiosProvider('preprod'), {});
    // A transaction body with none of its required fields: the head's node cannot decode it, and says so in prose.
    await expect(head.submitTx('84a0a0f5f6')).rejects.toMatchObject({ code: 'head_refused', message: expect.stringContaining('DecoderErrorDeserialiseFailure') });
  }, TIMEOUT_MS);

  it('is refused by a command that reads no wallet, rather than ignored', () => {
    // A transaction's status is the chain's to say; a head keeps no history, so `tx status` takes no --head.
    expect(refusal(['tx', 'status', '0'.repeat(64), '--head', HEAD])).toMatchObject({ ok: false, code: 'unknown_flag' });
  }, TIMEOUT_MS);
});
