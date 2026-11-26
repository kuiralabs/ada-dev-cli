// Two-party atomic swap.
//
// The capability this tool exists for. On Cardano a swap needs **no smart
// contract**: one transaction is built from both parties' inputs and requires both
// signatures, so either both sides move or nothing does. That is a ledger
// primitive, not something to deploy.
//
// The flow, and why it is four commands rather than one:
//
//   build    the maker constructs the transaction and partially signs it
//   inspect  the taker sees exactly what it does — separate from signing on
//            purpose, because a received offer is untrusted input and
//            understanding one must be possible repeatedly, from a script, with
//            no signature anywhere near it
//   sign     the taker adds their signature
//   submit   either party sends it
//
// Transport is not this tool's problem. The offer is a blob; moving it between
// parties is the calling application's decision.

import type { Args } from '../lib/argv.ts';
import { hasFlag, flagValue } from '../lib/argv.ts';
import { writeJson } from '../lib/json-output.ts';
import { usageError, AdaError } from '../lib/errors.ts';
import { EXIT_CHAIN_REJECTED } from '../lib/exit-codes.ts';
import { openActive, openWatching } from '../lib/active-wallet.ts';
import { makeTxBuilder, meshNetworkName, withoutCostModelNoise, fetchTip, type Provider } from '../lib/mesh.ts';
import { HeadProvider } from '../lib/hydra-head.ts';
import type { ResolvedNetwork } from '../lib/cli-config.ts';
import { parseDuration } from '../lib/validity.ts';
import { resolveSlotConfig, slotToMs } from '../lib/slot-config.ts';
import { noUtxosError, translateBuildFailure, assertMeetsMinValue, withMinValue, assertRecipient, signAndSubmit } from '../lib/tx-common.ts';
import { resolveTxHash } from '@meshsdk/core';
import { adaToLovelace, lovelaceToAda, formatAda, LOVELACE_UNIT } from '../lib/amount.ts';
import {
  encodeOffer, decodeOffer, isExpired, placeProblem, OFFER_VERSION,
  type SwapOffer,
} from '../lib/swap-offer.ts';
import { netEffectFor, claimMismatches, assertClaimsMatch, validUntilSlot, spentCoins } from '../lib/swap-verify.ts';
import { fields, heading, ok, warn, emphasis } from '../ui/format.ts';
import { dim } from '../ui/colors.ts';

const SUBCOMMANDS = ['build', 'inspect', 'sign', 'submit', 'cancel'] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

/** How long an offer stays signable unless the maker says otherwise. Long
 *  enough to have a conversation, short enough that the chain state it was
 *  built against has not moved on. */
const DEFAULT_OFFER_EXPIRY = '15m';
/** The longest an offer may stay open. Its coins can be spent meanwhile, which
 *  inspect reports, but a week-old commitment is rarely still meant. */
const MAX_OFFER_EXPIRY_SECONDS = 7 * 86_400;

type Asset = { unit: string; quantity: string };
type Utxo = Awaited<ReturnType<Awaited<ReturnType<typeof openActive>>['wallet']['getUtxos']>>[number];

export default async function swap(args: Args): Promise<void> {
  const [sub] = args.positionals;
  if (!sub) throw usageError('swap needs a subcommand', `one of: ${SUBCOMMANDS.join(', ')}`);
  if (!(SUBCOMMANDS as readonly string[]).includes(sub)) {
    throw usageError(`unknown swap subcommand: ${sub}`, `one of: ${SUBCOMMANDS.join(', ')}`);
  }
  switch (sub as Subcommand) {
    case 'build': return build(args);
    case 'inspect': return inspect(args);
    case 'sign': return sign(args);
    case 'submit': return submit(args);
    case 'cancel': return cancel(args);
  }
}

// ── build ───────────────────────────────────────────────────────────────────

