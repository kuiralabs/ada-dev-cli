// An offer's expiry, chosen by its maker, enforced by the chain itself.
//
// Before 22 Nov 2026 the expiry was only the offer's description: this tool
// refused an old offer, yet its transaction carried no validity end, so the
// chain accepted it from anyone who signed it with another tool. The second
// test is the one that would have failed then: a fully signed offer, sent
// straight to the chain after its expiry, without this tool's own checks.
//
// Two wallets, both funded: the maker (ADA_TEST_WALLET, or the active one) and
// the taker (ADA_TEST_TAKER). No funds move: one offer is only built and read,
// the other is refused by the chain.
//
//   ADA_TEST_NETWORK=preprod ADA_TEST_WALLET=preprod-test ADA_TEST_TAKER=preprod-test2 \
//     npx vitest run src/__tests__/devnet/swap-expiry.chain.test.ts

import { describe, expect } from 'vitest';
import { ada, chain, NETWORK, TEST_TIMEOUT, SETTLE_MS, paceBetweenTests } from './harness.ts';
import { decodeOffer } from '../../lib/swap-offer.ts';
import { validUntilSlot } from '../../lib/swap-verify.ts';
import { loadConfig, resolveNetwork } from '../../lib/cli-config.ts';
import { makeProvider } from '../../lib/mesh.ts';

paceBetweenTests();

const TAKER = process.env.ADA_TEST_TAKER;
if (!TAKER) throw new Error('ADA_TEST_TAKER must name a second funded wallet on ' + NETWORK);

const takerAddress = (): string => {
  const info = ada(['wallet', 'info', TAKER]);
  expect(info.code ?? 'ok', info.message ?? '').toBe('ok');
  return info.paymentAddress as string;
};

const tipSlot = (): number => {
  const tip = ada(['tip']);
  expect(typeof tip.slot, 'the tip carries a slot').toBe('number');
  return tip.slot as number;
};

describe(`a swap offer's expiry, against a live chain (${NETWORK})`, () => {
  chain()('is the one the maker chose, carried in the transaction itself', async () => {
    const before = tipSlot();
    const built = ada(['swap', 'build', '--with', takerAddress(), '--give', '2ADA', '--want', '1ADA',
      '--expires-in', '1h', '--yes']);
    expect(built.code ?? 'ok', built.message ?? '').toBe('ok');

    // An hour of one-second slots from the tip; a block or two may pass while it builds.
    const end = validUntilSlot(decodeOffer(built.offer).tx);
    expect(end, 'the transaction carries a validity end').toBeDefined();
    expect(built.validUntilSlot).toBe(end);
    expect(end! - before).toBeGreaterThanOrEqual(3_600);
    expect(end! - before).toBeLessThan(3_600 + 120);

    // The taker reads the expiry from the transaction, not from the offer's claim.
    const seen = ada(['swap', 'inspect', built.offer, '--wallet', TAKER]);
    expect(seen.code ?? 'ok', seen.message ?? '').toBe('ok');
    expect(seen.validUntilSlot).toBe(end);
    expect(seen.expired).toBe(false);
    const inMs = Date.parse(seen.expiresAt) - Date.now();
    expect(inMs).toBeGreaterThan(55 * 60_000);
    expect(inMs).toBeLessThan(65 * 60_000);
    expect(seen.safeToSign, JSON.stringify(seen.warnings)).toBe(true);
  }, TEST_TIMEOUT);

  chain()('is refused by the chain once it has passed, whatever tool sends it', async () => {
    const built = ada(['swap', 'build', '--with', takerAddress(), '--give', '2ADA', '--want', '1ADA',
      '--expires-in', '30s', '--yes']);
    expect(built.code ?? 'ok', built.message ?? '').toBe('ok');
    const signed = ada(['swap', 'sign', built.offer, '--wallet', TAKER, '--yes']);
    expect(signed.code ?? 'ok', signed.message ?? '').toBe('ok');
    const end = validUntilSlot(decodeOffer(signed.offer).tx)!;

    // Wait until the chain's own slot has reached the end.
    while (tipSlot() < end) await new Promise((r) => setTimeout(r, SETTLE_MS));

    // This tool refuses it…
    const viaTool = ada(['swap', 'submit', signed.offer]);
    expect(viaTool.code).toBe('offer_expired');

    // …and so does the chain, sent the fully signed transaction directly.
    const provider = makeProvider(resolveNetwork(loadConfig(), NETWORK));
    const refusal = await provider.submitTx(decodeOffer(signed.offer).tx).then(
      (hash) => `accepted as ${hash}`,
      (err: unknown) => JSON.stringify(err instanceof Error ? err.message : err),
    );
    expect(refusal).not.toMatch(/^accepted/);
    expect(refusal).toMatch(/OutsideValidityInterval/);
  }, TEST_TIMEOUT);
});
