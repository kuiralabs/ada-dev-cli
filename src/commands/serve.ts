// ada serve: run commands one after another in one process that stays up.
//
// Starting the CLI costs its libraries' load before any command runs: half a second on a laptop, two and a half on a
// busy ARM board. A program that runs many commands for the same wallet (an agent's home) pays that once with `serve`
// instead of on every call.
//
// The protocol is one JSON object per line. A request on stdin:
//   { "id": 1, "argv": ["balance", "--wallet", "alice"], "env": { ... }, "cwd": "/path" }
// and its answer on stdout, the document the same command prints with `--json`:
//   { "serve": 1, "id": 1, "document": { "ok": true, "command": "balance", ... } }
// `env`, when given, is the whole environment for that command alone, as a separate run would get it; `cwd` is the
// folder it runs in. Requests run one at a time, in the order they came. Only lines carrying `"serve"` are answers:
// anything else a library prints on stdout is not, so it can never be mistaken for one. A first line says it is ready.
//
// Not served: `serve` itself, and commands that read stdin (`wallet import` reads a recovery phrase there, which here
// is the request stream): run those as a separate `ada` call.

import { createInterface } from 'node:readline';
import type { Args } from '../lib/argv.ts';
import { loaderFor } from '../lib/commands.ts';
import { PKG_VERSION } from '../lib/pkg.ts';
import { captureCommand } from '../lib/run-command.ts';

export const SERVE_PROTOCOL = 1;

interface Request {
  readonly id: string | number;
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

/** Why a request can't be served, or null when it can. */
function refusal(argv: readonly string[]): string | null {
  if (argv[0] === 'serve') return 'serve does not run inside serve';
  if (argv[0] === 'wallet' && argv[1] === 'import') return 'wallet import reads its phrase on stdin, which serve uses for requests: run it as its own `ada` call';
  if (argv.includes('--help') || argv.includes('-h')) return 'help is for a person: run it as its own `ada` call';
  return null;
}

function failure(command: string, code: string, message: string): Record<string, unknown> {
  return { ok: false, error: true, command, code, message };
}

function answer(id: Request['id'] | null, document: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ serve: SERVE_PROTOCOL, id, document }) + '\n');
}

function parseRequest(line: string): Request | string {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return 'not a JSON object';
  }
  if (typeof value !== 'object' || value === null) return 'not a JSON object';
  const { id, argv, env, cwd } = value as Record<string, unknown>;
  if (typeof id !== 'string' && typeof id !== 'number') return 'id must be a string or a number';
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((part) => typeof part === 'string')) return 'argv must be a non-empty list of strings';
  if (env !== undefined && (typeof env !== 'object' || env === null || !Object.values(env).every((part) => typeof part === 'string'))) return 'env must be an object of strings';
  if (cwd !== undefined && typeof cwd !== 'string') return 'cwd must be a string';
  return { id, argv: argv as string[], env: env as Record<string, string> | undefined, cwd: cwd as string | undefined };
}

/** Runs one request as a separate run would see it: its own environment and folder, put back afterwards. */
async function serveOne(request: Request): Promise<Record<string, unknown>> {
  const [name, ...rest] = request.argv;
  const refused = refusal(request.argv);
  if (refused !== null) return failure(name, 'not_served', refused);
  const loader = loaderFor(name);
  if (!loader) return failure(name, 'unknown_command', `unknown command: ${name}`);

  const savedEnv = { ...process.env };
  const savedCwd = process.cwd();
  try {
    if (request.env !== undefined) {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, request.env);
    }
    if (request.cwd !== undefined) process.chdir(request.cwd);
    return (await captureCommand(name, rest, loader)).document;
  } catch (err) {
    // chdir into a folder that is not there, before the command ran.
    return failure(name, 'serve_failed', err instanceof Error ? err.message : String(err));
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    process.chdir(savedCwd);
    // A command may set an exit code for its own run; it says nothing about the next one.
    process.exitCode = undefined;
  }
}

export default async function serve(_args: Args): Promise<void> {
  process.stdout.write(JSON.stringify({ serve: SERVE_PROTOCOL, ready: true, version: PKG_VERSION }) + '\n');
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const request = parseRequest(line);
    if (typeof request === 'string') {
      answer(null, failure('serve', 'bad_request', request));
      continue;
    }
    answer(request.id, await serveOne(request));
  }
}