async function build(args: Args): Promise<void> {
  const json = hasFlag(args, 'json');
  const counterparty = flagValue(args, 'with');
  const giveSpec = flagValue(args, 'give');
  const wantSpec = flagValue(args, 'want');

  if (!counterparty || !giveSpec || !wantSpec) {
    throw usageError(
      'swap build needs --with, --give and --want',
      'example: ada swap build --with addr_test1... --give 10ADA --want <policy><hex>:5',
    );
  }
  // Shape and checksum before any network call; the network tag needs the
  // resolved context, so it is checked as soon as there is one.
  assertRecipient(counterparty, { what: 'not a counterparty address' });

  const gives = parseAssetSpec(giveSpec);
  const wants = parseAssetSpec(wantSpec);
  const expirySeconds = parseOfferExpiry(flagValue(args, 'expires-in'));
  const ctx = await openActive(args, flagValue(args, 'wallet'));
  assertRecipient(counterparty, { network: ctx.network.name, what: 'not a counterparty address' });

  const myUtxos = await ctx.wallet.getUtxos();
  if (myUtxos.length === 0) throw noUtxosError(ctx.stored.name);

  // The counterparty's outputs are public chain data, so the maker can build the
  // whole transaction without the taker being online. That is what makes this a
  // one-round-trip protocol rather than a negotiation.
  const theirUtxos = await ctx.provider.fetchAddressUTxOs(counterparty);
  if (theirUtxos.length === 0) {
    throw new AdaError(
      'counterparty_empty',
      `${counterparty.slice(0, 24)}… holds no unspent outputs`,
      EXIT_CHAIN_REJECTED,
      'they cannot give anything until they hold something',
    );
  }

  const params = await ctx.provider.fetchProtocolParameters();

  // Every output must carry ADA, so an asset-only side is topped up to the floor.
  // The top-up comes out of the giver's pocket, so it is surfaced rather than
  // folded in silently — offering "20 Silk" really offers 20 Silk plus about an ADA.
  const toTaker = withMinValue(counterparty, gives, params.coinsPerUtxoSize);
  const toMaker = withMinValue(ctx.payment, wants, params.coinsPerUtxoSize);

  // Each side is chosen against what actually leaves it, the floor included. The
  // counterparty's leftover comes back as its own output, so their coins are
  // taken until it can stand alone: a coin of 1.16 ADA and tokens covers 1 ADA,
  // yet leaves 0.16 ADA with the tokens, under the ledger's minimum (22 Nov 2026).
  const mine = selectFor(myUtxos, toTaker.amount, 'you');
  const theirs = selectFor(theirUtxos, toMaker.amount, 'the counterparty',
    (leftover) => leftover.length === 0 || withMinValue(counterparty, leftover, params.coinsPerUtxoSize).adaAttached === 0n);

  // The expiry is the transaction's own validity end, so the chain refuses the
  // offer after it, whichever tool signs it. Counted from the chain's tip, not
  // this machine's clock, which the chain may disagree with.
  const tip = await fetchTip(ctx.provider);
  if (tip.slot === null) {
    throw new AdaError('tip_unavailable', 'the chain service did not say its current slot',
      EXIT_CHAIN_REJECTED, 'an offer\'s expiry is counted from it — try again in a moment');
  }
  const timing = await resolveSlotConfig(ctx.network, { slot: tip.slot, time: tip.time });
  const endSlot = tip.slot + Math.ceil((expirySeconds * 1000) / timing.config.slotLength);

  // The counterparty's leftover has to be returned explicitly: the builder has one
  // change address and it belongs to the maker, who is paying the fee.
  const theirChange = subtract(theirs.total, toMaker.amount);
  if (theirChange.length > 0) assertMeetsMinValue(counterparty, theirChange, params.coinsPerUtxoSize);

  const builder = makeTxBuilder(ctx.provider);
  for (const u of [...mine.chosen, ...theirs.chosen]) {
    builder.txIn(u.input.txHash, u.input.outputIndex, u.output.amount, u.output.address);
  }
  builder
    .txOut(counterparty, toTaker.amount)      // what the maker gives
    .txOut(ctx.payment, toMaker.amount);      // what the maker receives
  if (theirChange.length > 0) builder.txOut(counterparty, theirChange);  // the taker's leftover, returned
  builder
    // The maker's other coins, for the fee when the chosen ones fall short.
    .selectUtxosFrom(myUtxos.filter((u) => !mine.chosen.includes(u)))
    .changeAddress(ctx.payment)          // the maker's leftover, and the fee
    .invalidHereafter(endSlot)           // the chain refuses it from this slot on
    .setNetwork(meshNetworkName(ctx.network.name));

  let unsignedTx: string;
  try {
    unsignedTx = await withoutCostModelNoise(() => builder.complete());
  } catch (err) {
    throw translateBuildFailure(err, { what: 'swap' });
  }

  // Guarded like any other command that can cost you something. Building an offer
  // partially signs it, and a partial signature over your inputs is a commitment:
  // anyone who receives the offer and signs completes the swap. Reviewing the
  // figures before that signature exists is the point.
  if (!hasFlag(args, 'yes')) {
    // To stderr, always. This is decoration around a refusal, and the refusal
    // itself is the result — in --json mode stdout must carry that one document
    // and nothing else. Printed here it made `swap build --json` unparseable,
    // which only showed up without --yes, so every earlier test missed it.
    process.stderr.write(heading('Swap offer — not yet signed') + '\n');
    process.stderr.write(fields([
      ['you would give', describe(toTaker.amount)],
      ['you would receive', describe(toMaker.amount)],
      ['counterparty', counterparty],
    ]) + '\n');
    throw usageError(
      'building this offer signs it, committing your side if the counterparty accepts',
      'pass --yes once the figures above are right',
    );
  }

  // Partial: the maker's signature alone does not make this submittable, which is
  // exactly the property that makes an offer safe to hand over.
  const partiallySigned = await ctx.wallet.signTx(unsignedTx, true);
  const now = Math.floor(Date.now() / 1000);

  const offer: SwapOffer = {
    version: OFFER_VERSION,
    network: ctx.network.name,
    tx: partiallySigned,
    maker: { address: ctx.payment, gives: toTaker.amount },
    taker: { address: counterparty, gives: toMaker.amount },
    makerSigned: true,
    createdAt: now,
    ...(ctx.provider instanceof HeadProvider ? { inHead: true as const } : {}),
    // When the chain stops accepting it, by the network's own timing when that
    // agrees with the tip, else by this machine's clock.
    expiresAt: timing.verified
      ? Math.floor(slotToMs(endSlot, timing.config) / 1000)
      : now + expirySeconds,
  };
  const encoded = encodeOffer(offer);
  const fee = builder.getActualFee();

  if (json) {
    writeJson({
      offer: encoded,
      // The transaction's hash: the same once the taker signs, and the hash it settles under.
      id: resolveTxHash(partiallySigned),
      network: ctx.network.name,
      maker: offer.maker, taker: offer.taker,
      adaAttachedToYourSide: toTaker.adaAttached.toString(),
      feeLovelace: fee.toString(), feeAda: lovelaceToAda(fee),
      expiresAt: new Date(offer.expiresAt * 1000).toISOString(),
      validUntilSlot: endSlot,
      next: 'send the offer to the counterparty — they run `ada swap inspect`, then `ada swap sign`',
    });
    return;
  }

  process.stdout.write(heading('Swap offer built') + '\n');
  process.stdout.write(fields([
    ['you give', describe(toTaker.amount)],
    ['you receive', describe(toMaker.amount)],
    ['counterparty', counterparty],
    ['fee', `${formatAda(fee)} (paid by you)`],
    ['expires', new Date(offer.expiresAt * 1000).toLocaleTimeString()],
  ]) + '\n');
  process.stdout.write('\n' + dim('  send this to the counterparty:\n\n'));
  process.stdout.write(encoded + '\n');
}

