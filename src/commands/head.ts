// A wallet's coins in and out of a Hydra head.
//
//   status    the head's state, and the wallet's coins in it
//   deposit   coins of the chain into the head: the head drafts the deposit,
//             the wallet signs it and submits it on the chain
//   withdraw  every coin the wallet holds in the head back to its address on
//             the chain: the wallet signs a transaction in the head paying them
//             to itself, and the head pays its outputs out on the chain
//
// Inside the head, everything else is the ordinary commands with `--head`:
// balance, utxos, transfer, asset send and swap.
//
// Each of deposit and withdraw shows what it would do, and does it only with
// `--yes`, as every command that spends does here.

import type { Args } from '../lib/argv.ts';
import { flagValue, hasFlag } from '../lib/argv.ts';
import { writeJson } from '../lib/json-output.ts';
import { usageError, AdaError } from '../lib/errors.ts';
import { EXIT_CHAIN_REJECTED, EXIT_INVALID_ARGS } from '../lib/exit-codes.ts';
import { openActive } from '../lib/active-wallet.ts';
import { HeadProvider } from '../lib/hydra-head.ts';
import { assertHeadOnNetwork, makeTxBuilder, meshNetworkName, withoutCostModelNoise, type ChainProvider } from '../lib/mesh.ts';
import { parseAssetSpec, totalOf } from './swap.ts';
import { withMinValue } from '../lib/tx-common.ts';
import { fields, heading, ok, warn } from '../ui/format.ts';
import type { UTxO } from '@meshsdk/common';

const SUBCOMMANDS = ['status', 'deposit', 'withdraw'] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

export default async function head(args: Args): Promise<void> {
  const [sub] = args.positionals;
  if (!sub) throw usageError('head needs a subcommand', `one of: ${SUBCOMMANDS.join(', ')}`);
  if (!(SUBCOMMANDS as readonly string[]).includes(sub)) {
    throw usageError(`unknown head subcommand: ${sub}`, `one of: ${SUBCOMMANDS.join(', ')}`);
  }
  const url = flagValue(args, 'head');
  if (!url) throw usageError(`head ${sub} needs --head <url>`, 'the address of the head\'s node, or of the proxy in front of it');
  // The wallet as it stands on the chain; the head beside it.
  const chainArgs: Args = { ...args, flags: Object.fromEntries(Object.entries(args.flags).filter(([name]) => name !== 'head')) };
  const ctx = await openActive(chainArgs, flagValue(args, 'wallet'));
  const inHead = await new HeadProvider(url, ctx.provider as ChainProvider).load();
  await assertHeadOnNetwork(inHead, ctx.network);
  const mine = await inHead.fetchAddressUTxOs(ctx.payment);
  const json = hasFlag(args, 'json');

  switch (sub as Subcommand) {
    case 'status': {
      const state = await inHead.state();
      if (json) return writeJson({ state, address: ctx.payment, coins: mine.length, holds: totalOf(mine) });
      process.stdout.write(heading('Hydra head') + '\n' + fields([
        ['state', state],
        ['coins of yours', String(mine.length)],
        ...totalOf(mine).map((a): [string, string] => [a.unit, a.quantity]),
      ]) + '\n');
      return;
    }
    case 'deposit': return deposit(args, ctx, inHead, json);
    case 'withdraw': return withdraw(args, ctx, inHead, mine, json);
  }
}

type Context = Awaited<ReturnType<typeof openActive>>;

/** Coins of the chain covering what is asked, each taken whole: a deposit moves coins, not parts of them. */
export function coinsCovering(coins: readonly UTxO[], wanted: ReadonlyArray<{ unit: string; quantity: string }>): UTxO[] {
  const need = new Map(wanted.map((a) => [a.unit, BigInt(a.quantity)]));
  const chosen: UTxO[] = [];
  for (const coin of coins) {
    if ([...need.values()].every((q) => q <= 0n)) break;
    if (!coin.output.amount.some((a) => (need.get(a.unit) ?? 0n) > 0n)) continue;
    chosen.push(coin);
    for (const a of coin.output.amount) if (need.has(a.unit)) need.set(a.unit, (need.get(a.unit) ?? 0n) - BigInt(a.quantity));
  }
  const short = [...need].find(([, q]) => q > 0n);
  if (short) {
    throw new AdaError('insufficient_for_deposit', `the wallet cannot cover the deposit: short ${short[1]} of ${short[0]}`, EXIT_CHAIN_REJECTED);
  }
  return chosen;
}

