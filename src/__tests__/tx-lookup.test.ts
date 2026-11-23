// Where a transaction was recorded, on a chain service without transaction
// details. DijkstraNet's Koios answers 404 to `tx_info` (run on 22 Nov 2026),
// so `tx status` called every transaction there not found, forever. Its block
// is now found from its confirmations, counted back from the tip, and checked
// against the block's own transactions.
//
// The service here is a real HTTP server on this machine answering with what
// DijkstraNet's Koios answered for one of its transactions that day.

import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolveNetwork, type AdaConfig } from '../lib/cli-config.ts';
import { makeProvider } from '../lib/mesh.ts';
import { confirmedAt, FEE_NOT_SERVED } from '../lib/tx-lookup.ts';

// A transaction on DijkstraNet, its block, and that block's place, as Koios listed them.
const TX = 'f3bef0f5ae268aac3f0ff75ea1ea26111c2f41c533b05c9bde308c4a979aad1d';
const BLOCK = { hash: '65e3eafbf5fee2badac69e7da523963305e6742828a17a7ae2ca5fdc7569035a', block_height: 150514, block_time: 1795380272, abs_slot: 3098672 };
const CONFIRMATIONS = 469;
// The next block, holding another transaction.
const NEXT = { hash: 'b'.repeat(64), block_height: 150515, block_time: 1795380290, abs_slot: 3098690 };
const OTHER_TX = 'c'.repeat(64);

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
});

/** DijkstraNet's Koios, with the tip `tipHeight` blocks high: no `tx_info`, as it serves none. */
async function dijkstraKoios(tipHeight: number): Promise<string> {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = req.url ?? '';
      const send = (status: number, rows: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rows));
      };
      if (url.startsWith('/api/v1/tip')) return send(200, [{ abs_slot: 3_099_000, block_no: tipHeight, block_time: 1_795_380_600, epoch_no: 35, hash: 'd'.repeat(64) }]);
      if (url.startsWith('/api/v1/tx_status')) {
        const asked = (JSON.parse(body) as { _tx_hashes: string[] })._tx_hashes[0];
        return send(200, [{ tx_hash: asked, num_confirmations: asked === TX ? CONFIRMATIONS : null }]);
      }
      if (url.startsWith('/api/v1/blocks?block_height=eq.')) {
        const height = Number(url.split('eq.')[1].split('&')[0]);
        return send(200, [BLOCK, NEXT].filter((b) => b.block_height === height));
      }
      if (url.startsWith('/api/v1/block_txs')) {
        const asked = (JSON.parse(body) as { _block_hashes: string[] })._block_hashes[0];
        const tx = asked === BLOCK.hash ? TX : asked === NEXT.hash ? OTHER_TX : undefined;
        return send(200, tx ? [{ block_hash: asked, tx_hash: tx }] : []);
      }
      // What DijkstraNet's Koios answers to anything it does not serve, tx_info among them.
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Query not Found! Please verify syntax referring to examples from https://api.koios.rest');
    });
  });
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/v1`;
}

const providerFor = (apiUrl: string) => {
  const config: AdaConfig = { network: 'dijkstra', endpoints: { dijkstra: { apiUrl } } };
  const network = resolveNetwork(config, 'dijkstra');
  return { network, provider: makeProvider(network) };
};

describe('a transaction on a chain service without transaction details', () => {
  it('is placed in its block, from its confirmations', async () => {
    const { network, provider } = providerFor(await dijkstraKoios(BLOCK.block_height + CONFIRMATIONS - 1));
    expect(await confirmedAt(provider, network, TX)).toEqual({
      slot: BLOCK.abs_slot,
      block: BLOCK.block_height,
      blockHash: BLOCK.hash,
      blockTime: '2026-11-22T20:44:32.000Z',
      feeUnavailable: FEE_NOT_SERVED,
      confirmations: CONFIRMATIONS,
    });
  }, 30_000);

  it('is still placed right when a block arrived between reading its confirmations and the tip', async () => {
    // The tip is one block higher than the confirmations count from, so the counted block is the next one, which does
    // not hold the transaction; the block's own list says so, and the one before does.
    const { network, provider } = providerFor(await dijkstraKoios(BLOCK.block_height + CONFIRMATIONS));
    const found = await confirmedAt(provider, network, TX);
    expect(found?.block).toBe(BLOCK.block_height);
    expect(found?.blockHash).toBe(BLOCK.hash);
  }, 30_000);

  it('is not found while no block confirms it', async () => {
    const { network, provider } = providerFor(await dijkstraKoios(BLOCK.block_height + CONFIRMATIONS - 1));
    expect(await confirmedAt(provider, network, OTHER_TX.replace(/c/g, 'e'))).toBeUndefined();
  }, 30_000);
});