// ── inspect ─────────────────────────────────────────────────────────────────

/**
 * What this offer would do, from the reader's point of view.
 *
 * Separate from `sign` on purpose. A received offer is untrusted input: the sender
 * describes it, and the receiver must be able to check that description against the
 * transaction itself, as many times as they like, without a signature anywhere
 * near the operation.
 */
async function inspect(args: Args): Promise<void> {
  const json = hasFlag(args, 'json');
  const offer = decodeOffer(requireOfferArg(args));
  // Reading an offer opens no key: the wallet's recorded address is enough.
  const ctx = await openWatching(args, flagValue(args, 'wallet'));
  assertPlace(offer, ctx.provider);

  const expiry = await offerExpiry(offer, ctx);
  const expired = expiry.expired;
  const iAmTaker = offer.taker.address === ctx.payment;
  const iAmMaker = offer.maker.address === ctx.payment;
  const networkMatches = offer.network === ctx.network.name;

  // Everything that would make signing a mistake, gathered rather than thrown, so
  // inspect always answers instead of failing at the first problem.
  const warnings: string[] = [];
  if (expired) warnings.push('this offer has expired and can no longer be signed');
  if (expiry.validUntilSlot === undefined) {
    warnings.push('its transaction carries no end, so the chain accepts it until one of its coins is spent');
  }
  if (!networkMatches) warnings.push(`built for ${offer.network}, but you are on ${ctx.network.name}`);
  if (!iAmTaker && !iAmMaker) warnings.push('neither side of this offer is your active wallet');
  if (!offer.makerSigned) warnings.push('the maker has not signed — do not sign an unsigned offer');

  // Read from the transaction, not from the offer's account of itself. An offer
  // whose description was edited otherwise reads as a bargain while the
  // transaction takes everything — which is exactly what this command exists to
  // catch.
  const myUtxos = await ctx.provider.fetchAddressUTxOs(ctx.payment);
  const theirUtxos = await ctx.provider.fetchAddressUTxOs(
    iAmTaker ? offer.maker.address : offer.taker.address,
  );
  const effect = await netEffectFor(offer.tx, ctx.payment, [...myUtxos, ...theirUtxos]);
  const youGive = effect.losses;
  const youGet = effect.gains;

  // A coin either party spent since the offer was built can never be spent by
  // it: the chain refuses the whole transaction, so the offer is dead.
  // An observer holds neither side, so the maker's coins are read as well.
  const makerUtxos = iAmTaker || iAmMaker ? [] : await ctx.provider.fetchAddressUTxOs(offer.maker.address);
  const spent = spentCoins(offer.tx, [...myUtxos, ...theirUtxos, ...makerUtxos]);
  if (spent.length > 0) {
    warnings.push(`${spent.length === 1 ? 'a coin' : `${spent.length} coins`} this offer spends ${spent.length === 1 ? 'has' : 'have'} been spent since it was built, so the chain will refuse it`);
  }

  if (iAmTaker) {
    for (const problem of claimMismatches(offer, effect)) {
      warnings.push(`MISREPRESENTED: ${problem}`);
    }
  }

  if (json) {
    writeJson({
      id: resolveTxHash(offer.tx),
      network: offer.network,
      role: iAmTaker ? 'taker' : iAmMaker ? 'maker' : 'observer',
      youGive, youReceive: youGet,
      // Named so it is obvious these came from the transaction rather than from
      // the sender's description.
      derivedFrom: 'transaction',
      claimedByOffer: { youGive: iAmTaker ? offer.taker.gives : offer.maker.gives,
                        youReceive: iAmTaker ? offer.maker.gives : offer.taker.gives },
      makerAddress: offer.maker.address,
      takerAddress: offer.taker.address,
      makerSigned: offer.makerSigned,
      expired,
      // Coins the transaction spends that are no longer unspent: any one means
      // the offer can never be taken.
      spentCoins: spent.map((c) => c.ref),
      takeable: !expired && spent.length === 0 && networkMatches,
      // From the transaction's validity end when it has one: the offer's own
      // figure is the sender's claim.
      expiresAt: new Date(expiry.expiresAtMs).toISOString(),
      validUntilSlot: expiry.validUntilSlot ?? null,
      safeToSign: !expired && spent.length === 0 && networkMatches && iAmTaker && offer.makerSigned
        && warnings.every((w) => !w.startsWith('MISREPRESENTED')),
      warnings,
    });
    return;
  }

  process.stdout.write(heading('Swap offer') + '\n');
  process.stdout.write(fields([
    ['network', offer.network],
    ['your role', iAmTaker ? 'taker' : iAmMaker ? 'maker' : 'neither party'],
    ['you give', youGive.length ? describe(youGive) : dim('nothing')],
    ['you receive', youGet.length ? describe(youGet) : dim('nothing')],
    ['maker signed', offer.makerSigned ? 'yes' : 'NO'],
    ['expires', expired ? 'EXPIRED' : new Date(expiry.expiresAtMs).toLocaleString()],
  ]) + '\n');

  if (warnings.length > 0) {
    process.stdout.write('\n');
    for (const w of warnings) process.stdout.write(warn(w) + '\n');
  } else {
    process.stdout.write('\n' + ok('safe to sign — run: ada swap sign <offer>') + '\n');
  }
}

