/**
 * `frumo vercel …`: fixture-only prototype of a Vercel bill audit. Routed here from src/cli.ts when
 * the first argument is "vercel". Unofficial; not affiliated with or endorsed by Vercel Inc.
 *
 * There is no live mode: no token is read, no Vercel API is called, and anything that looks like
 * a token on the command line is refused.
 */
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { CliIo } from '../cli.js';
import { UsageError } from '../util/errors.js';
import { looksLikeCredential } from '../util/secret.js';
import { ValidationError } from '../util/validate.js';
import { VERSION } from '../version.js';
import { runVercelAnalysis } from './analysis.js';
import type { VercelSourceKind } from './analysis.js';
import { VERCEL_PRICING_RETRIEVED } from './pricing.js';
import { renderVercelJson, renderVercelTerminal } from './report.js';
import { parseVercelSnapshot } from './snapshot.js';
import type { VercelSnapshot } from './snapshot.js';

export const VERCEL_HELP = `frumo vercel: estimate what drives a Vercel Pro bill from a usage snapshot (prototype).
Unofficial; not affiliated with or endorsed by Vercel Inc. Fixture-only: no live mode, no Vercel API calls.

Usage
  frumo vercel demo                       Run on a bundled fictional team (no account, no network)
  frumo vercel --from <snapshot.json>     Run on your own snapshot (schema: docs/vercel.md)

Options
  --json                     Print the full report as JSON (schema frumo.vercel.report/v0)
  --no-color / --color       Force colors off/on (NO_COLOR is respected)
  -q, --quiet                No progress output
  -h, --help                 Show this help

There is no token option: a live audit is not part of this draft. Never pass a Vercel token
as an argument; frumo vercel refuses anything that looks like one.

Estimates use Vercel's public Pro list prices retrieved ${VERCEL_PRICING_RETRIEVED} ("starting at" iad1 rates
where prices vary by region). They are list-price run rates, not your invoice.
`;

export interface VercelArgs {
  mode: 'demo' | 'file' | 'help';
  from: string | null;
  json: boolean;
  color: boolean | null;
  quiet: boolean;
}

/** Flags that would carry a credential. */
const TOKEN_FLAG = /^--?(?:vercel[-_]?)?(?:token|api[-_]?key|apikey|key|secret|auth|auth[-_]?token|bearer|access[-_]?token)(?:[=\s].*)?$/is;
/** VERCEL_TOKEN=…, VERCEL_API_TOKEN, "Bearer …" and similar. */
const TOKEN_TEXT = /\bvercel[-_]?(?:api[-_]?)?(?:token|key|secret)\b|^bearer\s|\bauthorization\b/i;
/** Opaque strings shaped like an access token (Vercel tokens are long alphanumerics with no dots or slashes). */
const OPAQUE = /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{24,}$/;

export const VERCEL_TOKEN_REFUSAL =
  'frumo vercel has no live mode: a live Vercel audit is not part of this draft, so it takes no token. Do not pass secrets as command-line arguments (they end up in your shell history). Use "frumo vercel demo" or "frumo vercel --from <snapshot.json>".';

export function looksLikeVercelToken(arg: string): boolean {
  const trimmed = arg.trim();
  if (TOKEN_FLAG.test(trimmed) || TOKEN_TEXT.test(trimmed) || looksLikeCredential(trimmed)) return true;
  // Check every piece too, so "--from x abc…" pasted as one quoted argument is caught.
  return trimmed.split(/[\s=]+/).some((piece) => OPAQUE.test(piece) || looksLikeCredential(piece));
}

