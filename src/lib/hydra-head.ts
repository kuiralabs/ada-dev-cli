// A Hydra head, standing in for the chain.
//
// A head is a small ledger that a few parties keep between themselves and settle
// on Cardano when they close it. Its node answers the four things a wallet asks of
// a chain: the coins an address holds, the protocol parameters, a submit, and the
// time. So with `--head <url>`, balance, utxos, transfer, asset send and swap work
// inside a head exactly as on the chain, built and signed by the same code, which
// is the point: nothing here builds a transaction.
//
// The head's API has no authentication of its own, so whoever runs one in front of
// others puts it behind a proxy that needs credentials. Those come from the
// environment, ADA_HEAD_HEADERS, as a JSON object of request headers: never from
// an argument, because command lines land in shell history and process listings.

import type { AccountInfo, Asset, IFetcher, ISubmitter, Protocol, TransactionInfo, UTxO } from '@meshsdk/common';
import type { BlockfrostProvider, KoiosProvider, YaciProvider } from '@meshsdk/core';
import { AdaError } from './errors.ts';
import { EXIT_CHAIN_REJECTED, EXIT_CONFIG, EXIT_NETWORK } from './exit-codes.ts';

/** The environment variable that carries the head proxy's credentials. */
export const HEAD_HEADERS_ENV = 'ADA_HEAD_HEADERS';

/** How long one request to the head may take. A submit waits for the head to confirm, which takes about a second. */
const HEAD_REQUEST_TIMEOUT_MS = 30_000;
/** How long a taken transaction may wait for a snapshot to confirm it, and how often its outputs are looked for. */
const HEAD_CONFIRM_TIMEOUT_MS = 30_000;
const HEAD_CONFIRM_POLL_MS = 250;

/** The head node's own paths (hydra-node 2.x). */
const HEAD_PATHS = {
  utxo: 'snapshot/utxo',
  protocolParameters: 'protocol-parameters',
  transaction: 'transaction',
  head: 'head',
  commit: 'commit',
  decommit: 'decommit',
  submitOnChain: 'cardano-transaction',
} as const;

/** A coin in the head, as hydra-node writes it: ADA in lovelace, every other asset by policy and name. */
type HeadValue = { lovelace?: number | string | bigint } & Record<string, unknown>;
interface HeadTxOut {
  address: string;
  value: HeadValue;
  datumhash?: string | null;
  inlineDatumRaw?: string | null;
  referenceScript?: unknown;
}

/** The answers hydra-node gives a submit. Only the first means the transaction is in the head. */
type SubmitAnswer =
  | { tag: 'SubmitTxConfirmed'; snapshotNumber: number }
  | { tag: 'SubmitTxSubmitted' }
  | { tag: 'SubmitTxInvalid'; validationError: string }
  | { tag: 'SubmitTxRejected'; reason: string };

export class HeadProvider implements IFetcher, ISubmitter {
  readonly url: string;
  /** The chain the head settles on, which answers for the time. */
  readonly chain: YaciProvider | BlockfrostProvider | KoiosProvider;
  private readonly headers: Record<string, string>;
  /** The head's ledger parameters, read once by `load()`: every transaction built for the head is priced by them. */
  private loaded: Protocol | undefined;

  constructor(url: string, chain: YaciProvider | BlockfrostProvider | KoiosProvider, env: NodeJS.ProcessEnv = process.env) {
    this.chain = chain;
    this.url = url.endsWith('/') ? url : `${url}/`;
    this.headers = headerFrom(env[HEAD_HEADERS_ENV]);
  }

  /** Reads the head's parameters, which `parameters` then answers without a request. */
  async load(): Promise<this> {
    this.loaded = await this.fetchProtocolParameters();
    return this;
  }