// ── sign ────────────────────────────────────────────────────────────────────

async function sign(args: Args): Promise<void> {
  const json = hasFlag(args, 'json');
  const offer = decodeOffer(requireOfferArg(args));
  const ctx = await openActive(args, flagValue(args, 'wallet'));
  assertPlace(offer, ctx.provider);

  // Each of these is an adversarial case. They are refused rather than warned
  // about, because by this point a signature is about to exist.
  if ((await offerExpiry(offer, ctx)).expired) {
    throw new AdaError('offer_expired', 'this offer has expired', EXIT_CHAIN_REJECTED,
      'ask the maker for a fresh one — the chain state it was built against has moved');
  }
  if (offer.network !== ctx.network.name) {
    throw new AdaError('network_mismatch',
      `the offer is for ${offer.network} but you are on ${ctx.network.name}`,
      EXIT_CHAIN_REJECTED, 'switch with --network, or refuse the offer');
  }
  if (!offer.makerSigned) {
    throw new AdaError('maker_not_signed',
      'the maker has not signed this offer',
      EXIT_CHAIN_REJECTED,
      'signing first would let them take your side without giving theirs');
  }
  if (offer.taker.address !== ctx.payment) {
    throw new AdaError('not_the_taker',
      'this offer is not addressed to your active wallet',
      EXIT_CHAIN_REJECTED,
      `it is for ${offer.taker.address.slice(0, 24)}… — select that wallet, or refuse`);
  }
  // The description is checked against the transaction before a signature exists.
  // Everything above this point trusts the offer's metadata; from here nothing
  // does.
  const myUtxos = await ctx.wallet.getUtxos();
  const theirUtxos = await ctx.provider.fetchAddressUTxOs(offer.maker.address);
  const effect = await netEffectFor(offer.tx, ctx.payment, [...myUtxos, ...theirUtxos]);
  assertClaimsMatch(offer, effect);
  assertCoinsUnspent(offer, [...myUtxos, ...theirUtxos]);

  if (!hasFlag(args, 'yes')) {
    throw usageError(
      `signing gives up ${describe(effect.losses)} for ${describe(effect.gains)}`,
      'run `ada swap inspect` first, then pass --yes to sign',
    );
  }

  const signed = await ctx.wallet.signTx(offer.tx, true);
  const completed = encodeOffer({ ...offer, tx: signed });

  // --submit: sent at once, in this same run. The checks submit would repeat (expiry, coins unspent) were made just
  // above, and a second process would pay the tool's start again: seconds on a slow machine.
  if (hasFlag(args, 'submit')) {
    const txHash = await sendSwap(ctx, signed);
    if (json) {
      writeJson({ offer: completed, id: resolveTxHash(signed), signed: true, submitted: true, txHash, youGave: effect.losses, youReceive: effect.gains });
      return;
    }
    process.stdout.write(ok(`signed and submitted — ${emphasis(txHash)}`) + '\n');
    return;
  }

  if (json) {
    writeJson({
      offer: completed,
      id: resolveTxHash(signed),
      signed: true,
      youGave: effect.losses,
      youReceive: effect.gains,
      next: 'submit it with `ada swap submit <offer>` — either party may',
    });
    return;
  }
  process.stdout.write(ok('signed') + '\n');
  process.stdout.write(fields([
    ['you give', describe(effect.losses)],
    ['you receive', describe(effect.gains)],
  ]) + '\n');
  process.stdout.write('\n' + dim('  submit it:\n\n') + completed + '\n');
}

