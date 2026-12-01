/**
 * The "Frumo PostHog bill check" GitHub Action (bill-check/): the budget logic in check.mjs,
 * its summary, outputs and exit codes, that it never prints the key, and that action.yml/run.sh
 * never put an input into shell code.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AuditResult } from '../src/analysis/model.js';
import { renderJson } from '../src/report/json.js';
import { analyze, demo as demoSnapshot } from './helpers.js';

interface Total {
  usd: number;
  source: string;
}
type Status = 'ok' | 'warn' | 'over' | 'unknown';
interface Io {
  argv: string[];
  env: Record<string, string | undefined>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  append?: (path: string, text: string) => void;
}
interface CheckModule {
  SOURCE_PROJECTED: string;
  SOURCE_ESTIMATE: string;
  parseBudget(raw: unknown): number;
  parseWarnPercent(raw: unknown): number;
  parseBool(raw: unknown): boolean;
  pickTotal(report: unknown): Total | null;
  classify(total: number | undefined, budget: number, warnPercent: number): Status;
  topDrivers(report: unknown, n?: number): Array<{ title: string; costUsd: number }>;
  escapeMarkdown(text: string): string;
  formatOutputs(outputs: Record<string, string>): string;
  run(io: Io): number;
}

const root = fileURLToPath(new URL('..', import.meta.url));
const actionDir = join(root, 'bill-check');
const checkPath = join(actionDir, 'check.mjs');
const check = (await import(pathToFileURL(checkPath).href)) as CheckModule;
const dir = mkdtempSync(join(tmpdir(), 'frumo-bill-check-'));

const demo = JSON.parse(renderJson(analyze(await demoSnapshot()))) as AuditResult;
const demoPath = join(dir, 'demo-report.json');
writeFileSync(demoPath, JSON.stringify(demo));

function reportWith(patch: { projected?: number | null; total?: number; schema?: string }): Omit<AuditResult, 'schema'> & { schema: string } {
  const copy = JSON.parse(JSON.stringify(demo)) as Omit<AuditResult, 'schema'> & { schema: string };
  if (patch.projected !== undefined) copy.billingApi = { projectedTotalUsd: patch.projected, currentTotalUsd: null };
  if (patch.total !== undefined) copy.costs.totalUsd = patch.total;
  if (patch.schema !== undefined) copy.schema = patch.schema;
  return copy;
}

function runInProcess(env: Record<string, string>, report: string | null = demoPath) {
  const out: string[] = [];
  const err: string[] = [];
  const files: Record<string, string> = {};
  const code = check.run({
    argv: report === null ? [] : [report],
    env,
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    append: (path, text) => {
      files[path] = (files[path] ?? '') + text;
    },
  });
  return { code, out: out.join(''), err: err.join(''), files };
}

function runNode(env: Record<string, string>, report = demoPath) {
  const summary = join(mkdtempSync(join(dir, 'run-')), 'summary.md');
  const output = join(dir, `output-${Math.random().toString(36).slice(2)}.txt`);
  const result = spawnSync(process.execPath, [checkPath, report], {
    env: { PATH: process.env.PATH ?? '', GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, ...env },
    encoding: 'utf8',
  });
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '',
    output: existsSync(output) ? readFileSync(output, 'utf8') : '',
  };
}

describe('bill check: status logic', () => {
  it('classifies ok, warn and over, with warn starting exactly at warn% and over starting just above the budget', () => {
    expect(check.classify(799.99, 1000, 80)).toBe('ok');
    expect(check.classify(800, 1000, 80)).toBe('warn');
    expect(check.classify(999.99, 1000, 80)).toBe('warn');
    expect(check.classify(1000, 1000, 80)).toBe('warn');
    expect(check.classify(1000.01, 1000, 80)).toBe('over');
    expect(check.classify(0, 1000, 80)).toBe('ok');
    // 0.7 * 100 is 70.00000000000001 in floating point; the boundary must still be exact.
    expect(check.classify(70, 100, 70)).toBe('warn');
    expect(check.classify(110, 1000, 11)).toBe('warn');
  });

  it('is unknown without a finite number', () => {
    expect(check.classify(undefined, 1000, 80)).toBe('unknown');
    expect(check.classify(Number.NaN, 1000, 80)).toBe('unknown');
    expect(check.classify(Number.POSITIVE_INFINITY, 1000, 80)).toBe('unknown');
  });

  it('rejects a missing, NaN, zero or negative budget and a bad warn percent or flag', () => {
    for (const bad of [undefined, '', 'NaN', 'abc', '0', '-5', '1e3', '12; rm -rf /', 'Infinity']) {
      expect(() => check.parseBudget(bad), String(bad)).toThrow(/budget-usd must be a positive number/);
    }
    expect(check.parseBudget('1500')).toBe(1500);
    expect(check.parseBudget(' $2,500.50 ')).toBe(2500.5);
    expect(check.parseWarnPercent('')).toBe(80);
    expect(check.parseWarnPercent('90')).toBe(90);
    for (const bad of ['0', '101', 'NaN', '-1', 'eighty']) expect(() => check.parseWarnPercent(bad), bad).toThrow(/warn-at-percent/);
    expect(check.parseBool('')).toBe(true);
    expect(check.parseBool('FALSE')).toBe(false);
    expect(() => check.parseBool('yes')).toThrow(/true or false/);
  });

  it('prefers PostHog\'s projection over the list-price estimate, and falls back when it is not a finite number', () => {
    expect(check.pickTotal(reportWith({ projected: 2100, total: 1500 }))).toEqual({ usd: 2100, source: check.SOURCE_PROJECTED });
    expect(check.pickTotal(reportWith({ projected: null, total: 1500 }))).toEqual({ usd: 1500, source: check.SOURCE_ESTIMATE });
    expect(check.SOURCE_PROJECTED).toBe('PostHog projected');
    expect(check.SOURCE_ESTIMATE).toBe('Frumo estimate from list prices');
  });

  it('only accepts frumo.report/v1', () => {
    expect(check.pickTotal(reportWith({ schema: 'frumo.sentry-report/v1' }))).toBeNull();
    expect(check.pickTotal({ costs: { totalUsd: 5 } })).toBeNull();
    expect(check.pickTotal(null)).toBeNull();
  });

  it('picks the three most expensive drivers', () => {
    const top = check.topDrivers(demo, 3);
    expect(top).toHaveLength(3);
    const costs = demo.drivers.map((d) => d.costUsd).filter((c): c is number => typeof c === 'number');
    expect(top.map((d) => d.costUsd)).toEqual([...costs].sort((a, b) => b - a).slice(0, 3));
  });
});

describe('bill check: summary, outputs and exit codes', () => {
  it('writes the status, the number and its source, the budget, top drivers, no-regret savings and the disclaimer verbatim', () => {
    const { code, files } = runInProcess({ BILL_CHECK_BUDGET_USD: '1000', GITHUB_STEP_SUMMARY: 'summary.md', GITHUB_OUTPUT: 'out.txt' });
    expect(code).toBe(1);
    const summary = files['summary.md'] ?? '';
    expect(summary).toContain('## Frumo PostHog bill check');
    expect(summary).toContain('**Over budget**');
    expect(summary).toContain(`(${check.SOURCE_ESTIMATE})`);
    expect(summary).toContain('**Budget:** $1,000.00');
    expect(summary).toContain('**No-regret savings frumo found:**');
    for (const driver of check.topDrivers(demo, 3)) expect(summary).toContain(check.escapeMarkdown(driver.title));
    expect(summary).toContain(demo.disclaimer);
    expect(summary, 'no waitlist or ref link in the action').not.toMatch(/marianoventures|\?ref=/);
  });

  it('names PostHog\'s projection as the source when the report has one', () => {
    const path = join(dir, 'projected.json');
    writeFileSync(path, JSON.stringify(reportWith({ projected: 1234.5 })));
    const { files, code } = runInProcess({ BILL_CHECK_BUDGET_USD: '2000', GITHUB_STEP_SUMMARY: 's.md', GITHUB_OUTPUT: 'o.txt' }, path);
    expect(code).toBe(0);
    expect(files['s.md']).toContain('$1,234.50 (PostHog projected)');
    expect(files['o.txt']).toBe('total-usd=1234.50\nbudget-usd=2000\nstatus=ok\n');
  });

  it('writes outputs as name=value lines', () => {
    const { files } = runInProcess({ BILL_CHECK_BUDGET_USD: '1800', BILL_CHECK_WARN_AT_PERCENT: '80', GITHUB_OUTPUT: 'o.txt', GITHUB_STEP_SUMMARY: 's.md' });
    expect(files['o.txt']).toBe(`total-usd=${demo.costs.totalUsd.toFixed(2)}\nbudget-usd=1800\nstatus=warn\n`);
    expect(() => check.formatOutputs({ status: 'ok\nevil=1' })).toThrow(/newline/);
  });

  it('exits 1 only when over budget and fail-on-over-budget is true, with ::error:: for over and ::warning:: for warn', () => {
    const over = runNode({ BILL_CHECK_BUDGET_USD: '1000' });
    expect(over.code).toBe(1);
    expect(over.stdout).toMatch(/^::error title=Frumo bill check::PostHog bill is over budget/m);
    expect(over.output).toContain('status=over');

    const overNoFail = runNode({ BILL_CHECK_BUDGET_USD: '1000', BILL_CHECK_FAIL_ON_OVER_BUDGET: 'false' });
    expect(overNoFail.code).toBe(0);
    expect(overNoFail.output).toContain('status=over');

    const warn = runNode({ BILL_CHECK_BUDGET_USD: '1800', BILL_CHECK_WARN_AT_PERCENT: '80' });
    expect(warn.code).toBe(0);
    expect(warn.stdout).toMatch(/^::warning title=Frumo bill check::PostHog bill is at 87\.\d% of \$1,800\.00/m);

    const ok = runNode({ BILL_CHECK_BUDGET_USD: '2500' });
    expect(ok.code).toBe(0);
    expect(ok.stdout).not.toMatch(/::(warning|error)/);
    expect(ok.output).toContain('status=ok');

    const badBudget = runNode({ BILL_CHECK_BUDGET_USD: 'NaN' });
    expect(badBudget.code).toBe(2);
    expect(badBudget.stdout).toContain('::error title=Frumo bill check::budget-usd must be a positive number');
    expect(badBudget.output).toBe('');
  });

  it('reports unknown (exit 0, warning) for a missing, empty, invalid or non-frumo report', () => {
    const empty = join(dir, 'empty.json');
    writeFileSync(empty, '');
    const notJson = join(dir, 'not.json');
    writeFileSync(notJson, '{oops');
    const sentry = join(dir, 'sentry.json');
    writeFileSync(sentry, JSON.stringify({ schema: 'frumo.sentry-report/v1', costs: { totalUsd: 10 } }));
    for (const path of [join(dir, 'missing.json'), empty, notJson, sentry]) {
      const result = runNode({ BILL_CHECK_BUDGET_USD: '1000' }, path);
      expect(result.code, path).toBe(0);
      expect(result.output).toBe('total-usd=\nbudget-usd=1000\nstatus=unknown\n');
      expect(result.summary).toContain('**Unknown**');
      expect(result.stdout).toMatch(/^::warning title=Frumo bill check::Bill unknown/m);
    }
  });

  it('never prints the PostHog key or the environment', () => {
    const sentinel = 'phx_SENTINEL_do_not_print_8f3a1c';
    for (const budget of ['2500', '1800', '1000', 'NaN']) {
      const result = runNode({ BILL_CHECK_BUDGET_USD: budget, FRUMO_API_KEY: sentinel, HOGPOST_API_KEY: sentinel });
      for (const text of [result.stdout, result.stderr, result.summary, result.output]) {
        expect(text).not.toContain(sentinel);
        expect(text).not.toContain('FRUMO_API_KEY');
      }
    }
    expect(readFileSync(checkPath, 'utf8'), 'check.mjs must not read the key').not.toMatch(/FRUMO_API_KEY|HOGPOST_API_KEY/);
  });
});

describe('bill check: action.yml and run.sh', () => {
  const actionYml = readFileSync(join(actionDir, 'action.yml'), 'utf8');
  const runSh = readFileSync(join(actionDir, 'run.sh'), 'utf8');

  /** Every `run:` value in a YAML file: the inline value plus the indented lines of a block scalar. */
  function runBlocks(yaml: string): string[] {
    const lines = yaml.split('\n');
    const blocks: string[] = [];
    lines.forEach((line, i) => {
      const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
      if (!m) return;
      const indent = (m[1] ?? '').length;
      const body = [m[2] ?? ''];
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] ?? '';
        if (next.trim() !== '' && next.length - next.trimStart().length <= indent) break;
        body.push(next);
      }
      blocks.push(body.join('\n'));
    });
    return blocks;
  }

  it('is a composite action with the documented inputs and outputs', () => {
    expect(actionYml).toMatch(/^name: Frumo PostHog bill check$/m);
    expect(actionYml).toMatch(/using: composite/);
    for (const input of ['budget-usd', 'project-id', 'host', 'frumo-version', 'fail-on-over-budget', 'warn-at-percent']) {
      expect(actionYml).toMatch(new RegExp(`^  ${input}:$`, 'm'));
    }
    expect(actionYml).toMatch(/frumo-version:[\s\S]*?default: '0\.2\.0'/);
    for (const output of ['total-usd', 'budget-usd', 'status']) expect(actionYml).toMatch(new RegExp(`^  ${output}:$`, 'm'));
  });

  it('never interpolates ${{ }} into a run: block (inputs go through env)', () => {
    const blocks = runBlocks(actionYml);
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block).not.toContain('${{ inputs.');
      expect(block).not.toContain('${{');
    }
    expect(actionYml).toContain('BILL_CHECK_FRUMO_VERSION: ${{ inputs.frumo-version }}');
    expect(runSh, 'run.sh is plain shell; GitHub never templates it').not.toContain('${{ inputs.');
  });

  it('validates frumo-version as x.y.z and never passes the key as an argument', () => {
    expect(runSh).toContain('[[ "$version" =~ ^[0-9]{1,4}\\.[0-9]{1,4}\\.[0-9]{1,4}$ ]] || refuse');
    expect(runSh).toMatch(/npx "\$\{args\[@\]\}"/);
    const argsLines = runSh.split('\n').filter((l) => /\bargs(\+)?=/.test(l));
    for (const line of argsLines) expect(line).not.toMatch(/API_KEY/);
    expect(runSh).not.toMatch(/echo[^\n]*\$\{?FRUMO_API_KEY/);
  });

  const bash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
  it.skipIf(!bash)('refuses a malicious frumo-version, project-id or host before running anything', () => {
    const marker = join(dir, 'pwned');
    const cases: Array<Record<string, string>> = [
      { BILL_CHECK_FRUMO_VERSION: `0.2.0; touch ${marker}` },
      { BILL_CHECK_FRUMO_VERSION: `0.2.0$(touch ${marker})` },
      { BILL_CHECK_FRUMO_VERSION: 'latest' },
      { BILL_CHECK_FRUMO_VERSION: '^0.2.0' },
      { BILL_CHECK_PROJECT_ID: `1 --from /etc/passwd` },
      { BILL_CHECK_HOST: `https://eu.posthog.com; touch ${marker}` },
    ];
    for (const override of cases) {
      const result = spawnSync('bash', [join(actionDir, 'run.sh')], {
        env: {
          PATH: process.env.PATH ?? '',
          BILL_CHECK_FRUMO_VERSION: '0.2.0',
          BILL_CHECK_PROJECT_ID: '12345',
          BILL_CHECK_BUDGET_USD: '1000',
          FRUMO_API_KEY: 'phx_SENTINEL_do_not_print_8f3a1c',
          ...override,
        },
        encoding: 'utf8',
      });
      expect(result.status, JSON.stringify(override)).toBe(2);
      expect(result.stdout).toMatch(/^::error title=Frumo bill check::/m);
      expect(result.stdout + result.stderr).not.toContain('phx_SENTINEL');
      expect(existsSync(marker)).toBe(false);
    }
  });

  it.skipIf(!bash)('refuses to run without FRUMO_API_KEY', () => {
    const result = spawnSync('bash', [join(actionDir, 'run.sh')], {
      env: { PATH: process.env.PATH ?? '', BILL_CHECK_FRUMO_VERSION: '0.2.0', BILL_CHECK_PROJECT_ID: '12345' },
      encoding: 'utf8',
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toContain('FRUMO_API_KEY is not set');
  });

  it('keeps the example workflow out of .github/workflows, read-only, with the key from a secret', () => {
    const example = readFileSync(join(root, 'docs', 'examples', 'frumo-bill-check.yml'), 'utf8');
    expect(existsSync(join(root, '.github', 'workflows', 'frumo-bill-check.yml'))).toBe(false);
    expect(example).toMatch(/permissions:\s*\n\s*contents: read/);
    expect(example).toContain('FRUMO_API_KEY: ${{ secrets.FRUMO_API_KEY }}');
    expect(example).toMatch(/uses: MarianoCarrica\/frumo\/bill-check@/);
    expect(runBlocks(example).join('\n')).not.toContain('${{ inputs.');
    const docs = readFileSync(join(root, 'docs', 'github-action.md'), 'utf8');
    for (const text of [example, docs, actionYml, runSh]) expect(text).not.toMatch(/marianoventures\.com|\?ref=/);
  });
});