  /** The head's ledger parameters, as `load()` read them. */
  get parameters(): Protocol {
    if (this.loaded === undefined) throw new AdaError('head_not_loaded', 'the head\'s parameters were not read before a transaction was built', EXIT_CONFIG);
    return this.loaded;
  }

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const all = await this.utxos();
    return all.filter((utxo) => utxo.output.address === address
      && (asset === undefined || utxo.output.amount.some((held) => held.unit === asset)));
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    const all = await this.utxos();
    return all.filter((utxo) => utxo.input.txHash === hash && (index === undefined || utxo.input.outputIndex === index));
  }

  /** A head has one set of parameters, whatever the epoch. */
  async fetchProtocolParameters(_epoch?: number): Promise<Protocol> {
    return protocolFrom(await this.get(HEAD_PATHS.protocolParameters) as Record<string, unknown>);
  }

  /** A head keeps no stake accounts: nothing is delegated or rewarded inside one. */
  async fetchAccountInfo(_address: string): Promise<AccountInfo> {
    return { active: false, balance: '0', rewards: '0', withdrawals: '0' };
  }

  /** The head's cost models, in the order Mesh expects: Plutus V1, V2, V3. */
  async fetchCostModels(_epoch?: number): Promise<number[][]> {
    const models = ((await this.get(HEAD_PATHS.protocolParameters)) as { costModels?: Record<string, number[]> }).costModels ?? {};
    return ['PlutusV1', 'PlutusV2', 'PlutusV3'].map((language) => models[language] ?? []);
  }

  /**
   * A head keeps no history: only the coins its last snapshot holds. A transaction in one is known by whether its
   * outputs are there.
   */
  async fetchTxInfo(hash: string): Promise<TransactionInfo> { throw notInHead(`a transaction's history (${hash})`); }
  async fetchAddressTxs(address: string): Promise<TransactionInfo[]> { throw notInHead(`an address's history (${address})`); }
  async fetchAssetAddresses(asset: string): Promise<{ address: string; quantity: string }[]> { throw notInHead(`who holds ${asset}`); }
  async fetchAssetMetadata(asset: string): Promise<never> { throw notInHead(`${asset}'s metadata`); }
  async fetchBlockInfo(hash: string): Promise<never> { throw notInHead(`block ${hash}`); }
  async fetchCollectionAssets(policyId: string): Promise<never> { throw notInHead(`the assets of policy ${policyId}`); }
  async fetchGovernanceProposal(txHash: string): Promise<never> { throw notInHead(`governance proposal ${txHash}`); }
  async get(path: string): Promise<unknown> {
    const response = await this.request(path, { method: 'GET' });
    return response.json();
  }

  /** Submits to the head and answers the transaction's hash once a snapshot holds it, else the head's reason. */
  async submitTx(tx: string): Promise<string> {
    const response = await this.request(HEAD_PATHS.transaction, {
      method: 'POST',
      body: JSON.stringify({ type: 'Tx ConwayEra', description: '', cborHex: tx }),
    });
    const answer = (await response.json()) as SubmitAnswer | string;
    const { resolveTxHash } = await import('@meshsdk/core');
    const hash = resolveTxHash(tx);
    // A transaction the head cannot even decode is answered in prose, with none of the four tags.
    if (typeof answer === 'string') throw new AdaError('head_refused', `the head refused the transaction: ${answer.slice(0, 300)}`, EXIT_CHAIN_REJECTED);
    switch (answer.tag) {
      case 'SubmitTxConfirmed':
        return hash;
      case 'SubmitTxInvalid':
        throw new AdaError('head_rejected', `the head refused the transaction: ${answer.validationError}`, EXIT_CHAIN_REJECTED);
      case 'SubmitTxRejected':
        throw new AdaError('head_unavailable', `the head could not take the transaction now: ${answer.reason}`, EXIT_NETWORK, 'try again shortly');
      case 'SubmitTxSubmitted':
        // Taken, and confirmed once the parties sign a snapshot holding it: its outputs are then the head's coins.
        if (await this.holdsOutputsOf(hash)) return hash;
        throw new AdaError('head_unconfirmed', 'the head took the transaction but did not confirm it in time', EXIT_NETWORK,
          `check the head's coins before submitting again: ada utxos --head ${this.url}`);
      default:
        // An answer of a kind this version does not know is never taken for a transaction in the head.
        throw new AdaError('head_refused', `the head answered the transaction in a way this tool does not know: ${JSON.stringify(answer).slice(0, 300)}`, EXIT_CHAIN_REJECTED);
    }
  }

  /** Whether a snapshot holds the outputs of this transaction, asked until HEAD_CONFIRM_TIMEOUT_MS has passed. */
  private async holdsOutputsOf(hash: string): Promise<boolean> {
    const deadline = Date.now() + HEAD_CONFIRM_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if ((await this.utxos()).some((utxo) => utxo.input.txHash === hash)) return true;
      await new Promise((resolve) => setTimeout(resolve, HEAD_CONFIRM_POLL_MS));
    }
    return false;
  }

  /** The slot of the last point of the chain the head has seen; null for a head with no chain behind it (offline). */
  async chainSlot(): Promise<number | null> {
    const head = (await this.get(HEAD_PATHS.head)) as { contents?: { chainState?: { recordedAt?: { slot?: number } | null } } };
    const slot = head.contents?.chainState?.recordedAt?.slot;
    return typeof slot === 'number' ? slot : null;
  }

  /** The head's state, as its node names it: Idle, Initial, Open, Closed, FanoutPossible or Final. */
  async state(): Promise<string> {
    const head = (await this.get(HEAD_PATHS.head)) as { tag?: string };
    return head.tag ?? 'unknown';
  }

  /**
   * Has the head draft a deposit: `blueprint` is an unsigned transaction spending `coins` whose outputs are exactly
   * what goes into the head; whatever else the coins hold comes back on the chain to `changeAddress`. The draft comes
   * back unsigned, for the coins' owner to sign; the head's operator may pay its fee.
   */
  async draftDeposit(coins: readonly UTxO[], blueprint: string, changeAddress: string): Promise<string | { tooLow: bigint }> {
    const response = await this.request(HEAD_PATHS.commit, {
      method: 'POST',
      body: exactJson({
        blueprintTx: { type: 'Tx ConwayEra', description: '', cborHex: blueprint },
        utxo: Object.fromEntries(coins.map((coin) => [`${coin.input.txHash}#${coin.input.outputIndex}`, headTxOutFrom(coin)])),
        changeAddress,
      }),
    });
    const draft = (await response.json()) as { cborHex?: string; tag?: string; minimumValue?: number };
    // The head keeps its own floor for a deposit, above the ledger's minimum for the same output.
    if (draft.tag === 'DepositTooLow' && typeof draft.minimumValue === 'number') return { tooLow: BigInt(draft.minimumValue) };
    if (typeof draft.cborHex !== 'string') throw new AdaError('head_refused', `the head drafted no deposit: ${JSON.stringify(draft).slice(0, 300)}`, EXIT_NETWORK);
    return draft.cborHex;
  }

  /**
   * Submits a signed transaction on the chain through the head's own node: the node the head watches, so a deposit
   * it drafted is seen by it as soon as the chain is.
   */
  async submitOnChain(signedTx: string): Promise<string> {
    const response = await this.request(HEAD_PATHS.submitOnChain, {
      method: 'POST',
      body: JSON.stringify({ type: 'Tx ConwayEra', description: '', cborHex: signedTx }),
    });
    const answer = (await response.json()) as { tag?: string };
    if (answer.tag !== 'TransactionSubmitted') {
      const said = JSON.stringify(answer);
      throw new AdaError('head_refused', `the head's node did not submit it: ${said.slice(0, 300)}`, EXIT_CHAIN_REJECTED, undefined, spentInputsIn(said).join(','));
    }
    const { resolveTxHash } = await import('@meshsdk/core');
    return resolveTxHash(signedTx);
  }

  /** Asks the head to pay a signed transaction's outputs out on the chain: a withdrawal of the coins it spends. */
  async withdraw(signedTx: string): Promise<void> {
    await this.request(HEAD_PATHS.decommit, {
      method: 'POST',
      body: JSON.stringify({ type: 'Tx ConwayEra', description: '', cborHex: signedTx }),
    });
  }

  private async utxos(): Promise<UTxO[]> {
    const set = (await this.get(HEAD_PATHS.utxo)) as Record<string, HeadTxOut>;
    return Object.entries(set).map(([ref, out]) => utxoFrom(ref, out));
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(new URL(path, this.url), {
        ...init,
        headers: { 'content-type': 'application/json', ...this.headers },
        signal: AbortSignal.timeout(HEAD_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new AdaError('head_unreachable', `could not reach the head at ${this.url}: ${message}`, EXIT_NETWORK);
    }
    // A submit answers 400 and 503 with a reason the caller needs, so those bodies are read, not refused here.
    if (!response.ok && !((path === HEAD_PATHS.transaction || path === HEAD_PATHS.submitOnChain || path === HEAD_PATHS.commit) && (response.status === 400 || response.status === 503))) {
      const text = (await response.text()).slice(0, 300);
      throw new AdaError('head_refused', `the head at ${this.url} answered ${response.status}: ${text}`, EXIT_NETWORK,
        response.status === 401 || response.status === 403 ? `check the credentials in ${HEAD_HEADERS_ENV}` : undefined);
    }
    return response;
  }
}

/** The inputs a chain's refusal names as already spent (BadInputsUTxO), as `<tx hash>#<index>`. */
export function spentInputsIn(refusal: string): string[] {
  const bad = refusal.indexOf('BadInputsUTxO');
  if (bad < 0) return [];
  const end = refusal.indexOf('ConwayUtxowFailure', bad + 1);
  const part = refusal.slice(bad, end < 0 ? undefined : end);
  return [...part.matchAll(/unTxId = SafeHash \\?"([0-9a-f]{64})\\?"\}\) \(TxIx \{unTxIx = (\d+)\}/g)].map((m) => `${m[1]}#${m[2]}`);
}