export function parseVercelArgs(argv: readonly string[]): VercelArgs {
  for (const arg of argv) if (looksLikeVercelToken(arg)) throw new UsageError(VERCEL_TOKEN_REFUSAL);
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    // node:util's message quotes the offending argument; keep only its kind so nothing the user typed is echoed.
    const code = (error as { code?: unknown }).code;
    const kind = code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'Unknown option' : 'Invalid option or value';
    throw new UsageError(`${kind}. frumo vercel takes only: demo, --from <file>, --json, --color/--no-color, -q, -h. There is no live mode.\nRun "frumo vercel --help" for the options.`);
  }
  const { values, positionals } = parsed;
  // Errors below never repeat the arguments, so a pasted secret is not printed back.
  if (positionals.length > 1) throw new UsageError('Too many arguments. Commands: vercel demo, vercel --from <snapshot.json>.');
  const command = positionals[0];
  if (command !== undefined && command !== 'demo' && command !== 'help') {
    throw new UsageError('Unknown command after "vercel". Commands: vercel demo, vercel --from <snapshot.json>. There is no live mode.');
  }
  let mode: VercelArgs['mode'];
  if (values.help || command === 'help') mode = 'help';
  else if (command === 'demo') mode = 'demo';
  else if (values.from !== undefined) mode = 'file';
  else throw new UsageError('Nothing to audit. Use "frumo vercel demo" or "frumo vercel --from <snapshot.json>".\nRun "frumo vercel --help" for details.');
  if (mode !== 'help' && command === 'demo' && values.from !== undefined) throw new UsageError('Choose one input: vercel demo or --from <file>.');
  if (values.color && values['no-color']) throw new UsageError('Use either --color or --no-color.');
  return {
    mode,
    from: values.from ?? null,
    json: values.json === true,
    color: values['no-color'] ? false : values.color ? true : null,
    quiet: values.quiet === true,
  };
}

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      from: { type: 'string' },
      json: { type: 'boolean' },
      color: { type: 'boolean' },
      'no-color': { type: 'boolean' },
      quiet: { type: 'boolean', short: 'q' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}

/** Path of the bundled fictional Vercel team (works from src/ and from dist/). */
export function vercelDemoSnapshotPath(): string {
  return fileURLToPath(new URL('../../fixtures/vercel-demo-snapshot.json', import.meta.url));
}

export async function readVercelDemoSnapshot(): Promise<VercelSnapshot> {
  const text = await readFile(vercelDemoSnapshotPath(), 'utf8');
  return parseVercelSnapshot(JSON.parse(text) as unknown, 'Vercel demo snapshot');
}

async function readVercelFile(path: string): Promise<VercelSnapshot> {
  try {
    if ((await stat(path)).size > 10 * 1024 * 1024) throw new UsageError('--from file is larger than 10 MB.');
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`Can't read --from file "${path}" (does it exist?).`);
  }
  let json: unknown;
  try {
    json = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new UsageError(`--from file "${path}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseVercelSnapshot(json, `Vercel snapshot "${basename(path)}"`);
}

/** Runs `frumo vercel …` (argv without "vercel") and returns the exit code. */
export async function runVercel(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    const args = parseVercelArgs(argv);
    if (args.mode === 'help') {
      io.stdout(VERCEL_HELP);
      return 0;
    }
    let snapshot: VercelSnapshot;
    let sourceKind: VercelSourceKind;
    if (args.mode === 'demo') {
      snapshot = await readVercelDemoSnapshot();
      sourceKind = 'demo';
    } else {
      snapshot = await readVercelFile(args.from ?? '');
      sourceKind = 'file';
    }
    const result = runVercelAnalysis(snapshot, { toolVersion: VERSION, sourceKind, ...(io.now ? { now: io.now } : {}) });
    if (args.json) io.stdout(renderVercelJson(result));
    else {
      const auto = io.stdoutIsTTY && io.env.NO_COLOR === undefined && io.env.TERM !== 'dumb';
      const forced = io.env.FORCE_COLOR !== undefined && io.env.FORCE_COLOR !== '0';
      io.stdout(renderVercelTerminal(result, { color: args.color ?? (forced || auto), width: io.columns ?? 100 }));
    }
    return 0;
  } catch (error) {
    // Messages never echo the arguments, so a refused token is not printed back.
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof UsageError) {
      io.stderr(`frumo: ${message}\n`);
      return 2;
    }
    if (error instanceof ValidationError) {
      io.stderr(`frumo: ${message}\n`);
      return 1;
    }
    io.stderr(`frumo: unexpected error: ${message}\n`);
    return 1;
  }
}
