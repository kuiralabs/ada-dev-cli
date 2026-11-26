// Resolving "which wallet and which network am I acting on" — the preamble almost
// every money command shares.
//
// Extracted because five commands needed the same six steps, and a copy in each
// would drift. It also means the mainnet refusal and the address caching happen
// once rather than per command.

import type { Args } from './argv.ts';
import { flagValue } from './argv.ts';
import { loadConfig, resolveNetwork, type ResolvedNetwork } from './cli-config.ts';
import { configError } from './errors.ts';
import { loadWallet, rememberAddresses, type StoredWallet } from './wallet-store.ts';
import { makeProvider, makeLoadedProvider, openWallet, addressesOf, type Provider } from './mesh.ts';
import type { MeshWallet } from '@meshsdk/core';

export interface ActiveContext {
  network: ResolvedNetwork;
  provider: Provider;
  stored: StoredWallet;
  wallet: MeshWallet;
  payment: string;
  stake: string;
}

/**
 * Open the wallet this command should act on: an explicit name if given, otherwise
 * the active one.
 */
export async function openActive(args: Args, explicitName?: string): Promise<ActiveContext> {
  const config = loadConfig();
  const network = resolveNetwork(config, flagValue(args, 'network'));
  // Precedence: a positional argument, then --wallet, then the active wallet.
  //
  // --wallet is read here rather than per command because review found `balance`
  // and `utxos` ignoring it entirely: `balance --wallet bob` reported alice's
  // balance with ok:true, and `--wallet ghost` did the same instead of failing.
  // A flag that silently selects the wrong account is worse than one that does
  // not exist.
  const name = explicitName ?? flagValue(args, 'wallet') ?? config.activeWallet;
  if (!name) {
    throw configError(
      'no wallet selected',
      'create one with: ada wallet generate <name>, or select one with: ada wallet use <name>',
    );
  }

  const stored = loadWallet(name);
  const provider = await makeLoadedProvider(network, flagValue(args, 'head'));
  const wallet = await openWallet(stored, network, provider);
  const { payment, stake } = await addressesOf(wallet);
  rememberAddresses(stored, network.name, payment, stake);

  return { network, provider, stored, wallet, payment, stake };
}

/** Network and provider only, for commands that take a raw address. */
export function openNetwork(args: Args): { network: ResolvedNetwork; provider: Provider } {
  const network = resolveNetwork(loadConfig(), flagValue(args, 'network'));
  return { network, provider: makeProvider(network) };
}

/** A wallet as a reader sees it: its address on this network, with no key opened. */
export interface WatchingContext {
  network: ResolvedNetwork;
  provider: Provider;
  walletName: string;
  payment: string;
}

/**
 * The wallet this command reads about, without opening its key: the address
 * recorded for this network when there is one, so an encrypted wallet needs no
 * passphrase and an agent's home reads an offer beside a running proof. The key
 * is opened only to derive an address not yet recorded, which records it.
 */
export async function openWatching(args: Args, explicitName?: string): Promise<WatchingContext> {
  const config = loadConfig();
  const network = resolveNetwork(config, flagValue(args, 'network'));
  const name = explicitName ?? flagValue(args, 'wallet') ?? config.activeWallet;
  if (!name) {
    throw configError(
      'no wallet selected',
      'create one with: ada wallet generate <name>, or select one with: ada wallet use <name>',
    );
  }
  const recorded = loadWallet(name).addresses[network.name];
  if (recorded) return { network, provider: await makeLoadedProvider(network, flagValue(args, 'head')), walletName: name, payment: recorded };
  const opened = await openActive(args, name);
  return { network, provider: opened.provider, walletName: name, payment: opened.payment };
}
