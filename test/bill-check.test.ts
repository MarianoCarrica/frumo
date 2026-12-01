/**
 * The "Frumo PostHog bill check" GitHub Action (bill-check/): the budget logic in check.mjs,
 * its summary, outputs and exit codes, that it never prints the key, and that action.yml/run.sh
 * never put an input into shell code.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AuditResult } from '../src/analysis/model.js';
import { deriveProjectUsage } from '../src/analysis/context.js';
import { visibleBillLines } from '../src/report/format.js';
import { renderJson } from '../src/report/json.js';
import { EXCEPTION_EVENT, SURVEY_RESPONSE_EVENT } from '../src/posthog-facts.js';
import { USAGE_KEYS } from '../src/snapshot.js';
import { analyze, demo as demoSnapshot, events as eventsData, snapshot } from './helpers.js';

interface Total {
  usd: number;
  source: string;
  scope: 'org' | 'project';
  period: string;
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
  SOURCE_ESTIMATE_PROJECT: string;
  SUPPORTED_FRUMO_VERSION: string;
  DEFAULT_WARN_PERCENT: number;
  PERIOD_PROJECTED: string;
  PERIOD_RUN_RATE: string;
  CORE_METERS: Set<string>;
  PROJECT_SCOPE_CORE_METERS: Set<string>;
  cents(value: number): number;
  FRUMO_USAGE_ERROR_EXIT: number;
  missingLines(report: unknown, total: Total | null): Array<{ label: string; missing: string }>;
  statusFor(total: Total | null, budget: number, warnPercent: number, partial: boolean): Status;
  parseBudget(raw: unknown): number;
  parseWarnPercent(raw: unknown): number;
  parseBool(raw: unknown): boolean;
  pickTotal(report: unknown): Total | null;
  classify(total: number | undefined, budget: number, warnPercent: number): Status;
  topDrivers(report: unknown, n?: number): Array<{ title: string; costUsd: number }>;
  escapeMarkdown(text: string): string;
  formatOutputs(outputs: Record<string, string>): string;
  escapeCommand(text: string): string;
  run(io: Io): number;
}

const root = fileURLToPath(new URL('..', import.meta.url));
const actionDir = join(root, 'bill-check');
const checkPath = join(actionDir, 'check.mjs');
const check = (await import(pathToFileURL(checkPath).href)) as CheckModule;
const dir = mkdtempSync(join(tmpdir(), 'frumo-bill-check-'));
const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;

const demo = JSON.parse(renderJson(analyze(await demoSnapshot()))) as AuditResult;
const demoPath = join(dir, 'demo-report.json');
writeFileSync(demoPath, JSON.stringify(demo));

type LooseReport = Omit<AuditResult, 'schema' | 'input' | 'disclaimer'> & {
  schema: string;
  input: Omit<AuditResult['input'], 'projectId'> & { projectId: string };
  disclaimer: string;
};

function reportWith(patch: {
  projected?: number | null;
  total?: number;
  schema?: string;
  scope?: 'organization' | 'project';
  projectId?: string;
  disclaimer?: string;
  missing?: Array<'usage-unknown' | 'price-unverified'>;
}): LooseReport {
  const copy = JSON.parse(JSON.stringify(demo)) as LooseReport;
  if (patch.projected !== undefined) copy.billingApi = { projectedTotalUsd: patch.projected, currentTotalUsd: null };
  if (patch.total !== undefined) copy.costs.totalUsd = patch.total;
  if (patch.schema !== undefined) copy.schema = patch.schema;
  if (patch.scope !== undefined) copy.input.scope = patch.scope;
  if (patch.projectId !== undefined) copy.input.projectId = patch.projectId;
  if (patch.disclaimer !== undefined) copy.disclaimer = patch.disclaimer;
  // Marks the first cost lines as missing, the way frumo does: usd null, counted as $0 in totalUsd.
  (patch.missing ?? []).forEach((kind, i) => {
    const line = copy.costs.lines[i];
    if (!line) throw new Error('not enough cost lines');
    line.missing = kind;
    line.usd = null;
    if (kind === 'usage-unknown') line.units = null;
  });
  if (patch.missing && patch.total === undefined) copy.costs.totalUsd = copy.costs.lines.reduce((sum, l) => sum + (l.usd ?? 0), 0);
  return copy;
}

function writeReport(name: string, report: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(report));
  return path;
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
    expect(check.parseBudget('1,500')).toBe(1500);
    expect(check.parseBudget('1,500.00')).toBe(1500);
    expect(check.parseBudget('12,345,678.9')).toBe(12345678.9);
    for (const bad of ['1500,00', '1,50', '1500,', ',1500', '1,5000', '15,00.00', '1.500,00']) {
      expect(() => check.parseBudget(bad), bad).toThrow(/commas are only allowed as thousands separators/);
    }
    expect(check.parseWarnPercent('')).toBe(80);
    expect(check.parseWarnPercent('90')).toBe(90);
    expect(check.parseWarnPercent('1')).toBe(1);
    expect(check.parseWarnPercent('100')).toBe(100);
    for (const bad of ['0', '0.5', '0.01', '101', '100.5', 'NaN', '-1', 'eighty']) expect(() => check.parseWarnPercent(bad), bad).toThrow(/warn-at-percent/);
    expect(check.parseBool('')).toBe(true);
    expect(check.parseBool('FALSE')).toBe(false);
    expect(() => check.parseBool('yes')).toThrow(/true or false/);
  });

  it('prefers PostHog\'s projection over the list-price estimate, and falls back when it is not a finite number', () => {
    expect(check.pickTotal(reportWith({ projected: 2100, total: 1500 }))).toEqual({
      usd: 2100,
      source: check.SOURCE_PROJECTED,
      scope: 'org',
      period: check.PERIOD_PROJECTED,
    });
    expect(check.pickTotal(reportWith({ projected: null, total: 1500 }))).toEqual({
      usd: 1500,
      source: check.SOURCE_ESTIMATE,
      scope: 'org',
      period: check.PERIOD_RUN_RATE,
    });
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
  it('writes the status, the number and its source, the budget, top drivers, no-regret savings and the escaped disclaimer', () => {
    const { code, files } = runInProcess({ BILL_CHECK_BUDGET_USD: '1000', GITHUB_STEP_SUMMARY: 'summary.md', GITHUB_OUTPUT: 'out.txt' });
    expect(code).toBe(1);
    const summary = files['summary.md'] ?? '';
    expect(summary).toContain('## Frumo PostHog bill check');
    expect(summary).toContain('**Over budget**');
    expect(summary).toContain(`(${check.SOURCE_ESTIMATE})`);
    expect(summary).toContain('**Budget:** $1,000.00');
    expect(summary).toContain('**No-regret savings frumo found:**');
    for (const driver of check.topDrivers(demo, 3)) expect(summary).toContain(check.escapeMarkdown(driver.title));
    expect(summary).toContain(check.escapeMarkdown(demo.disclaimer));
    expect(summary).not.toContain('Project only');
    expect(summary, 'no waitlist or ref link in the action').not.toMatch(/marianoventures|\?ref=/);
  });

  it('names PostHog\'s projection as the source when the report has one', () => {
    const path = join(dir, 'projected.json');
    writeFileSync(path, JSON.stringify(reportWith({ projected: 1234.5 })));
    const { files, code } = runInProcess({ BILL_CHECK_BUDGET_USD: '2000', GITHUB_STEP_SUMMARY: 's.md', GITHUB_OUTPUT: 'o.txt' }, path);
    expect(code).toBe(0);
    expect(files['s.md']).toContain('$1,234.50 (PostHog projected)');
    expect(files['o.txt']).toBe('total-usd=1234.50\nbudget-usd=2000.00\nstatus=ok\nscope=org\npartial=false\n');
    expect(files['s.md']).toContain(check.PERIOD_PROJECTED);
  });

  it('writes outputs as name=value lines, with budget-usd and total-usd both at 2 decimals', () => {
    const { files } = runInProcess({ BILL_CHECK_BUDGET_USD: '1800', BILL_CHECK_WARN_AT_PERCENT: '80', GITHUB_OUTPUT: 'o.txt', GITHUB_STEP_SUMMARY: 's.md' });
    expect(files['o.txt']).toBe(`total-usd=${demo.costs.totalUsd.toFixed(2)}\nbudget-usd=1800.00\nstatus=warn\nscope=org\npartial=false\n`);
    const odd = runInProcess({ BILL_CHECK_BUDGET_USD: ' $2,500.5 ', GITHUB_OUTPUT: 'o.txt', GITHUB_STEP_SUMMARY: 's.md' });
    expect(odd.files['o.txt']).toContain('budget-usd=2500.50\n');
    expect(files['s.md']).toContain(check.PERIOD_RUN_RATE);
    expect(files['s.md']).not.toMatch(/this month|month's bill/i);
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
    expect(warn.stdout).toMatch(/^::warning title=Frumo bill check::PostHog bill is at 87\.\d%25 of \$1,800\.00/m);

    const ok = runNode({ BILL_CHECK_BUDGET_USD: '2500' });
    expect(ok.code).toBe(0);
    expect(ok.stdout).not.toMatch(/::(warning|error)/);
    expect(ok.output).toContain('status=ok');

    const badBudget = runNode({ BILL_CHECK_BUDGET_USD: 'NaN' });
    expect(badBudget.code).toBe(2);
    expect(badBudget.stdout).toContain('::error title=Frumo bill check::budget-usd must be a positive number');
    expect(badBudget.output).toBe('');
  });

  it('reports unknown and fails (exit 1, ::error::) for a missing, empty, invalid or non-frumo report; fail-on-unknown false only warns', () => {
    const empty = join(dir, 'empty.json');
    writeFileSync(empty, '');
    const notJson = join(dir, 'not.json');
    writeFileSync(notJson, '{oops');
    const sentry = join(dir, 'sentry.json');
    writeFileSync(sentry, JSON.stringify({ schema: 'frumo.sentry-report/v1', costs: { totalUsd: 10 } }));
    for (const path of [join(dir, 'missing.json'), empty, notJson, sentry]) {
      const result = runNode({ BILL_CHECK_BUDGET_USD: '1000' }, path);
      expect(result.code, path).toBe(1);
      expect(result.output).toBe('total-usd=\nbudget-usd=1000.00\nstatus=unknown\nscope=\npartial=false\n');
      expect(result.summary).toContain('**Unknown**');
      expect(result.stdout).toMatch(/^::error title=Frumo bill check::Bill unknown/m);

      const lenient = runNode({ BILL_CHECK_BUDGET_USD: '1000', BILL_CHECK_FAIL_ON_UNKNOWN: 'false' }, path);
      expect(lenient.code, path).toBe(0);
      expect(lenient.output).toContain('status=unknown');
      expect(lenient.stdout).toMatch(/^::warning title=Frumo bill check::Bill unknown/m);
    }
    const badFlag = runNode({ BILL_CHECK_BUDGET_USD: '1000', BILL_CHECK_FAIL_ON_UNKNOWN: 'maybe' });
    expect(badFlag.code).toBe(2);
    expect(badFlag.stdout).toContain('fail-on-unknown must be true or false');
  });

  it('never says ok or warn when cost lines are missing (no projection): status unknown, partial=true, products listed, ::warning::', () => {
    const path = writeReport('partial.json', reportWith({ projected: null, missing: ['usage-unknown', 'price-unverified'] }));
    const partial = JSON.parse(readFileSync(path, 'utf8')) as AuditResult;
    const known = partial.costs.lines.reduce((sum, l) => sum + (l.usd ?? 0), 0);
    const [first, second] = partial.costs.lines;
    // Under budget on the known part: unknown, fails by default.
    for (const budget of ['5000', String(Math.ceil(known * 1.1))]) {
      const result = runNode({ BILL_CHECK_BUDGET_USD: budget, BILL_CHECK_WARN_AT_PERCENT: '80' }, path);
      expect(result.code, budget).toBe(1);
      expect(result.output).toContain('status=unknown\n');
      expect(result.output).toContain('partial=true\n');
      expect(result.summary).toContain('**Unknown**');
      expect(result.summary).not.toContain('**OK**');
      expect(result.summary).toContain('**Partial estimate:**');
      expect(result.summary).toContain(`${first?.label} (usage unknown)`);
      expect(result.summary).toContain(`${second?.label} (price unverified)`);
      expect(result.stdout).toMatch(/^::warning title=Frumo bill check::The estimate leaves out 2 products frumo could not price/m);
      expect(result.stdout).toMatch(/^::error title=Frumo bill check::Bill unknown: some products have no cost/m);
    }
    const lenient = runNode({ BILL_CHECK_BUDGET_USD: '5000', BILL_CHECK_FAIL_ON_UNKNOWN: 'false' }, path);
    expect(lenient.code).toBe(0);
    expect(lenient.output).toContain('status=unknown');
    expect(lenient.stdout).not.toMatch(/::error/);
    // Over budget on the known part alone: stays over.
    const over = runNode({ BILL_CHECK_BUDGET_USD: '100' }, path);
    expect(over.code).toBe(1);
    expect(over.output).toContain('status=over\n');
    expect(over.output).toContain('partial=true\n');
    expect(over.stdout).toMatch(/^::warning title=Frumo bill check::The estimate leaves out/m);
    // PostHog's projection does not depend on frumo's cost lines.
    const projected = writeReport('partial-projected.json', reportWith({ projected: 900, missing: ['usage-unknown'] }));
    const ok = runNode({ BILL_CHECK_BUDGET_USD: '5000' }, projected);
    expect(ok.output).toContain('status=ok\n');
    expect(ok.output).toContain('partial=false\n');
    expect(check.statusFor(null, 1000, 80, true)).toBe('unknown');
    expect(check.missingLines(demo, check.pickTotal(demo))).toEqual([]);
  });

  it('--validate checks the settings only: exit 0 when valid, ::error:: and exit 2 when not, and writes nothing', () => {
    for (const [env, code, message] of [
      [{ BILL_CHECK_BUDGET_USD: '1500' }, 0, null],
      [{ BILL_CHECK_BUDGET_USD: 'abc' }, 2, /budget-usd must be a positive number/],
      [{ BILL_CHECK_BUDGET_USD: '1500', BILL_CHECK_WARN_AT_PERCENT: '101' }, 2, /warn-at-percent must be a number from 1 to 100/],
      [{ BILL_CHECK_BUDGET_USD: '1500', BILL_CHECK_FAIL_ON_OVER_BUDGET: 'yes' }, 2, /fail-on-over-budget must be true or false/],
      [{ BILL_CHECK_BUDGET_USD: '1500', BILL_CHECK_FAIL_ON_UNKNOWN: '1' }, 2, /fail-on-unknown must be true or false/],
    ] as Array<[Record<string, string>, number, RegExp | null]>) {
      const result = runInProcess({ ...env, GITHUB_OUTPUT: 'o.txt', GITHUB_STEP_SUMMARY: 's.md' }, '--validate');
      expect(result.code, JSON.stringify(env)).toBe(code);
      expect(result.files).toEqual({});
      if (message) expect(result.out).toMatch(message);
      else expect(result.out).toBe('');
    }
  });

  it('never lets report text become a link in the summary (URL-like driver titles are broken up)', () => {
    const hostile = reportWith({ projected: null });
    const titles = ['www.evil-billing-portal.com', 'https://evil.example/pay', 'HTTP://EVIL.example', 'billing@evil.example'];
    titles.forEach((title, i) => {
      const driver = hostile.drivers[i];
      if (!driver) throw new Error('not enough drivers');
      driver.title = title;
      driver.costUsd = 1_000_000 - i;
    });
    const path = writeReport('autolink.json', hostile);
    const result = runNode({ BILL_CHECK_BUDGET_USD: '1500' }, path);
    // GitHub autolinks www., scheme:// and name@host text; none of them may appear unbroken.
    expect(result.summary).not.toMatch(/www\.[A-Za-z0-9]|:\/\/[A-Za-z0-9]|@[A-Za-z0-9]/i);
    expect(result.summary).toContain('www.\u200Devil-billing-portal.com');
    expect(result.summary).toContain('https://\u200Devil.example/pay');
    expect(check.escapeMarkdown('see WWW.x.io')).toBe('see WWW.\u200Dx.io');
  });

  it('never prints the PostHog key or the environment', () => {
    const sentinel = 'phx_SENTINEL_do_not_print_8f3a1c';
    for (const budget of ['2500', '1800', '1000', 'NaN']) {
      for (const keys of [{ FRUMO_API_KEY: sentinel, HOGPOST_API_KEY: sentinel }, { HOGPOST_API_KEY: sentinel }] as Array<Record<string, string>>) {
        const result = runNode({ BILL_CHECK_BUDGET_USD: budget, ...keys });
        for (const text of [result.stdout, result.stderr, result.summary, result.output]) {
          expect(text).not.toContain(sentinel);
          expect(text).not.toContain('FRUMO_API_KEY');
          expect(text).not.toContain('HOGPOST_API_KEY');
        }
      }
    }
    expect(readFileSync(checkPath, 'utf8'), 'check.mjs must not read the key').not.toMatch(/FRUMO_API_KEY|HOGPOST_API_KEY/);
  });
});

describe('bill check: action.yml and run.sh', () => {
  const actionYml = readFileSync(join(actionDir, 'action.yml'), 'utf8');
  const runShText = readFileSync(join(actionDir, 'run.sh'), 'utf8');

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
    for (const input of ['budget-usd', 'project-id', 'host', 'frumo-version', 'fail-on-over-budget', 'warn-at-percent', 'fail-on-unknown']) {
      expect(actionYml).toMatch(new RegExp(`^  ${input}:$`, 'm'));
    }
    expect(actionYml).toMatch(new RegExp(`frumo-version:[\\s\\S]*?default: '${check.SUPPORTED_FRUMO_VERSION.replace(/\./g, '\\.')}'\n`));
    expect(actionYml).toMatch(/fail-on-unknown:[\s\S]*?default: 'true'/);
    expect(actionYml).toContain('BILL_CHECK_FAIL_ON_UNKNOWN: ${{ inputs.fail-on-unknown }}');
    for (const output of ['total-usd', 'budget-usd', 'status', 'scope', 'partial']) expect(actionYml).toMatch(new RegExp(`^  ${output}:$`, 'm'));
  });

  it('pins frumo-version to SUPPORTED_FRUMO_VERSION, the published release (not package.json, which can be ahead of npm)', () => {
    const block = /^ {2}frumo-version:\n((?: {4}.*\n)+)/m.exec(actionYml)?.[1] ?? '';
    expect(block).toContain(`default: '${check.SUPPORTED_FRUMO_VERSION}'`);
    expect(check.SUPPORTED_FRUMO_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(readFileSync(checkPath, 'utf8')).toMatch(/not to package\.json/);
    expect(runShText, 'run.sh has no copy of the version').not.toContain(check.SUPPORTED_FRUMO_VERSION);
  });

  it('keeps the warn-at-percent default in check.mjs only (action.yml has no default and names it in the description)', () => {
    const block = /^ {2}warn-at-percent:\n((?: {4}.*\n)+)/m.exec(actionYml)?.[1] ?? '';
    expect(block).not.toMatch(/default:/);
    expect(block).toContain(`the default, ${check.DEFAULT_WARN_PERCENT}`);
    expect(check.parseWarnPercent('')).toBe(check.DEFAULT_WARN_PERCENT);
    expect(runShText).not.toMatch(/\b80\b/);
  });

  it('validates settings with check.mjs --validate before npx (no bash copy of the parsers) and prints only fixed refuse messages', () => {
    const validate = runShText.indexOf('node "$here/check.mjs" --validate');
    expect(validate).toBeGreaterThan(0);
    expect(validate).toBeLessThan(runShText.indexOf('npx "${args[@]}"'));
    expect(runShText).not.toMatch(/budget_digits|awk|BILL_CHECK_(BUDGET_USD|WARN_AT_PERCENT|FAIL_ON)/);
    // refuse() prints its message unescaped, so every message must be a fixed string without %, CR, LF or a $variable.
    const calls = [...runShText.matchAll(/refuse "((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] ?? '');
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const message of calls) {
      expect(message).not.toMatch(/%|\r|\n/);
      expect(message, message).not.toMatch(/(^|[^\\])\$[A-Za-z_{(]/);
    }
    const invocations = runShText.split('\n').filter((l) => !l.trimStart().startsWith('#') && /(^|\|\||\))\s*refuse\s/.test(l));
    expect(invocations.length, 'every refuse call has a literal message').toBe(calls.length);
  });

  it('never interpolates ${{ }} into a run: block (inputs go through env)', () => {
    const blocks = runBlocks(actionYml);
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block).not.toContain('${{ inputs.');
      expect(block).not.toContain('${{');
    }
    expect(actionYml).toContain('BILL_CHECK_FRUMO_VERSION: ${{ inputs.frumo-version }}');
    expect(runShText, 'run.sh is plain shell; GitHub never templates it').not.toContain('${{ inputs.');
  });

  it('validates frumo-version as x.y.z and never passes the key as an argument', () => {
    expect(runShText).toContain('[[ "$version" =~ ^[0-9]{1,4}\\.[0-9]{1,4}\\.[0-9]{1,4}$ ]] || refuse');
    expect(runShText).toMatch(/npx "\$\{args\[@\]\}"/);
    const argsLines = runShText.split('\n').filter((l) => /\bargs(\+)?=/.test(l));
    for (const line of argsLines) expect(line).not.toMatch(/API_KEY/);
    expect(runShText).not.toMatch(/echo[^\n]*\$\{?FRUMO_API_KEY/);
  });

  it.skipIf(!hasBash)('refuses a malicious frumo-version, project-id or host before running anything', () => {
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
          BILL_CHECK_FRUMO_VERSION: check.SUPPORTED_FRUMO_VERSION,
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

  it.skipIf(!hasBash)('refuses to run without FRUMO_API_KEY', () => {
    const result = spawnSync('bash', [join(actionDir, 'run.sh')], {
      env: { PATH: process.env.PATH ?? '', BILL_CHECK_FRUMO_VERSION: check.SUPPORTED_FRUMO_VERSION, BILL_CHECK_PROJECT_ID: '12345', BILL_CHECK_BUDGET_USD: '1000' },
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
    for (const text of [example, docs, actionYml, runShText]) expect(text).not.toMatch(/marianoventures\.com|\?ref=/);
  });

  it('keeps one copy of the example workflow (docs link to it), marks the action unreleased, and leaves the README alone', () => {
    const docs = readFileSync(join(root, 'docs', 'github-action.md'), 'utf8');
    expect(docs).toContain('](examples/frumo-bill-check.yml)');
    expect(docs, 'no inline copy of the example workflow').not.toMatch(/```ya?ml/);
    expect(docs).not.toContain('uses: MarianoCarrica/frumo/bill-check@');
    expect(docs).toContain(
      'Unreleased. Not for use until Mariano gives the go-ahead to release it (AGENTS.md: releasing or publishing needs his explicit go-ahead).',
    );
    for (const name of ['fail-on-unknown', 'scope', 'partial', 'HOGPOST_API_KEY', 'billing:read', '127.0.0.1', '30-day run rate', 'billing period']) {
      expect(docs).toContain(name);
    }
    expect(docs, 'npx downloads from the npm registry; the docs must say so').toMatch(/npx[^.]*downloads[^.]*npm registry/);
    expect(docs).toMatch(/usage data and key only to PostHog/);
    expect(docs).not.toMatch(/sends nothing anywhere except|same rule|this month's bill/i);
    expect(docs).toContain(`\`${check.DEFAULT_WARN_PERCENT}\``);
    expect(docs, 'the frumo-cli version lives in action.yml only').not.toMatch(/frumo-cli@\d/);
    const readme = readFileSync(join(root, 'README.md'), 'utf8');
    expect(readme).not.toMatch(/bill-check|github-action\.md|bill check/i);
  });
});

describe('bill check: project-only totals, escaping and direct invocation', () => {
  it('says plainly when the total covers one project only (no billing:read), warns, and sets scope=project', () => {
    const path = writeReport('project-scope.json', reportWith({ scope: 'project', projected: null, total: 600 }));
    const result = runNode({ BILL_CHECK_BUDGET_USD: '1500' }, path);
    expect(result.code).toBe(0);
    expect(result.output).toBe('total-usd=600.00\nbudget-usd=1500.00\nstatus=ok\nscope=project\npartial=false\n');
    expect(result.summary).toContain(`$600.00 (${check.SOURCE_ESTIMATE_PROJECT})`);
    expect(result.summary).toMatch(/\*\*Project only:\*\* This figure covers project 21345 only.*organisation's PostHog bill may be higher/);
    expect(result.stdout).toMatch(/^::warning title=Frumo bill check::This figure covers project 21345 only.*organisation's PostHog bill may be higher\.$/m);
  });

  it('keeps scope=org when PostHog\'s projection is used, even if usage was project-only', () => {
    const path = writeReport('project-projected.json', reportWith({ scope: 'project', projected: 900 }));
    const result = runNode({ BILL_CHECK_BUDGET_USD: '1500' }, path);
    expect(result.output).toContain('scope=org');
    expect(result.summary).not.toContain('Project only');
    expect(result.stdout).not.toMatch(/::warning/);
  });

  it('escapes every workflow-command message and the disclaimer', () => {
    const path = writeReport(
      'hostile.json',
      reportWith({ scope: 'project', projected: null, total: 2000, projectId: '1%0A::error::x', disclaimer: '<img src=x> | # *hi*' }),
    );
    const result = runNode({ BILL_CHECK_BUDGET_USD: '1500' }, path);
    expect(result.code).toBe(1);
    const commands = result.stdout.split('\n').filter((l) => l.startsWith('::'));
    expect(commands.length).toBeGreaterThanOrEqual(2);
    for (const line of commands) expect(line).not.toMatch(/%(?!25)/);
    expect(result.stdout).toContain('project 1%250A::error::x only');
    expect(result.summary).toContain('\\<img src=x\\> \\| \\# \\*hi\\*');
    expect(result.summary).not.toMatch(/(^|[^\\])<img/m);
    expect(check.escapeCommand('50% done\r\nnext')).toBe('50%25 done%0D%0Anext');
  });

  it('runs when started through a symlinked path (no silent exit 0)', () => {
    const linkDir = join(dir, `linked-${Math.random().toString(36).slice(2)}`);
    symlinkSync(actionDir, linkDir, 'dir');
    expect(realpathSync(join(linkDir, 'check.mjs'))).toBe(realpathSync(checkPath));
    const summary = join(dir, 'link-summary.md');
    const output = join(dir, 'link-output.txt');
    const result = spawnSync(process.execPath, [join(linkDir, 'check.mjs'), demoPath], {
      env: { PATH: process.env.PATH ?? '', GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, BILL_CHECK_BUDGET_USD: '1000' },
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(readFileSync(output, 'utf8')).toContain('status=over');
    expect(readFileSync(summary, 'utf8')).toContain('**Over budget**');
  });
});

describe('bill check: partial detection matches what frumo itself shows', () => {
  /** A live run with a key without billing:read: HogQL sections only, no organisation usage, no billing. */
  function liveProjectReport(withEvents = true) {
    const snap = snapshot({
      source: { kind: 'live', host: 'https://us.posthog.com', toolVersion: 'test', fictional: false, label: null },
      project: { id: '12345', name: 'Live-like project' },
      events: withEvents
        ? eventsData({
            byEvent: [
              { event: '$pageview', count: 1_200_000, identified: null },
              { event: '$autocapture', count: 900_000, identified: null },
              { event: 'signed_up', count: 40_000, identified: null },
            ],
            totals: { billableIdentified: 300_000 },
          })
        : null,
      replay: { recordings: 12_000, durations: null, activeUnder5s: null, byFirstUrl: null },
      billing: null,
      orgUsage: null,
    });
    return JSON.parse(renderJson(analyze(snap))) as AuditResult;
  }

  it('a live-like project-scope report built by frumo\'s own analysis is not partial: ok and warn are reachable', () => {
    const report = liveProjectReport();
    expect(report.input.scope).toBe('project');
    expect(report.billingApi).toBeNull();
    const byKey = new Map(report.costs.lines.map((l) => [l.usageKey, l]));
    // The shape that broke 182ade1: meters project scope never queries are usage-unknown.
    for (const key of ['mobileRecordings', 'flagRequests', 'surveyResponses', 'exceptions'] as const) {
      expect(byKey.get(key)?.missing, key).toBe('usage-unknown');
    }
    const totalUsd = report.costs.totalUsd;
    expect(totalUsd).toBeGreaterThan(0);
    const path = writeReport('live-project.json', report);
    expect(check.missingLines(report, check.pickTotal(report))).toEqual([]);

    const ok = runNode({ BILL_CHECK_BUDGET_USD: String(Math.ceil(totalUsd * 2)) }, path);
    expect(ok.code).toBe(0);
    expect(ok.output).toContain('status=ok\n');
    expect(ok.output).toContain('scope=project\n');
    expect(ok.output).toContain('partial=false\n');
    expect(ok.summary).not.toContain('Partial estimate');

    const warn = runNode({ BILL_CHECK_BUDGET_USD: (totalUsd / 0.9).toFixed(2) }, path);
    expect(warn.code).toBe(0);
    expect(warn.output).toContain('status=warn\n');
    expect(warn.output).toContain('partial=false\n');
  });

  it('a live-like project-scope report with unknown event usage is partial (a core meter frumo does query)', () => {
    const report = liveProjectReport(false);
    const path = writeReport('live-project-no-events.json', report);
    const result = runNode({ BILL_CHECK_BUDGET_USD: '100000' }, path);
    expect(result.output).toContain('status=unknown\n');
    expect(result.output).toContain('partial=true\n');
    expect(check.missingLines(report, check.pickTotal(report)).map((m) => m.label).length).toBeGreaterThanOrEqual(1);
  });

  it('in organisation scope, counts exactly the lines frumo\'s visibleBillLines shows as missing', () => {
    const base = JSON.parse(JSON.stringify(demo)) as AuditResult;
    const template = base.costs.lines[0];
    if (!template) throw new Error('no cost line');
    const lines: AuditResult['costs']['lines'] = [];
    for (const usageKey of USAGE_KEYS) {
      for (const missing of ['usage-unknown', 'price-unverified', undefined] as const) {
        for (const units of [null, 0, 5]) {
          if (missing === 'usage-unknown' && units !== null) continue;
          if (missing !== 'usage-unknown' && units === null) continue;
          const line = { ...template, usageKey, label: `${usageKey}/${missing ?? 'priced'}/${units}`, units, usd: missing ? null : 1 };
          if (missing) line.missing = missing;
          else delete line.missing;
          lines.push(line);
        }
      }
    }
    base.costs.lines = lines;
    base.input.scope = 'organization';
    base.billingApi = null;
    const expected = visibleBillLines(lines).filter((l) => l.missing).map((l) => l.label);
    expect(expected.length).toBeGreaterThan(0);
    expect(check.missingLines(base, check.pickTotal(base)).map((m) => m.label)).toEqual(expected);
  });

  it('PROJECT_SCOPE_CORE_METERS are exactly the core meters deriveProjectUsage can fill', () => {
    const full = snapshot({
      events: eventsData({
        byEvent: [
          { event: '$pageview', count: 10, identified: null },
          { event: SURVEY_RESPONSE_EVENT, count: 2, identified: null },
          { event: EXCEPTION_EVENT, count: 3, identified: null },
        ],
        totals: { billableIdentified: 4 },
      }),
      replay: { recordings: 5, durations: null, activeUnder5s: null, byFirstUrl: null },
    });
    const filled = Object.entries(deriveProjectUsage(full)).filter(([, v]) => v !== null).map(([k]) => k).sort();
    expect([...check.PROJECT_SCOPE_CORE_METERS].sort()).toEqual(filled.filter((k) => check.CORE_METERS.has(k)));
  });
});

