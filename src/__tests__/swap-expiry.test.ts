import { describe, it, expect } from 'vitest';
import { MeshTxBuilder } from '@meshsdk/core';
import { parseOfferExpiry } from '../commands/swap.ts';
import { validUntilSlot, spentCoins } from '../lib/swap-verify.ts';
import { AdaError } from '../lib/errors.ts';

// MeshJS documented preprod test address, used offline only.
const ADDRESS = 'addr_test1qpvx0sacufuypa2k4sngk7q40zc5c4npl337uusdh64kv0uafhxhu32dys6pvn6wlw8dav6cmp4pmtv7cc3yel9uu0nq93swx9';
const INPUT = { txHash: 'a'.repeat(64), outputIndex: 0, amount: [{ unit: 'lovelace', quantity: '10000000' }] };

function transaction(endSlot?: number): string {
  const builder = new MeshTxBuilder();
  builder.txIn(INPUT.txHash, INPUT.outputIndex, INPUT.amount, ADDRESS)
    .txOut(ADDRESS, [{ unit: 'lovelace', quantity: '2000000' }])
    .changeAddress(ADDRESS);
  if (endSlot !== undefined) builder.invalidHereafter(endSlot);
  return builder.completeSync();
}

describe('the maker chooses how long an offer stays open', () => {
  it('is fifteen minutes when not given', () => {
    expect(parseOfferExpiry(undefined)).toBe(15 * 60);
  });

  it('takes a duration in seconds, minutes, hours or days', () => {
    expect(parseOfferExpiry('90s')).toBe(90);
    expect(parseOfferExpiry('30m')).toBe(30 * 60);
    expect(parseOfferExpiry('2h')).toBe(2 * 3_600);
    expect(parseOfferExpiry('7d')).toBe(7 * 86_400);
  });

  it('refuses an offer that would expire at once', () => {
    expect(() => parseOfferExpiry('0m')).toThrowError(/expires at once/);
  });

  it('refuses more than a week', () => {
    expect(() => parseOfferExpiry('8d')).toThrowError(/at most 7 days/);
  });

  it('refuses what is not a duration, before any chain is asked', () => {
    expect(() => parseOfferExpiry('soon')).toThrowError(AdaError);
  });
});

describe("the expiry is read from the offer's transaction", () => {
  it('reads the validity end the transaction carries', () => {
    expect(validUntilSlot(transaction(123_456))).toBe(123_456);
  });

  it('reports no end for a transaction built without one', () => {
    expect(validUntilSlot(transaction())).toBeUndefined();
  });

  it('refuses a transaction it cannot read', () => {
    expect(() => validUntilSlot('deadbeef')).toThrowError(/could not be decoded/);
  });
});

describe('an offer whose coins are spent can never be taken', () => {
  const ref = { input: { txHash: INPUT.txHash, outputIndex: INPUT.outputIndex } };
  const other = { input: { txHash: 'b'.repeat(64), outputIndex: 1 } };

  it('finds nothing spent while every coin it spends is still unspent', () => {
    expect(spentCoins(transaction(), [other, ref])).toEqual([]);
  });

  it('names the coin that is no longer unspent', () => {
    expect(spentCoins(transaction(), [other])).toEqual([{ ref: `${INPUT.txHash}#${INPUT.outputIndex}` }]);
  });
});