/** What a head cannot answer, since it keeps only its current coins. */
function notInHead(what: string): AdaError {
  return new AdaError('not_in_head', `a Hydra head keeps no record of ${what}`, EXIT_CONFIG, 'ask the chain instead: drop --head');
}

/** The head proxy's credentials, from the environment; none when unset. */
function headerFrom(raw: string | undefined): Record<string, string> {
  if (raw === undefined || raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AdaError('head_headers_invalid', `${HEAD_HEADERS_ENV} is not JSON`, EXIT_CONFIG,
      `set it to an object of header names and values, such as {"authorization":"Bearer …"}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)
    || !Object.values(parsed).every((value) => typeof value === 'string')) {
    throw new AdaError('head_headers_invalid', `${HEAD_HEADERS_ENV} must be an object of header names and string values`, EXIT_CONFIG);
  }
  return parsed as Record<string, string>;
}

/** One coin of the head as Mesh writes it. */
export function utxoFrom(ref: string, out: HeadTxOut): UTxO {
  const hash = ref.split('#')[0] ?? '';
  const index = Number(ref.split('#')[1]);
  return {
    input: { txHash: hash, outputIndex: index },
    output: {
      address: out.address,
      amount: assetsFrom(out.value),
      ...(out.datumhash ? { dataHash: out.datumhash } : {}),
      ...(out.inlineDatumRaw ? { plutusData: out.inlineDatumRaw } : {}),
    },
  };
}

/** A coin of the chain as hydra-node reads one: its address and value, ADA in lovelace and each asset by policy and name. */
export function headTxOutFrom(coin: UTxO): HeadTxOut {
  const value: HeadValue = {};
  for (const { unit, quantity } of coin.output.amount) {
    if (unit === 'lovelace') { value.lovelace = BigInt(quantity); continue; }
    const policy = unit.slice(0, 56);
    const names = (value[policy] ?? {}) as Record<string, bigint>;
    names[unit.slice(56)] = BigInt(quantity);
    value[policy] = names;
  }
  return { address: coin.output.address, value, datumhash: coin.output.dataHash ?? null, inlineDatumRaw: coin.output.plutusData ?? null, referenceScript: null };
}

/** JSON with every bigint written as the exact integer it is: hydra-node reads quantities as numbers, past 2^53 too. */
export function exactJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? `${BIG_MARK}${v}` : v)).replace(new RegExp(`"${BIG_MARK}(\\d+)"`, 'g'), '$1');
}
const BIG_MARK = '__ada_exact_integer__';

/** A head value's assets: lovelace first, then each asset by its unit, policy id and name together. */
export function assetsFrom(value: HeadValue): Asset[] {
  const assets: Asset[] = [{ unit: 'lovelace', quantity: String(value.lovelace ?? 0) }];
  for (const [policy, names] of Object.entries(value)) {
    if (policy === 'lovelace' || typeof names !== 'object' || names === null) continue;
    for (const [name, quantity] of Object.entries(names as Record<string, number | string>)) {
      assets.push({ unit: `${policy}${name}`, quantity: String(quantity) });
    }
  }
  return assets;
}

/** The head's protocol parameters, written as cardano-cli writes them, in Mesh's names. */
export function protocolFrom(p: Record<string, unknown>): Protocol {
  const number = (key: string): number => Number(p[key] ?? 0);
  const prices = (p.executionUnitPrices ?? {}) as { priceMemory?: number; priceSteps?: number };
  const tx = (p.maxTxExecutionUnits ?? {}) as { memory?: number; steps?: number };
  const block = (p.maxBlockExecutionUnits ?? {}) as { memory?: number; steps?: number };
  return {
    epoch: 0,
    minFeeA: number('txFeePerByte'),
    minFeeB: number('txFeeFixed'),
    maxBlockSize: number('maxBlockBodySize'),
    maxTxSize: number('maxTxSize'),
    maxBlockHeaderSize: number('maxBlockHeaderSize'),
    keyDeposit: number('stakeAddressDeposit'),
    poolDeposit: number('stakePoolDeposit'),
    decentralisation: 0,
    minPoolCost: String(p.minPoolCost ?? 0),
    priceMem: Number(prices.priceMemory ?? 0),
    priceStep: Number(prices.priceSteps ?? 0),
    maxTxExMem: String(tx.memory ?? 0),
    maxTxExSteps: String(tx.steps ?? 0),
    maxBlockExMem: String(block.memory ?? 0),
    maxBlockExSteps: String(block.steps ?? 0),
    maxValSize: number('maxValueSize'),
    collateralPercent: number('collateralPercentage'),
    maxCollateralInputs: number('maxCollateralInputs'),
    coinsPerUtxoSize: number('utxoCostPerByte'),
    minFeeRefScriptCostPerByte: number('minFeeRefScriptCostPerByte'),
  };
}
