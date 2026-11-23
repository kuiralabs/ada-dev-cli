// Reading an offer opens no key. An agent's home reads offers beside a running
// proof and holds its passphrase only for what signs, so `swap inspect` reads
// the wallet's recorded address instead of decrypting it; `sign` still needs
// the passphrase. Before 22 Nov 2026 inspect opened the key, so an encrypted
// wallet without ADA_WALLET_PASSPHRASE could not read an offer at all.
//
// A throwaway HOME holds a new encrypted wallet; the offer is a live one from
// ADA_TEST_WALLET, built and never signed by anyone else.
//
//   ADA_TEST_NETWORK=preprod ADA_TEST_WALLET=preprod-test ADA_TEST_TAKER=preprod-test2 \
//     npx vitest run src/__tests__/devnet/swap-inspect-locked.chain.test.ts

import { describe, expect, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ada, chain, CLI, NETWORK, TEST_TIMEOUT } from './harness.ts';

const TAKER = process.env.ADA_TEST_TAKER;
if (!TAKER) throw new Error('ADA_TEST_TAKER must name a second funded wallet on ' + NETWORK);

const home = mkdtempSync(join(tmpdir(), 'ada-locked-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const passphrase = randomBytes(24).toString('hex');

/** The CLI under the throwaway HOME, with or without the passphrase. */
function adaLocked(args: string[], withPassphrase: boolean): Record<string, any> {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.ADA_WALLET_PASSPHRASE;
  if (withPassphrase) env.ADA_WALLET_PASSPHRASE = passphrase;
  try {
    return JSON.parse(execFileSync('npx', ['tsx', CLI, ...args, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 300_000, env }));
  } catch (err) {
    return JSON.parse((err as { stdout?: string }).stdout ?? '');
  }
}

describe(`reading an offer from an encrypted wallet (${NETWORK})`, () => {
  chain()('needs no passphrase, while signing still does', async () => {
    expect(adaLocked(['wallet', 'generate', 'locked'], false).ok).toBe(true);
    expect(adaLocked(['wallet', 'encrypt', 'locked'], true).encrypted).toBe(true);
    // Once the key has been opened on this network, its address is recorded.
    expect(adaLocked(['balance', '--network', NETWORK], true).ok).toBe(true);
    const stored = JSON.parse(readFileSync(join(home, '.ada', 'wallets', 'locked.json'), 'utf8'));
    expect(stored.addresses[NETWORK]).toMatch(/^addr_test1/);

    const taker = ada(['wallet', 'info', TAKER]).paymentAddress as string;
    const built = ada(['swap', 'build', '--with', taker, '--give', '2ADA', '--want', '1ADA', '--expires-in', '10m', '--yes']);
    expect(built.code ?? 'ok', built.message ?? '').toBe('ok');

    const seen = adaLocked(['swap', 'inspect', built.offer, '--network', NETWORK], false);
    expect(seen.code ?? 'ok', seen.message ?? '').toBe('ok');
    expect(seen).toMatchObject({ id: built.id, role: 'observer', takeable: true, expired: false });

    expect(adaLocked(['swap', 'sign', built.offer, '--network', NETWORK, '--yes'], false).code).toBe('passphrase_required');
  }, TEST_TIMEOUT);
});