describe('bill check: rounding and autolinks', () => {
  it('classifies the total as shown in whole cents', () => {
    const at = (projected: number) => {
      const path = writeReport(`round-${projected}.json`, reportWith({ projected }));
      return runNode({ BILL_CHECK_BUDGET_USD: '1000' }, path).output;
    };
    expect(at(1000.004)).toContain('status=warn\n');
    expect(at(1000.01)).toContain('status=over\n');
    // One rounding for the status, the summary and the outputs, also at a half cent.
    for (const projected of [1000.004, 1000.005, 999.995, 1000.006]) {
      const path = writeReport(`half-${projected}.json`, reportWith({ projected }));
      const result = runNode({ BILL_CHECK_BUDGET_USD: '1000' }, path);
      const shown = /total-usd=([\d.]+)/.exec(result.output)?.[1] ?? '';
      expect(result.summary).toContain(`$${Number(shown).toLocaleString('en-US', { minimumFractionDigits: 2 })} (PostHog projected)`);
      expect(result.output, String(projected)).toContain(Number(shown) > 1000 ? 'status=over' : 'status=warn');
    }
    // The budget takes at most 2 decimals, so the budget compared is the budget shown.
    expect(() => check.parseBudget('999.999')).toThrow(/at most 2 decimals/);
    expect(() => check.parseBudget('1,000.001')).toThrow(/budget-usd/);
    expect(check.parseBudget('999.99')).toBe(999.99);
  });

  it('breaks www. wherever it starts, including after _ and other punctuation', () => {
    for (const text of ['_www.evil.com', '(www.evil.com', '*www.evil.com', '~www.evil.com', 'xwww.evil.com', 'WwW.evil.com', 'a www.evil.com']) {
      const escaped = check.escapeMarkdown(text);
      expect(escaped, text).not.toMatch(/www\.(?!\u200D)/i);
      expect(escaped.replace(/\u200D/g, '').replace(/\\/g, ''), text).toBe(text);
    }
    expect(check.escapeMarkdown('_www.evil.com')).toBe('\\_www.\u200Devil.com');
  });

  it('keeps a report paragraph from becoming a list or a heading', () => {
    expect(check.escapeMarkdown('- item')).toBe('\\- item');
    expect(check.escapeMarkdown('+ item')).toBe('\\+ item');
    expect(check.escapeMarkdown('1. item')).toBe('1\\. item');
    expect(check.escapeMarkdown('2) item')).toBe('2\\) item');
    expect(check.escapeMarkdown('===')).toBe('\\===');
    expect(check.escapeMarkdown('Estimates only. 1. not a list')).toBe('Estimates only. 1. not a list');
  });
});

