// Withdrawing an offer. A co-signed offer stays takeable until one of its coins
// is spent or its validity ends, so cancelling spends one of the maker's coins
// back to the maker; once that settles the chain refuses the offer from anyone.
//
//   ADA_TEST_NETWORK=preprod ADA_TEST_WALLET=preprod-test ADA_TEST_TAKER=preprod-test2 \
//     npx vitest run src/__tests__/devnet/swap-cancel.chain.test.ts

import { describe, expect } from 'vitest';
import { resolveTxHash } from '@meshsdk/core';
import { ada, chain, settle, NETWORK, TEST_TIMEOUT, CONFIRM_TRIES } from './harness.ts';
import { decodeOffer } from '../../lib/swap-offer.ts';
import { spentCoins } from '../../lib/swap-verify.ts';

const TAKER = process.env.ADA_TEST_TAKER;
if (!TAKER) throw new Error('ADA_TEST_TAKER must name a second funded wallet on ' + NETWORK);

describe(`cancelling a swap offer, against a live chain (${NETWORK})`, () => {
  chain()('spends one of the maker\'s coins in it, after which nobody can take it', async () => {
    const taker = ada(['wallet', 'info', TAKER]).paymentAddress as string;
    const built = ada(['swap', 'build', '--with', taker, '--give', '2ADA', '--want', '1ADA', '--expires-in', '1h', '--yes']);
    expect(built.code ?? 'ok', built.message ?? '').toBe('ok');
    expect(built.id).toBe(resolveTxHash(decodeOffer(built.offer).tx));

    // Only its maker can cancel it, and only once told to spend the fee.
    expect(ada(['swap', 'cancel', built.offer, '--wallet', TAKER, '--yes']).code).toBe('not_the_maker');
    expect(ada(['swap', 'cancel', built.offer]).code).toBe('invalid_args');

    const cancelled = ada(['swap', 'cancel', built.offer, '--yes']);
    expect(cancelled.code ?? 'ok', cancelled.message ?? '').toBe('ok');
    expect(cancelled.id).toBe(built.id);
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(spentCoins(decodeOffer(built.offer).tx, []).map((c) => c.ref)).toContain(cancelled.spentCoin);

    let seen: Record<string, any> | undefined;
    for (let i = 0; i < CONFIRM_TRIES; i++) {
      await settle();
      const now = ada(['swap', 'inspect', built.offer, '--wallet', TAKER]);
      if (now.spentCoins?.length > 0) { seen = now; break; }
    }
    expect(seen, 'the cancel never settled').toBeDefined();
    expect(seen!.spentCoins).toContain(cancelled.spentCoin);
    expect(seen!.takeable).toBe(false);
    expect(ada(['swap', 'sign', built.offer, '--wallet', TAKER, '--yes']).code).toBe('offer_coins_spent');

    // Cancelling it again sends nothing: the chain already refuses it.
    const again = ada(['swap', 'cancel', built.offer, '--yes']);
    expect(again.code ?? 'ok', again.message ?? '').toBe('ok');
    expect(again).toMatchObject({ id: built.id, cancelled: true, txHash: null });
    expect(again.reason).toMatch(/already spent/);
  }, TEST_TIMEOUT);
});
