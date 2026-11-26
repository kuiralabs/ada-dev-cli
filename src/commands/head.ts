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
import { EXIT_CHAIN_REJECTED } from '../lib/exit-codes.ts';
import { openActive } from '../lib/active-wallet.ts';
import { HeadProvider } from '../lib/hydra-head.ts';
import { makeTxBuilder, meshNetworkName, withoutCostModelNoise, type ChainProvider } from '../lib/mesh.ts';
import { parseAssetSpec, totalOf } from './swap.ts';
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
  const coins = coinsCovering(await ctx.wallet.getUtxos(), parseAssetSpec(giveSpec));
  const moves = totalOf(coins);
  if (!hasFlag(args, 'yes')) {
    if (json) return writeJson({ dryRun: true, coins: coins.map(ref), deposits: moves });
    process.stdout.write(warn('dry run: these coins would go into the head whole; add --yes to deposit them') + '\n'
      + fields(moves.map((a): [string, string] => [a.unit, a.quantity])) + '\n');
    return;
  }
  const draft = await inHead.draftDeposit(coins);
  const signed = await ctx.wallet.signTx(draft, true);
  const txHash = await ctx.wallet.submitTx(signed);
  if (json) return writeJson({ deposited: true, txHash, coins: coins.map(ref), deposits: moves, next: 'the head holds them once the chain settles the deposit: ada head status --head <url>' });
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
  // One output, to the wallet itself, of everything it holds in the head: the head's rules charge no fee.
  const builder = makeTxBuilder(inHead);
  for (const coin of mine) builder.txIn(coin.input.txHash, coin.input.outputIndex, coin.output.amount, coin.output.address);
  builder.txOut(ctx.payment, moves).changeAddress(ctx.payment).setNetwork(meshNetworkName(ctx.network.name));
  const unsigned = await withoutCostModelNoise(() => builder.complete());
  const signed = await ctx.wallet.signTx(unsigned, true);
  await inHead.withdraw(signed);
  const { resolveTxHash } = await import('@meshsdk/core');
  const id = resolveTxHash(signed);
  if (json) return writeJson({ withdrawing: true, id, coins: mine.map(ref), withdraws: moves, next: 'the head pays them out on the chain: ada balance' });
  process.stdout.write(ok(`withdrawal asked — ${id}`) + '\n');
}

const ref = (coin: UTxO): string => `${coin.input.txHash}#${coin.input.outputIndex}`;