describe.skipIf(!hasBash)('bill check: run.sh end to end with a stub npx', () => {
  const sentinel = 'phx_SENTINEL_do_not_print_8f3a1c';

  /** A PATH whose first entry holds a fake `npx` that records that it ran and prints a canned report. */
  function stubNpx(report: string | null, exitCode = 0) {
    const bin = mkdtempSync(join(dir, 'bin-'));
    const marker = join(bin, 'npx-ran');
    const body = report === null ? '' : `cat '${report}'\n`;
    const cwd = join(bin, 'npx-cwd');
    writeFileSync(join(bin, 'npx'), `#!/bin/sh\necho "$@" > '${marker}'\npwd -P > '${cwd}'\nls -A >> '${cwd}'\n${body}exit ${exitCode}\n`);
    chmodSync(join(bin, 'npx'), 0o755);
    return { path: `${bin}:${process.env.PATH ?? ''}`, marker, cwd };
  }

  function runSh(env: Record<string, string>, npx = stubNpx(demoPath), cwd?: string) {
    const temp = mkdtempSync(join(dir, 'runner-'));
    const output = join(temp, 'output.txt');
    const summary = join(temp, 'summary.md');
    const result = spawnSync('bash', [join(actionDir, 'run.sh')], {
      ...(cwd ? { cwd } : {}),
      env: {
        PATH: npx.path,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        BILL_CHECK_FRUMO_VERSION: check.SUPPORTED_FRUMO_VERSION,
        BILL_CHECK_PROJECT_ID: '12345',
        BILL_CHECK_BUDGET_USD: '2500',
        FRUMO_API_KEY: sentinel,
        ...env,
      },
      encoding: 'utf8',
    });
    return {
      code: result.status,
      text: result.stdout + result.stderr,
      stdout: result.stdout,
      output: existsSync(output) ? readFileSync(output, 'utf8') : '',
      npxArgs: existsSync(npx.marker) ? readFileSync(npx.marker, 'utf8') : null,
      npxCwd: existsSync(npx.cwd) ? readFileSync(npx.cwd, 'utf8') : null,
      temp,
    };
  }

  it('runs npx with the pinned version and passes check.mjs\'s result through', () => {
    const ok = runSh({});
    expect(ok.code).toBe(0);
    expect(ok.npxArgs).toBe(`--yes frumo-cli@${check.SUPPORTED_FRUMO_VERSION} --project=12345 --json\n`);
    expect(ok.output).toContain('status=ok');
    const over = runSh({ BILL_CHECK_BUDGET_USD: '1000' });
    expect(over.code).toBe(1);
    expect(over.output).toContain('status=over');
  });

  it('when frumo fails: unknown, ::error:: and exit 1 by default; ::warning:: and exit 0 with fail-on-unknown=false', () => {
    for (const report of [null, demoPath]) {
      // Even a report written before a failure is not trusted.
      const strict = runSh({}, stubNpx(report, 3));
      expect(strict.code).toBe(1);
      expect(strict.output).toContain('status=unknown');
      expect(strict.stdout).toMatch(/^::error title=Frumo bill check::Bill unknown: npx or frumo-cli exited with code 3/m);

      const lenient = runSh({ BILL_CHECK_FAIL_ON_UNKNOWN: 'false' }, stubNpx(report, 3));
      expect(lenient.code).toBe(0);
      expect(lenient.output).toContain('status=unknown');
      expect(lenient.stdout).toMatch(/^::warning title=Frumo bill check::Bill unknown: npx or frumo-cli exited with code 3/m);
      expect(lenient.stdout).not.toMatch(/::error/);
    }
  });

  it('frumo exit 2 (usage error, e.g. a host frumo refuses) is a setup error: exit 2 even with fail-on-unknown=false', () => {
    for (const failOnUnknown of ['true', 'false']) {
      const result = runSh({ BILL_CHECK_HOST: 'http://posthog.example.com', BILL_CHECK_FAIL_ON_UNKNOWN: failOnUnknown }, stubNpx(null, 2));
      expect(result.code, failOnUnknown).toBe(2);
      expect(result.stdout).toMatch(/^::error title=Frumo bill check::frumo-cli refused its settings \(exit 2/m);
      expect(result.stdout).not.toMatch(/::warning/);
      expect(result.output, 'no outputs for a setup error').toBe('');
    }
    const strict = runSh({ BILL_CHECK_FAIL_ON_UNKNOWN: 'true' }, stubNpx(null, 3));
    expect(strict.code).toBe(1);
    const lenient = runSh({ BILL_CHECK_FAIL_ON_UNKNOWN: 'false' }, stubNpx(null, 3));
    expect(lenient.code).toBe(0);
    expect(lenient.stdout).toMatch(/^::warning title=Frumo bill check::Bill unknown: npx or frumo-cli exited with code 3/m);
    const noNpx = runSh({}, stubNpx(null, 127));
    expect(noNpx.stdout).toContain('npx could not be run (exit 127)');
  });

  it('prints npx and frumo-cli messages only between ::stop-commands:: and the resume token, even when written late', () => {
    for (const exitCode of [0, 3]) {
      const bin = mkdtempSync(join(dir, 'bin-evil-'));
      // Writes to stderr first, then the report, then again after a delay right before exiting.
      writeFileSync(
        join(bin, 'npx'),
        `#!/bin/sh\necho '::warning::early forged' >&2\ncat '${demoPath}'\nsleep 0.3\necho '::error::forged' >&2\nexit ${exitCode}\n`,
      );
      chmodSync(join(bin, 'npx'), 0o755);
      const result = runSh({ BILL_CHECK_FAIL_ON_UNKNOWN: 'false' }, { path: `${bin}:${process.env.PATH ?? ''}`, marker: join(bin, 'none'), cwd: join(bin, 'none') });
      expect(result.code).toBe(0);
      // Everything reaches the log on stdout, in order; nothing from npx goes to stderr.
      expect(result.text.replace(result.stdout, '')).not.toContain('forged');
      const lines = result.stdout.split('\n');
      const start = lines.findIndex((l) => /^::stop-commands::frumo-[0-9a-f]{32}$/.test(l));
      expect(start).toBeGreaterThanOrEqual(0);
      const token = (lines[start] ?? '').slice('::stop-commands::'.length);
      const end = lines.indexOf(`::${token}::`);
      expect(end).toBeGreaterThan(start);
      for (const forged of ['::warning::early forged', '::error::forged']) {
        const at = lines.flatMap((l, i) => (l === forged ? [i] : []));
        expect(at, forged).toHaveLength(1);
        expect(at[0], forged).toBeGreaterThan(start);
        expect(at[0], forged).toBeLessThan(end);
      }
    }
  });

  it('FRUMO_USAGE_ERROR_EXIT matches the exit code src/cli.ts returns for a UsageError', () => {
    const cli = readFileSync(join(root, 'src', 'cli.ts'), 'utf8');
    const m = /if \(error instanceof UsageError\) \{[\s\S]*?return (\d+);/.exec(cli);
    expect(m, 'src/cli.ts: UsageError branch not found').not.toBeNull();
    expect(Number(m?.[1])).toBe(check.FRUMO_USAGE_ERROR_EXIT);
  });

  it('runs npx in a fresh temp directory, not the caller\'s working directory (its .npmrc and node_modules cannot apply)', () => {
    const caller = mkdtempSync(join(dir, 'caller-'));
    writeFileSync(join(caller, '.npmrc'), 'registry=https://registry.invalid/\n');
    mkdirSync(join(caller, 'node_modules', 'frumo-cli'), { recursive: true });
    const result = runSh({}, stubNpx(demoPath), caller);
    expect(result.code).toBe(0);
    const [cwd = '', ...entries] = (result.npxCwd ?? '').trim().split('\n');
    expect(cwd).not.toBe(realpathSync(caller));
    expect(cwd.startsWith(realpathSync(result.temp))).toBe(true);
    expect(entries, 'only the action\'s own package.json').toEqual(['package.json']);
  });

  it('validates budget-usd, warn-at-percent, fail-on-over-budget and fail-on-unknown before npx runs', () => {
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{ BILL_CHECK_BUDGET_USD: 'abc' }, /budget-usd must be a positive number/],
      [{ BILL_CHECK_BUDGET_USD: '0' }, /budget-usd must be a positive number/],
      [{ BILL_CHECK_BUDGET_USD: '-5' }, /budget-usd must be a positive number/],
      [{ BILL_CHECK_BUDGET_USD: '' }, /budget-usd must be a positive number/],
      [{ BILL_CHECK_BUDGET_USD: '1500,00' }, /budget-usd must use a dot for decimals/],
      [{ BILL_CHECK_WARN_AT_PERCENT: '0.5' }, /warn-at-percent must be a number from 1 to 100/],
      [{ BILL_CHECK_WARN_AT_PERCENT: '101' }, /warn-at-percent must be a number from 1 to 100/],
      [{ BILL_CHECK_WARN_AT_PERCENT: 'eighty' }, /warn-at-percent must be a number from 1 to 100/],
      [{ BILL_CHECK_FAIL_ON_OVER_BUDGET: 'yes' }, /fail-on-over-budget must be true or false/],
      [{ BILL_CHECK_FAIL_ON_UNKNOWN: '1' }, /fail-on-unknown must be true or false/],
    ];
    for (const [env, message] of cases) {
      const result = runSh(env);
      expect(result.code, JSON.stringify(env)).toBe(2);
      expect(result.stdout).toMatch(message);
      expect(result.npxArgs, `npx must not run for ${JSON.stringify(env)}`).toBeNull();
    }
    const accepted: Array<Record<string, string>> = [
      { BILL_CHECK_BUDGET_USD: ' $2,500.50 ' },
      { BILL_CHECK_BUDGET_USD: '2,500' },
      { BILL_CHECK_WARN_AT_PERCENT: '1' },
      { BILL_CHECK_FAIL_ON_OVER_BUDGET: 'FALSE' },
    ];
    for (const env of accepted) {
      expect(runSh(env).code, JSON.stringify(env)).toBe(0);
    }
  });

  it('checks host for shell safety only and leaves http/local/bare-host rules to frumo-cli', () => {
    for (const host of ['http://[::1]:8000', 'eu.posthog.com', 'HTTPS://EU.POSTHOG.COM', 'http://localhost:8000', 'https://posthog.internal']) {
      const result = runSh({ BILL_CHECK_HOST: host });
      expect(result.code, host).toBe(0);
      expect(result.npxArgs).toContain(`--host=${host}`);
    }
    for (const bad of [' ', "'", '"', ';', '$', '`', '|', '&', '<', '>', '\\', '\t']) {
      const result = runSh({ BILL_CHECK_HOST: `https://eu.posthog.com${bad}x` });
      expect(result.code, JSON.stringify(bad)).toBe(2);
      expect(result.stdout).toContain('host must not contain spaces, quotes');
      expect(result.npxArgs).toBeNull();
    }
    const long = runSh({ BILL_CHECK_HOST: `https://${'a'.repeat(200)}.com` });
    expect(long.code).toBe(2);
    expect(long.stdout).toContain('host is too long');
    expect(long.npxArgs).toBeNull();
  });

  it('treats a missing key as a setup error: exit 2 before npx, also with fail-on-unknown=false', () => {
    const result = runSh({ FRUMO_API_KEY: '', BILL_CHECK_FAIL_ON_UNKNOWN: 'false' });
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('FRUMO_API_KEY is not set');
    expect(result.npxArgs).toBeNull();
  });

  it('outside a runner (no RUNNER_TEMP), removes the temp directory it created', () => {
    const tmp = mkdtempSync(join(dir, 'tmpdir-'));
    const npx = stubNpx(demoPath);
    const result = spawnSync('bash', [join(actionDir, 'run.sh')], {
      env: {
        PATH: npx.path,
        TMPDIR: tmp,
        BILL_CHECK_FRUMO_VERSION: check.SUPPORTED_FRUMO_VERSION,
        BILL_CHECK_PROJECT_ID: '12345',
        BILL_CHECK_BUDGET_USD: '2500',
        FRUMO_API_KEY: sentinel,
      },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('status=ok');
    expect(existsSync(npx.marker)).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('accepts the legacy HOGPOST_API_KEY and never prints it', () => {
    const result = runSh({ FRUMO_API_KEY: '', HOGPOST_API_KEY: sentinel });
    expect(result.code).toBe(0);
    expect(result.text).not.toContain(sentinel);
    expect(result.npxArgs).not.toContain(sentinel);
  });

  it('fails with exit 2 when check.mjs exits 0 without writing a status output', () => {
    // A copy of the action whose check.mjs does nothing, as the old symlink bug did.
    const copy = mkdtempSync(join(dir, 'action-copy-'));
    writeFileSync(join(copy, 'run.sh'), readFileSync(join(actionDir, 'run.sh'), 'utf8'));
    writeFileSync(join(copy, 'check.mjs'), '// does nothing\n');
    const npx = stubNpx(demoPath);
    const temp = mkdtempSync(join(dir, 'runner-'));
    const result = spawnSync('bash', [join(copy, 'run.sh')], {
      env: {
        PATH: npx.path,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: join(temp, 'output.txt'),
        BILL_CHECK_FRUMO_VERSION: check.SUPPORTED_FRUMO_VERSION,
        BILL_CHECK_PROJECT_ID: '12345',
        BILL_CHECK_BUDGET_USD: '2500',
        FRUMO_API_KEY: sentinel,
      },
      encoding: 'utf8',
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toContain('check.mjs exited without writing a status output');
  });
});
