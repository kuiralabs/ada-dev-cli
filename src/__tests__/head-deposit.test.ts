// Which coins of the chain a deposit into a Hydra head takes: whole coins, enough to cover what is asked, and only
// coins that hold some of it.
import { describe, expect, it } from 'vitest';
import type { UTxO } from '@meshsdk/common';
import { coinsCovering, depositProblem } from '../commands/head.ts';
import { spentInputsIn } from '../lib/hydra-head.ts';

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

describe('what a deposit may ask for', () => {
  it('refuses a deposit of nothing, which went through before as the head\'s minimum', () => {
    expect(depositProblem([{ unit: 'lovelace', quantity: '0' }])).toBe('a deposit moves something: ADA is asked for as nothing');
    expect(depositProblem([{ unit: GOLD, quantity: '0' }, { unit: 'lovelace', quantity: '5' }])).toBe(`a deposit moves something: ${GOLD} is asked for as nothing`);
  });

  it('takes any amount above zero', () => {
    expect(depositProblem([{ unit: 'lovelace', quantity: '1' }, { unit: GOLD, quantity: '3' }])).toBeNull();
  });
});

describe('a deposit refused for a coin already spent', () => {
  // The refusal the head's node gave on preprod, 26 Nov, for a deposit drafted with the operator's fee coin while
  // another deposit was spending it: the spent input comes first, then the value it leaves unbalanced.
  const refusal = JSON.stringify({ tag: 'PostTxOnChainFailed', error: ['ConwayUtxowFailure (UtxoFailure (BadInputsUTxO (NonEmptySet (fromList [TxIn (TxId {unTxId = SafeHash "648b854247fd9907726a90079f7c5ba4f4a4dffa7c2b4ff4facb500d0df96359"}) (TxIx {unTxIx = 2})]))))', 'ConwayUtxowFailure (UtxoFailure (ValueNotConservedUTxO Mismatch (RelEQ) {supplied: MaryValue (Coin 492749700) (MultiAsset (fromList [(PolicyID {policyID = ScriptHash "fe1497f7e1cc4d6ddb25d56340a24a7910c0f0bc8f6802d1cac769aa"},fromList [])])) ...}))'] });

  it('names the spent input, and only it', () => {
    expect(spentInputsIn(refusal)).toEqual(['648b854247fd9907726a90079f7c5ba4f4a4dffa7c2b4ff4facb500d0df96359#2']);
  });

  it('names nothing for a refusal of another kind', () => {
    expect(spentInputsIn(JSON.stringify({ error: ['ConwayUtxowFailure (UtxoFailure (FeeTooSmallUTxO x))'] }))).toEqual([]);
  });
});