async function deposit(args: Args, ctx: Context, inHead: HeadProvider, json: boolean): Promise<void> {
  const giveSpec = flagValue(args, 'give');
  if (!giveSpec) throw usageError('head deposit needs --give', 'example: ada head deposit --head <url> --give 20ADA');
  // Exactly what is asked goes in, with the ADA the ledger requires beside an asset; the rest of the coins it is taken
  // from comes back on the chain.
  const asked = parseAssetSpec(giveSpec);
  const problem = depositProblem(asked);
  if (problem) throw new AdaError('deposit_invalid', problem, EXIT_INVALID_ARGS);
  const onlyAda = asked.every((a) => a.unit === 'lovelace');
  const params = await ctx.provider.fetchProtocolParameters();
  let goesIn = withMinValue(ctx.payment, asked, params.coinsPerUtxoSize);
  // ADA beside an asset is the ledger's to require; an amount of ADA on its own is the owner's, never raised.
  if (onlyAda && goesIn.adaAttached > 0n) {
    throw new AdaError('deposit_too_low', `a deposit of ADA alone must be at least ${lovelaceOf(goesIn.amount)} lovelace, the least a coin may hold`, EXIT_INVALID_ARGS);
  }
  let coins = coinsCovering(await ctx.wallet.getUtxos(), goesIn.amount);
  if (!hasFlag(args, 'yes')) {
    if (json) return writeJson({ dryRun: true, coins: coins.map(ref), deposits: goesIn.amount, adaAttached: goesIn.adaAttached.toString() });
    process.stdout.write(warn('dry run: this would go into the head, the rest of its coins staying on the chain; add --yes to deposit it') + '\n'
      + fields(goesIn.amount.map((a): [string, string] => [a.unit, a.quantity])) + '\n');
    return;
  }
  let draft = await inHead.draftDeposit(coins, blueprintOf(ctx, inHead, coins, goesIn.amount), ctx.payment);
  if (typeof draft !== 'string' && onlyAda) {
    throw new AdaError('deposit_too_low', `the head takes a deposit of at least ${draft.tooLow} lovelace`, EXIT_INVALID_ARGS);
  }
  if (typeof draft !== 'string') {
    // Asked once more with the ADA beside the asset raised to the head's own floor, which the result reports.
    goesIn = { amount: withLovelace(goesIn.amount, draft.tooLow), adaAttached: goesIn.adaAttached + draft.tooLow - lovelaceOf(goesIn.amount) };
    coins = coinsCovering(await ctx.wallet.getUtxos(), goesIn.amount);
    draft = await inHead.draftDeposit(coins, blueprintOf(ctx, inHead, coins, goesIn.amount), ctx.payment);
    if (typeof draft !== 'string') throw new AdaError('head_refused', `the head refused the deposit as too low, even at ${draft.tooLow} lovelace`, EXIT_CHAIN_REJECTED);
  }
  const txHash = await submitDeposit(ctx, inHead, coins, goesIn.amount, draft);
  if (json) return writeJson({ deposited: true, txHash, coins: coins.map(ref), deposits: goesIn.amount, adaAttached: goesIn.adaAttached.toString(), next: 'the head holds it once the chain settles the deposit and its deposit period passes: ada head status --head <url>' });
  process.stdout.write(ok(`deposit submitted — ${txHash}`) + '\n');
}

