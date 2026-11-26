// Which coins of the chain a deposit into a Hydra head takes: whole coins, enough to cover what is asked, and only
// coins that hold some of it.
import { describe, expect, it } from 'vitest';
import type { UTxO } from '@meshsdk/common';
import { coinsCovering } from '../commands/head.ts';

const GOLD = `${'a'.repeat(56)}476f6c64`;
const coin = (id: string, amount: Array<[string, string]>): UTxO => ({
  input: { txHash: id.repeat(64).slice(0, 64), outputIndex: 0 },
  output: { address: 'addr_test1…', amount: amount.map(([unit, quantity]) => ({ unit, quantity })) },
});

describe('the coins a deposit takes', () => {
  const coins = [coin('1', [['lovelace', '3000000']]), coin('2', [['lovelace', '1500000'], [GOLD, '5']]), coin('3', [['lovelace', '20000000']])];

  it('takes whole coins until what is asked is covered, and no more', () => {
    expect(coinsCovering(coins, [{ unit: 'lovelace', quantity: '4000000' }]).map((c) => c.input.txHash[0])).toEqual(['1', '2']);
  });

  it('passes over a coin that holds none of what is asked', () => {
    expect(coinsCovering(coins, [{ unit: GOLD, quantity: '5' }]).map((c) => c.input.txHash[0])).toEqual(['2']);
  });

  it('refuses, naming what is short, when the wallet cannot cover it', () => {
    expect(() => coinsCovering(coins, [{ unit: GOLD, quantity: '6' }])).toThrow(`short 1 of ${GOLD}`);
  });
});