// ── submit ──────────────────────────────────────────────────────────────────

async function submit(args: Args): Promise<void> {
  const json = hasFlag(args, 'json');
  const offer = decodeOffer(requireOfferArg(args));
  const ctx = await openActive(args, flagValue(args, 'wallet'));
  assertPlace(offer, ctx.provider);

  if ((await offerExpiry(offer, ctx)).expired) {
    throw new AdaError('offer_expired', 'this offer has expired', EXIT_CHAIN_REJECTED,
      'the chain will refuse it — ask for a fresh offer');
  }
  const parties = await Promise.all([offer.maker.address, offer.taker.address]
    .map((address) => ctx.provider.fetchAddressUTxOs(address)));
  assertCoinsUnspent(offer, parties.flat());

  const txHash = await sendSwap(ctx, offer.tx);

  if (json) {
    writeJson({ submitted: true, txHash, network: offer.network,
      maker: offer.maker, taker: offer.taker });
    return;
  }
  process.stdout.write(ok(`swap submitted — ${emphasis(txHash)}`) + '\n');
  process.stdout.write('\n  it needs one block to confirm — then: ada balance\n');
}

/** Submits a signed swap, naming the usual cause of a refusal (a missing signature) rather than the chain's wall of text. */
async function sendSwap(ctx: Awaited<ReturnType<typeof openActive>>, tx: string): Promise<string> {
  try {
    return await ctx.wallet.submitTx(tx);
  } catch (err) {
    if (err instanceof AdaError && err.code.startsWith('head_')) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const missingWitness = /witness|signature|MissingVKey/i.test(message);
    throw new AdaError(
      missingWitness ? 'incomplete_signatures' : 'submit_failed',
      missingWitness
        ? 'the transaction is missing a signature — both parties must sign'
        : `the chain rejected the swap: ${message}`,
      EXIT_CHAIN_REJECTED,
      missingWitness ? 'the taker signs with: ada swap sign <offer> --yes' : undefined,
    );
  }
}

