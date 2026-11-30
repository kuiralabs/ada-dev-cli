// ada serve, as a program driving it sees it: the CLI started once, commands sent one per line, each answered with the
// document a separate `ada … --json` run prints, in that run's own environment and folder. Real processes and real
// wallets in throwaway home folders; nothing here touches a network.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'ada.ts');
const TIMEOUT_MS = 120_000;

const homeA = mkdtempSync(join(tmpdir(), 'ada-serve-a-'));
const homeB = mkdtempSync(join(tmpdir(), 'ada-serve-b-'));
const ownHome = mkdtempSync(join(tmpdir(), 'ada-serve-own-'));

function envFor(home: string): Record<string, string> {
  return { ...process.env, HOME: home, ADA_WALLET_PASSPHRASE: '' } as Record<string, string>;
}

/** A separate run, as a program runs the CLI today: its JSON document, whether it succeeded or refused. */
function separately(args: string[], home: string): Record<string, unknown> {
  try {
    return JSON.parse(execFileSync('npx', ['tsx', CLI, ...args, '--json'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: TIMEOUT_MS, env: envFor(home),
    }));
  } catch (err) {
    // A refusal exits non-zero and still prints its document on stdout.
    return JSON.parse((err as { stdout?: string }).stdout ?? '{}');
  }
}

let server: ChildProcessWithoutNullStreams;
const answers: Record<string, unknown>[] = [];
const waiters: ((line: Record<string, unknown>) => void)[] = [];

/** The next line serve writes that carries "serve", skipping anything else on stdout. */
function nextAnswer(): Promise<Record<string, unknown>> {
  const ready = answers.shift();
  if (ready) return Promise.resolve(ready);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('serve did not answer in time')), TIMEOUT_MS);
    waiters.push((line) => { clearTimeout(timer); resolve(line); });
  });
}

async function ask(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  server.stdin.write(JSON.stringify(request) + '\n');
  return nextAnswer();
}

beforeAll(async () => {
  separately(['wallet', 'generate', 'alice'], homeA);
  separately(['wallet', 'generate', 'bob'], homeB);
  server = spawn('npx', ['tsx', CLI, 'serve'], { env: envFor(ownHome), stdio: ['pipe', 'pipe', 'pipe'] });
  createInterface({ input: server.stdout }).on('line', (text) => {
    let line: Record<string, unknown>;
    try { line = JSON.parse(text); } catch { return; }
    if (!('serve' in line)) return;
    const waiter = waiters.shift();
    if (waiter) waiter(line); else answers.push(line);
  });
  const hello = await nextAnswer();
  expect(hello).toMatchObject({ serve: 1, ready: true });
}, TIMEOUT_MS);

afterAll(() => {
  server?.kill();
  for (const dir of [homeA, homeB, ownHome]) rmSync(dir, { recursive: true, force: true });
});

describe('ada serve', () => {
  it('answers a command with exactly the document a separate run prints', async () => {
    const served = await ask({ id: 1, argv: ['wallet', 'info', 'alice'], env: envFor(homeA) });
    expect(served.id).toBe(1);
    expect(served.document).toEqual(separately(['wallet', 'info', 'alice'], homeA));
    expect((served.document as { ok: boolean }).ok).toBe(true);
  }, TIMEOUT_MS);

  it('runs each request in its own environment, and puts its own back afterwards', async () => {
    const a = (await ask({ id: 'a', argv: ['wallet', 'list'], env: envFor(homeA) })).document as { wallets: { name: string }[] };
    const b = (await ask({ id: 'b', argv: ['wallet', 'list'], env: envFor(homeB) })).document as { wallets: { name: string }[] };
    const own = (await ask({ id: 'own', argv: ['wallet', 'list'] })).document as { wallets: { name: string }[] };
    expect(a.wallets.map((each) => each.name)).toEqual(['alice']);
    expect(b.wallets.map((each) => each.name)).toEqual(['bob']);
    // No env given: the server's own, untouched by the two before.
    expect(own.wallets).toEqual([]);
  }, TIMEOUT_MS);

  it('runs a request in the folder it names, and in its own folder again after', async () => {
    const elsewhere = (await ask({ id: 'cwd', argv: ['wallet', 'list'], env: envFor(homeA), cwd: homeB })).document as { ok: boolean };
    expect(elsewhere.ok).toBe(true);
    const missing = (await ask({ id: 'gone', argv: ['wallet', 'list'], cwd: join(homeB, 'not-there') })).document as { code: string };
    expect(missing.code).toBe('serve_failed');
    const after = (await ask({ id: 'after', argv: ['wallet', 'list'], env: envFor(homeA) })).document as { wallets: { name: string }[] };
    expect(after.wallets.map((each) => each.name)).toEqual(['alice']);
  }, TIMEOUT_MS);

  it('keeps serving after a command fails, a request is malformed, or names no command', async () => {
    const failed = (await ask({ id: 2, argv: ['wallet', 'info', 'nobody'], env: envFor(homeA) })).document as { ok: boolean };
    expect(failed.ok).toBe(false);
    // The same refusal a separate run gives, code and message alike.
    expect(failed).toEqual(separately(['wallet', 'info', 'nobody'], homeA));
    server.stdin.write('not json\n');
    expect(await nextAnswer()).toMatchObject({ id: null, document: { ok: false, code: 'bad_request' } });
    expect((await ask({ id: 3, argv: ['teleport'] })).document).toMatchObject({ ok: false, code: 'unknown_command' });
    expect((await ask({ id: 4, argv: ['wallet', 'list'], env: envFor(homeB) })).document).toMatchObject({ ok: true });
  }, TIMEOUT_MS);

  it('refuses what it cannot serve: itself, a command that reads stdin, and help', async () => {
    expect((await ask({ id: 5, argv: ['serve'] })).document).toMatchObject({ ok: false, code: 'not_served' });
    expect((await ask({ id: 6, argv: ['wallet', 'import', 'carol'] })).document).toMatchObject({ ok: false, code: 'not_served' });
    expect((await ask({ id: 7, argv: ['balance', '--help'] })).document).toMatchObject({ ok: false, code: 'not_served' });
  }, TIMEOUT_MS);
});
