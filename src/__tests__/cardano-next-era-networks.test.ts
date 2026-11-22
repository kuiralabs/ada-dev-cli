// DijkstraNet and MusashiNet, the public networks already running Cardano's next
// era (Dijkstra; MusashiNet with Leios on it). Each is named, read through the
// chain service that serves it, and timed from its own genesis; one no public
// service serves is refused with how to configure one, never read from another
// network's service.

import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { assertNetworkName, koiosBaseUrl, resolveNetwork, type AdaConfig } from '../lib/cli-config.ts';
import { configuredKoios } from '../lib/mesh.ts';
import { fromKoiosGenesis, resolveSlotConfig } from '../lib/slot-config.ts';
import { AdaError } from '../lib/errors.ts';

const config = (over: Partial<AdaConfig> = {}): AdaConfig => ({ network: 'devnet', endpoints: {}, ...over });

// The fields DijkstraNet's Koios answered for /genesis on 22 Nov 2026, as it sends them (numbers as text, start in seconds).
const DIJKSTRA_GENESIS = [{ networkmagic: '6', networkid: 'Testnet', epochlength: '86400', systemstart: 1792281600, slotlength: '1' }];
// Its tip at the same time: slot 3,058,037 began at 1795339637.
const DIJKSTRA_TIP = { slot: 3058037, time: 1795339637 };

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
});

/** A real HTTP service on this machine answering `/genesis` with `body`, as a Koios does. */
async function koiosServing(body: unknown, status = 200): Promise<string> {
  server = createServer((req, res) => {
    res.writeHead(req.url === '/api/v1/genesis' ? status : 404, { 'content-type': 'application/json' });
    res.end(req.url === '/api/v1/genesis' ? JSON.stringify(body) : '[]');
  });
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/v1`;
}

describe('the next-era networks by name', () => {
  it('are known networks, so --network dijkstra and --network musashi are accepted', () => {
    expect(assertNetworkName('dijkstra')).toBe('dijkstra');
    expect(assertNetworkName('musashi')).toBe('musashi');
  });

  it('DijkstraNet is read through its own public Koios with nothing configured', () => {
    const net = resolveNetwork(config(), 'dijkstra');
    expect(net.isLocal).toBe(false);
    expect(koiosBaseUrl(net)).toBe('https://dijkstra.koios.rest/api/v1');
  });

  it('MusashiNet, which no public Koios serves, is refused with how to configure one', () => {
    const net = resolveNetwork(config(), 'musashi');
    let thrown: unknown;
    try { koiosBaseUrl(net); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(AdaError);
    expect((thrown as AdaError).message).toBe('no public chain service serves musashi');
    expect((thrown as AdaError).hint).toContain('ada config set endpoints.musashi.apiUrl');
  });

  it('a configured address is honoured on a public network, where it used to be ignored', () => {
    const net = resolveNetwork(config({ endpoints: { musashi: { apiUrl: 'https://musashi.example/api/v1/' } } }), 'musashi');
    expect(koiosBaseUrl(net)).toBe('https://musashi.example/api/v1');
    const preprod = resolveNetwork(config({ endpoints: { preprod: { apiUrl: 'https://my-koios/api/v1' } } }), 'preprod');
    expect(koiosBaseUrl(preprod)).toBe('https://my-koios/api/v1');
  });
});

describe('a configured Koios', () => {
  const authOf = (provider: unknown) =>
    (provider as { _axiosInstance: { defaults: { headers: Record<string, unknown> } } })._axiosInstance.defaults.headers.Authorization;

  // Koios answered 403 to `Bearer undefined` and `Bearer ` and 200 to no header (DijkstraNet's, 22 Nov 2026).
  it('sends no Authorization header without a token, instead of MeshJS\'s "Bearer undefined"', () => {
    expect(authOf(configuredKoios('https://dijkstra.koios.rest/api/v1', undefined))).toBeUndefined();
    expect(authOf(configuredKoios('https://dijkstra.koios.rest/api/v1', ''))).toBeUndefined();
  });

  it('sends the token when one is given', () => {
    expect(authOf(configuredKoios('https://my-koios/api/v1', 'tok'))).toBe('Bearer tok');
  });
});

describe('the next-era networks are timed from their own genesis', () => {
  it('reads the start and slot length a Koios reports, in milliseconds', async () => {
    const base = await koiosServing(DIJKSTRA_GENESIS);
    expect(await fromKoiosGenesis(base)).toEqual({ zeroTime: 1792281600000, zeroSlot: 0, slotLength: 1000 });
  });

  it('agrees with the chain\'s own tip, where MeshJS\'s testnet values put every slot in 1970', async () => {
    const base = await koiosServing(DIJKSTRA_GENESIS);
    const net = resolveNetwork(config({ endpoints: { dijkstra: { apiUrl: base } } }), 'dijkstra');
    const result = await resolveSlotConfig(net, DIJKSTRA_TIP);
    expect(result.source).toBe('genesis');
    expect(result.verified).toBe(true);
    expect(result.driftSeconds).toBe(0);
  });

  it('a genesis that cannot be read falls back, and the tip check says it is wrong', async () => {
    const base = await koiosServing({ message: 'unavailable' }, 503);
    const net = resolveNetwork(config({ endpoints: { dijkstra: { apiUrl: base } } }), 'dijkstra');
    const result = await resolveSlotConfig(net, DIJKSTRA_TIP);
    expect(result.source).toBe('built-in');
    expect(result.verified).toBe(false);
  });

  it('a genesis without a start or slot length is not taken for one', async () => {
    expect(await fromKoiosGenesis(await koiosServing([{ networkmagic: '6' }]))).toBeUndefined();
  });
});