// ── cancel ──────────────────────────────────────────────────────────────────

/**
 * Withdraws an offer the active wallet made. Its transaction holds both
 * parties' coins and the maker has signed it, so it stays takeable until one of
 * those coins is spent or its validity ends: cancelling spends one of the
 * maker's coins back to the maker, after which the chain refuses the offer from
 * anyone. An offer already dead (a coin spent, or past its validity end) needs
 * nothing sent.
 */
async function cancel(args: Args): Promise<void> {
  const json = hasFlag(args, 'json');
  const offer = decodeOffer(requireOfferArg(args));
  const ctx = await openActive(args, flagValue(args, 'wallet'));
  assertPlace(offer, ctx.provider);
  const id = resolveTxHash(offer.tx);

  if (offer.network !== ctx.network.name) {
    throw new AdaError('network_mismatch',
      `the offer is for ${offer.network} but you are on ${ctx.network.name}`,
      EXIT_CHAIN_REJECTED, 'switch with --network');
  }
  if (offer.maker.address !== ctx.payment) {
    throw new AdaError('not_the_maker', 'only the wallet that made this offer can cancel it',
      EXIT_CHAIN_REJECTED, `it was made by ${offer.maker.address.slice(0, 24)}… — select that wallet`);
  }

  const mine = await ctx.wallet.getUtxos();
  const theirs = await ctx.provider.fetchAddressUTxOs(offer.taker.address);
  const spent = spentCoins(offer.tx, [...mine, ...theirs]);
  const expiry = await offerExpiry(offer, ctx);
  // Only an end the transaction carries stops the chain; an offer's own word does not.
  const deadBecause = spent.length > 0 ? 'one of its coins is already spent'
    : expiry.validUntilSlot !== undefined && expiry.expired ? 'it is past its validity end' : undefined;
  if (deadBecause) {
    if (json) writeJson({ id, cancelled: true, txHash: null, reason: deadBecause });
    else process.stdout.write(ok(`nothing to send: the chain already refuses this offer, as ${deadBecause}`) + '\n');
    return;
  }

  const live = new Set(mine.map((u) => `${u.input.txHash}#${u.input.outputIndex}`));
  const coin = spentCoins(offer.tx, []).map((c) => c.ref).find((ref) => live.has(ref));
  const utxo = mine.find((u) => `${u.input.txHash}#${u.input.outputIndex}` === coin);
  if (!utxo) {
    throw new AdaError('no_coin_to_spend', 'none of the coins this offer spends is yours and unspent',
      EXIT_CHAIN_REJECTED, 'only the maker\'s own coins can be spent to cancel it');
  }

  let builder = makeTxBuilder(ctx.provider);
  const build = async (fee?: string): Promise<string> => {
    builder = makeTxBuilder(ctx.provider);
    builder
      .txIn(utxo.input.txHash, utxo.input.outputIndex, utxo.output.amount, utxo.output.address)
      .selectUtxosFrom(mine)
      .changeAddress(ctx.payment)
      .setNetwork(meshNetworkName(ctx.network.name));
    if (fee) builder.setFee(fee);
    return withoutCostModelNoise(() => builder.complete());
  };
  let unsignedTx: string;
  try {
    unsignedTx = await build();
  } catch (err) {
    throw translateBuildFailure(err, { what: 'cancel' });
  }
  const fee = builder.getActualFee();

  if (!hasFlag(args, 'yes')) {
    throw usageError(
      `cancelling spends ${coin} back to you, for a fee of ${formatAda(fee)}`,
      'pass --yes to cancel the offer',
    );
  }

  const txHash = await signAndSubmit(ctx, unsignedTx, build);
  if (json) {
    writeJson({ id, cancelled: true, txHash, spentCoin: coin, feeLovelace: fee.toString(),
      next: 'once it settles the chain refuses the offer: `ada tx status <txHash>`' });
    return;
  }
  process.stdout.write(ok(`offer cancelled — ${emphasis(txHash)}`) + '\n');
  process.stdout.write('\n  once it settles the chain refuses the offer\n');
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** `--expires-in`, in seconds: a duration up to a week, 15 minutes when not given. */
export function parseOfferExpiry(raw: string | undefined): number {
  const seconds = parseDuration(raw ?? DEFAULT_OFFER_EXPIRY);
  if (seconds <= 0) {
    throw usageError('an offer that expires at once can never be taken', 'use a duration such as 30m or 2h');
  }
  if (seconds > MAX_OFFER_EXPIRY_SECONDS) {
    throw usageError(`an offer stays open for at most ${MAX_OFFER_EXPIRY_SECONDS / 86_400} days`,
      'use a shorter --expires-in, such as 1d');
  }
  return seconds;
}

/** Refuses an offer whose transaction spends a coin that is already spent. */
function assertCoinsUnspent(offer: SwapOffer, unspent: Utxo[]): void {
  const spent = spentCoins(offer.tx, unspent);
  if (spent.length === 0) return;
  throw new AdaError('offer_coins_spent',
    `${spent.length === 1 ? 'a coin' : `${spent.length} coins`} this offer spends ${spent.length === 1 ? 'has' : 'have'} been spent since it was built: ${spent.map((c) => c.ref).join(', ')}`,
    EXIT_CHAIN_REJECTED,
    'the chain will refuse it — ask the maker for a fresh offer');
}

interface OfferExpiry {
  expired: boolean;
  expiresAtMs: number;
  /** The transaction's own validity end; undefined when it has none. */
  validUntilSlot?: number;
}

/**
 * Whether the chain still accepts this offer, from its transaction's validity
 * end against the chain's tip: the offer's own expiry is the sender's claim. An
 * offer whose transaction has no end falls back to that claim.
 */
async function offerExpiry(offer: SwapOffer, ctx: { provider: Provider; network: ResolvedNetwork }): Promise<OfferExpiry> {
  const endSlot = validUntilSlot(offer.tx);
  if (endSlot === undefined) {
    return { expired: isExpired(offer), expiresAtMs: offer.expiresAt * 1000 };
  }
  const tip = await fetchTip(ctx.provider);
  if (tip.slot === null) {
    throw new AdaError('tip_unavailable', 'the chain service did not say its current slot',
      EXIT_CHAIN_REJECTED, 'whether the offer has expired is read from it — try again in a moment');
  }
  const timing = await resolveSlotConfig(ctx.network, { slot: tip.slot, time: tip.time });
  // Valid while the chain's slot is below the end; the end slot itself is too late.
  const expired = tip.slot >= endSlot;
  const expiresAtMs = timing.verified
    ? slotToMs(endSlot, timing.config)
    : Date.now() + (endSlot - tip.slot) * timing.config.slotLength;
  return { expired, expiresAtMs, validUntilSlot: endSlot };
}

/** Refuses an offer read where its coins are not: in a head for an offer of the chain, or the other way round. */
function assertPlace(offer: SwapOffer, provider: Provider): void {
  const problem = placeProblem(offer, provider instanceof HeadProvider);
  if (problem) throw new AdaError(problem.code, problem.message, EXIT_CHAIN_REJECTED, problem.hint);
}

function requireOfferArg(args: Args): string {
  const offer = args.positionals[1] ?? flagValue(args, 'offer');
  if (!offer) {
    throw usageError('this subcommand needs an offer', 'pass the blob from `ada swap build`');
  }
  return offer;
}

/**
 * `10ADA` or `<unit>:<qty>`, comma-separated.
 *
 * ADA is spelled out rather than expressed in lovelace because a swap is typed by
 * a human under time pressure, and `10ADA` cannot be misread as 10 lovelace.
 */
export function parseAssetSpec(spec: string): Asset[] {
  const parts = spec.split(',').map((p) => p.trim()).filter((p) => p !== '');
  if (parts.length === 0) throw usageError(`empty asset specification: ${spec}`);

  const parsed = parts.map((part) => {
    const ada = /^([\d_]+(?:\.[\d]+)?)\s*ADA$/i.exec(part);
    if (ada) return { unit: LOVELACE_UNIT, quantity: adaToLovelace(ada[1]).toString() };

    const at = part.lastIndexOf(':');
    if (at <= 0) {
      throw usageError(
        `malformed asset: ${part}`,
        'expected `10ADA` or `<policyIdHexName>:<quantity>`',
      );
    }
    const unit = part.slice(0, at);
    const qty = part.slice(at + 1).trim();
    if (!/^\d+$/.test(qty) || BigInt(qty) <= 0n) {
      throw usageError(`not a valid quantity in ${part}`, 'quantities are whole numbers above zero');
    }
    return { unit, quantity: qty };
  });

  // Summed by unit. `--give 5ADA,5ADA` produced an offer carrying two lovelace
  // entries of five million each — a Value is a map keyed by unit, so that is
  // not representable and whichever layer noticed first would either drop one
  // silently or fail somewhere unrelated to what was typed.
  const total = new Map<string, bigint>();
  for (const asset of parsed) {
    total.set(asset.unit, (total.get(asset.unit) ?? 0n) + BigInt(asset.quantity));
  }
  return [...total.entries()].map(([unit, quantity]) => ({ unit, quantity: quantity.toString() }));
}

/** Total every asset across a set of outputs. */
export function totalOf(utxos: ReadonlyArray<{ output: { amount: Asset[] } }>): Asset[] {
  const totals = new Map<string, bigint>();
  for (const u of utxos) {
    for (const a of u.output.amount) {
      totals.set(a.unit, (totals.get(a.unit) ?? 0n) + BigInt(a.quantity));
    }
  }
  return [...totals].map(([unit, quantity]) => ({ unit, quantity: quantity.toString() }));
}

/** `a` minus `b`, dropping anything that reaches zero. */
export function subtract(a: Asset[], b: Asset[]): Asset[] {
  const totals = new Map(a.map((x) => [x.unit, BigInt(x.quantity)]));
  for (const x of b) {
    totals.set(x.unit, (totals.get(x.unit) ?? 0n) - BigInt(x.quantity));
  }
  return [...totals]
    .filter(([, q]) => q > 0n)
    .map(([unit, q]) => ({ unit, quantity: q.toString() }))
    .sort((x, y) => x.unit.localeCompare(y.unit));
}

/**
 * Choose enough outputs to cover what a side is giving.
 *
 * Deliberately simple: take outputs until everything required is covered. A
 * cleverer selector would reduce change, and change is not what a swap is
 * optimising for — being obviously correct is.
 */
function selectFor(
  utxos: Utxo[], required: Asset[], who: string,
  leftoverStands: (leftover: Asset[]) => boolean = () => true,
): { chosen: Utxo[]; total: Asset[] } {
  const need = new Map(required.map((a) => [a.unit, BigInt(a.quantity)]));
  const chosen: Utxo[] = [];

  for (const u of utxos) {
    if ([...need.values()].every((q) => q <= 0n)) {
      if (leftoverStands(subtract(totalOf(chosen), required))) break;
      // Covered, but what is left over is too small to stand as an output:
      // another coin makes it larger.
      chosen.push(u);
      continue;
    }
    let useful = false;
    for (const a of u.output.amount as Asset[]) {
      if (need.has(a.unit) && (need.get(a.unit) ?? 0n) > 0n) useful = true;
    }
    // Always take at least one output: even an asset-only swap needs ADA present
    // to satisfy the minimum-value rule on the returned change.
    if (useful || chosen.length === 0) {
      chosen.push(u);
      for (const a of u.output.amount as Asset[]) {
        if (need.has(a.unit)) need.set(a.unit, (need.get(a.unit) ?? 0n) - BigInt(a.quantity));
      }
    }
  }

  const short = [...need].filter(([, q]) => q > 0n);
  if (short.length === 0 && !leftoverStands(subtract(totalOf(chosen), required))) {
    throw new AdaError(
      'insufficient_for_swap',
      `${who} cannot cover the swap and keep a leftover the ledger accepts`,
      EXIT_CHAIN_REJECTED,
      who === 'you' ? 'fund the wallet with: ada airdrop 1000' : 'they need a little more ADA beside what they give',
    );
  }
  if (short.length > 0) {
    const [unit, missing] = short[0];
    throw new AdaError(
      'insufficient_for_swap',
      `${who} cannot cover the swap: short ${missing} of ${unit === LOVELACE_UNIT ? 'lovelace' : unit}`,
      EXIT_CHAIN_REJECTED,
      who === 'you' ? 'fund the wallet with: ada airdrop 1000' : 'they do not hold enough',
    );
  }
  return { chosen, total: totalOf(chosen) };
}

/** Human rendering of an asset list. */
export function describe(assets: Asset[]): string {
  if (assets.length === 0) return 'nothing';
  return assets
    .map((a) => (a.unit === LOVELACE_UNIT
      ? formatAda(BigInt(a.quantity))
      : `${a.quantity} ${shortUnit(a.unit)}`))
    .join(' + ');
}

/** Policy ids are 56 hex characters; the readable part is the name after it. */
function shortUnit(unit: string): string {
  if (unit.length <= 56) return unit;
  const nameHex = unit.slice(56);
  try {
    const name = Buffer.from(nameHex, 'hex').toString('utf-8');
    return /^[\x20-\x7e]+$/.test(name) ? name : `${unit.slice(0, 12)}…`;
  } catch {
    return `${unit.slice(0, 12)}…`;
  }
}