async function withdraw(args: Args, ctx: Context, inHead: HeadProvider, mine: UTxO[], json: boolean): Promise<void> {
  if (mine.length === 0) throw new AdaError('nothing_in_head', 'this wallet holds nothing in the head', EXIT_CHAIN_REJECTED);
  const moves = totalOf(mine);
  if (!hasFlag(args, 'yes')) {
    if (json) return writeJson({ dryRun: true, coins: mine.map(ref), withdraws: moves });
    process.stdout.write(warn('dry run: every coin of yours in the head would come back to your address; add --yes') + '\n'
      + fields(moves.map((a): [string, string] => [a.unit, a.quantity])) + '\n');
    return;
  }
  // One output, to the wallet itself, of everything it holds in the head: the change, since the head's rules charge
  // no fee. An explicit output of it all left the builder no change and it refused ("UTxO Fully Depleted").
  const builder = makeTxBuilder(inHead);
  for (const coin of mine) builder.txIn(coin.input.txHash, coin.input.outputIndex, coin.output.amount, coin.output.address);
  builder.changeAddress(ctx.payment).setNetwork(meshNetworkName(ctx.network.name));
  const unsigned = await withoutCostModelNoise(() => builder.complete());
  const signed = await ctx.wallet.signTx(unsigned, true);
  await inHead.withdraw(signed);
  const { resolveTxHash } = await import('@meshsdk/core');
  const id = resolveTxHash(signed);
  if (json) return writeJson({ withdrawing: true, id, coins: mine.map(ref), withdraws: moves, next: 'the head pays them out on the chain: ada balance' });
  process.stdout.write(ok(`withdrawal asked — ${id}`) + '\n');
}

/** How many times a deposit is drafted again when the operator's fee coin it used was spent meanwhile. */
const DEPOSIT_TRIES = 3;
/** How long to wait before drafting again: about a block on preprod. */
const DEPOSIT_RETRY_MS = 25_000;

/**
 * Signs and submits a drafted deposit. The head co-funds each deposit from one fee coin of its operator, and drafts the
 * next with the same coin before the chain has settled the last: the chain then refuses the second as spending a coin
 * already spent (live on preprod, 26 Nov). That coin is the operator's, not this wallet's, so the deposit is drafted
 * again after a block, up to DEPOSIT_TRIES times; a coin of this wallet's already spent is a real refusal.
 */
async function submitDeposit(ctx: Context, inHead: HeadProvider, coins: readonly UTxO[], goesIn: Array<{ unit: string; quantity: string }>, first: string): Promise<string> {
  const ours = new Set(coins.map(ref));
  let draft = first;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await inHead.submitOnChain(await ctx.wallet.signTx(draft, true));
    } catch (error) {
      const spent = error instanceof AdaError && error.code === 'head_refused' ? (error.detail ?? '').split(',').filter(Boolean) : [];
      const operatorsOnly = spent.length > 0 && spent.every((input) => !ours.has(input));
      if (!operatorsOnly || attempt >= DEPOSIT_TRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, DEPOSIT_RETRY_MS));
      const again = await inHead.draftDeposit(coins, blueprintOf(ctx, inHead, coins, goesIn), ctx.payment);
      if (typeof again !== 'string') throw error;
      draft = again;
    }
  }
}

/** Why a deposit asks for nothing that can go into a head, or null: every amount it names must be more than zero. */
export function depositProblem(asked: ReadonlyArray<{ unit: string; quantity: string }>): string | null {
  const nothing = asked.filter((a) => BigInt(a.quantity) <= 0n).map((a) => (a.unit === 'lovelace' ? 'ADA' : a.unit));
  return nothing.length === 0 ? null : `a deposit moves something: ${nothing.join(', ')} is asked for as nothing`;
}

/** The deposit's blueprint: the coins it takes, and one output to the wallet of exactly what goes in; unbalanced, with no fee. */
function blueprintOf(ctx: Context, inHead: HeadProvider, coins: readonly UTxO[], goesIn: Array<{ unit: string; quantity: string }>): string {
  const builder = makeTxBuilder(inHead);
  for (const coin of coins) builder.txIn(coin.input.txHash, coin.input.outputIndex, coin.output.amount, coin.output.address);
  return builder.txOut(ctx.payment, goesIn).setNetwork(meshNetworkName(ctx.network.name)).completeUnbalanced();
}

const lovelaceOf = (assets: ReadonlyArray<{ unit: string; quantity: string }>): bigint =>
  assets.filter((a) => a.unit === 'lovelace').reduce((total, a) => total + BigInt(a.quantity), 0n);

/** The same assets with their ADA set to `lovelace`. */
function withLovelace(assets: ReadonlyArray<{ unit: string; quantity: string }>, lovelace: bigint): Array<{ unit: string; quantity: string }> {
  return [{ unit: 'lovelace', quantity: lovelace.toString() }, ...assets.filter((a) => a.unit !== 'lovelace')];
}

const ref = (coin: UTxO): string => `${coin.input.txHash}#${coin.input.outputIndex}`;
