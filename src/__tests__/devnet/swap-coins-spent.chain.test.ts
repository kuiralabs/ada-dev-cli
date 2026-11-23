// An offer whose coins were spent since it was built can never be taken: the
// chain refuses the whole transaction. Before 22 Nov 2026 inspect called such
// an offer safe to sign and sign signed it, and only the chain said no.
//
// Two offers are built over the same coins and one is completed, which moves
// 2 ADA from the maker for 1 ADA from the taker. The other must then say its
// coins are spent, and sign and submit must refuse it.
//
//   ADA_TEST_NETWORK=preprod ADA_TEST_WALLET=preprod-test ADA_TEST_TAKER=preprod-test2 \
//     npx vitest run src/__tests__/devnet/swap-coins-spent.chain.test.ts

import { describe, expect } from 'vitest';
import { ada, chain, settle, NETWORK, TEST_TIMEOUT, CONFIRM_TRIES } from './harness.ts';
import { decodeOffer } from '../../lib/swap-offer.ts';
import { spentCoins } from '../../lib/swap-verify.ts';

const TAKER = process.env.ADA_TEST_TAKER;
if (!TAKER) throw new Error('ADA_TEST_TAKER must name a second funded wallet on ' + NETWORK);

describe(`an offer whose coins are spent, against a live chain (${NETWORK})`, () => {
  chain()('says so, and is refused before anything is signed or sent', async () => {
    const taker = ada(['wallet', 'info', TAKER]).paymentAddress as string;
    const build = () => ada(['swap', 'build', '--with', taker, '--give', '2ADA', '--want', '1ADA', '--yes']);
    const first = build();
    const second = build();
    expect(first.code ?? 'ok', first.message ?? '').toBe('ok');
    expect(second.code ?? 'ok', second.message ?? '').toBe('ok');

    // Both were built from the same coins, so taking one spends the other's.
    const fresh = ada(['swap', 'inspect', first.offer, '--wallet', TAKER]);
    expect(fresh.spentCoins).toEqual([]);
    expect(fresh.takeable).toBe(true);

    const signed = ada(['swap', 'sign', second.offer, '--wallet', TAKER, '--yes']);
    expect(signed.code ?? 'ok', signed.message ?? '').toBe('ok');
    const sent = ada(['swap', 'submit', signed.offer]);
    expect(sent.code ?? 'ok', sent.message ?? '').toBe('ok');
    // An offer's id is the hash it settles under.
    expect(sent.txHash).toBe(second.id);
    expect(signed.id).toBe(second.id);

    // Wait until the chain no longer lists the coins the taken offer spent.
    let seen: Record<string, any> | undefined;
    for (let i = 0; i < CONFIRM_TRIES; i++) {
      await settle();
      const now = ada(['swap', 'inspect', first.offer, '--wallet', TAKER]);
      if (now.spentCoins?.length > 0) { seen = now; break; }
    }
    expect(seen, 'the taken offer never settled').toBeDefined();
    expect(seen!.takeable).toBe(false);
    expect(seen!.safeToSign).toBe(false);
    expect(seen!.warnings.join(' ')).toMatch(/been spent since it was built/);

    // The coins it names are ones the taken offer spent.
    const takenInputs = spentCoins(decodeOffer(second.offer).tx, []).map((c) => c.ref);
    for (const ref of seen!.spentCoins) expect(takenInputs).toContain(ref);

    expect(ada(['swap', 'sign', first.offer, '--wallet', TAKER, '--yes']).code).toBe('offer_coins_spent');
    expect(ada(['swap', 'submit', first.offer]).code).toBe('offer_coins_spent');
  }, TEST_TIMEOUT);
});
