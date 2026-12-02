import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HELP, parseCliArgs } from '../src/args.js';
import { main } from '../src/cli.js';
import type { CliIo } from '../src/cli.js';
import { UsageError } from '../src/util/errors.js';
import { ValidationError } from '../src/util/validate.js';
import { VERCEL_DISCLAIMER, VERCEL_REPORT_SCHEMA, isStaticPath, resourceCost, runVercelAnalysis } from '../src/vercel/analysis.js';
import type { VercelAuditResult } from '../src/vercel/analysis.js';
import { VERCEL_HELP, looksLikeVercelToken, parseVercelArgs, readVercelDemoSnapshot, vercelDemoSnapshotPath } from '../src/vercel/cli.js';
import { VERCEL_PRICING_RETRIEVED, VERCEL_PRICING_SOURCES, VERCEL_PRO_PRICES, priceUnits } from '../src/vercel/pricing.js';
import { VERCEL_SNAPSHOT_SCHEMA, parseVercelSnapshot } from '../src/vercel/snapshot.js';
import type { VercelSnapshot } from '../src/vercel/snapshot.js';
import { NOW } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'frumo-vercel-test-'));

function io(env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const value: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), env, stdoutIsTTY: false, now: NOW };
  return { io: value, out: () => out.join(''), err: () => err.join('') };
}

function snap(overrides: Partial<VercelSnapshot> = {}): VercelSnapshot {
  return {
    schema: VERCEL_SNAPSHOT_SCHEMA,
    source: { fictional: false, label: null },
    team: { name: 'Test team' },
    plan: 'pro',
    region: 'iad1',
    period: { days: 30, start: null, end: null },
    seats: { paid: 1 },
    usage: [],
    ...overrides,
  };
}

const line = (resource: string, units: number, unit: string, extra: { project?: string; path?: string; variants?: number } = {}) => ({
  resource,
  units,
  unit,
  project: extra.project ?? null,
  path: extra.path ?? null,
  variants: extra.variants ?? null,
});

function analyze(s: VercelSnapshot): VercelAuditResult {
  return runVercelAnalysis(s, { toolVersion: 'test', sourceKind: 'file', now: NOW });
}

describe('vercel pricing (pinned 2026-12-02)', () => {
  it('is dated and cites the four public pages', () => {
    expect(VERCEL_PRICING_RETRIEVED).toBe('2026-12-02');
    expect([...VERCEL_PRICING_SOURCES]).toEqual([
      'https://vercel.com/pricing',
      'https://vercel.com/docs/pricing',
      'https://vercel.com/docs/functions/usage-and-pricing',
      'https://vercel.com/docs/pricing/regional-pricing',
    ]);
  });

  it('prices each resource at the pinned Pro rate', () => {
    expect(resourceCost('function_invocations', 1_000_000)).toBe(0.6);
    expect(resourceCost('function_invocations', 166_000_000)).toBe(99.6);
    expect(resourceCost('active_cpu', 100)).toBe(12.8);
    expect(resourceCost('provisioned_memory', 1_000)).toBe(10.6);
    expect(resourceCost('fast_data_transfer', 1_000)).toBe(150);
    expect(resourceCost('image_transformations', 10_000)).toBe(0.5);
    expect(resourceCost('web_analytics_events', 100_000)).toBe(3);
    expect(resourceCost('speed_insights_events', 10_000)).toBe(0.65);
    expect(resourceCost('build_cpu_minutes', 1_000)).toBe(3.5);
    expect(resourceCost('additional_seats', 3)).toBe(60);
  });

  it('labels regional prices as "starting at (iad1)"', () => {
    for (const key of ['active_cpu', 'provisioned_memory', 'fast_data_transfer', 'image_transformations'] as const) {
      expect(VERCEL_PRO_PRICES[key].basis).toBe('starting-at-iad1');
      expect(VERCEL_PRO_PRICES[key].priceText).toMatch(/^starting at \(iad1\)/);
    }
    expect(VERCEL_PRO_PRICES.image_transformations.priceText).toContain('$0.05-$0.0812');
  });

  it('does not invent an included Fast Data Transfer amount or credit', () => {
    expect(VERCEL_PRO_PRICES.fast_data_transfer.includedUnits).toBeNull();
    expect(priceUnits(VERCEL_PRO_PRICES.fast_data_transfer, 100)).toEqual({ usd: 15, includedUnknown: true });
  });

  it('keeps an unpinned price unknown', () => {
    expect(VERCEL_PRO_PRICES.edge_requests.usd).toBeNull();
    expect(resourceCost('edge_requests', 1_000_000)).toBeNull();
    expect(resourceCost('blob_storage', 5)).toBeNull();
  });
});

describe('vercel snapshot', () => {
  it('parses the demo fixture as fictional', async () => {
    const s = await readVercelDemoSnapshot();
    expect(s.team.name).toBe('Northwind Apps');
    expect(s.source.fictional).toBe(true);
    expect(s.plan).toBe('pro');
    expect(s.period.days).toBe(30);
  });

  it('rejects a wrong unit, a seat usage line and a non-Pro plan with every problem listed', () => {
    const bad = { schema: VERCEL_SNAPSHOT_SCHEMA, team: { name: 'x' }, plan: 'hobby', period: { days: 30 }, seats: { paid: 1 }, usage: [
      { resource: 'fast_data_transfer', units: 1, unit: 'TB' },
      { resource: 'additional_seats', units: 2, unit: 'seats' },
    ] };
    try {
      parseVercelSnapshot(bad, 'test');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      const issues = (error as ValidationError).issues.join('\n');
      expect(issues).toContain('plan');
      expect(issues).toContain('must be in "GB"');
      expect(issues).toContain('seats.paid');
    }
  });

  it('drops fields it does not know', () => {
    const s = parseVercelSnapshot(
      { schema: VERCEL_SNAPSHOT_SCHEMA, team: { name: 'x', token: 'nope' }, plan: 'pro', period: { days: 30 }, seats: { paid: 1 }, usage: [], secret: 'nope' },
      'test',
    );
    expect(JSON.stringify(s)).not.toContain('nope');
  });
});

describe('vercel analysis', () => {
  it('totals, drivers and savings on the demo fixture', async () => {
    const r = runVercelAnalysis(await readVercelDemoSnapshot(), { toolVersion: 'test', sourceKind: 'demo', now: NOW });
    expect(r.schema).toBe(VERCEL_REPORT_SCHEMA);
    // 210 FDT + 99.60 invocations + 31.87 CPU + 20.14 memory + 76.50 images + 27 analytics + 16.90 SI + 31.50 builds + 60 seats
    expect(r.total.usd).toBe(573.51);
    expect(r.total.unknownResources).toEqual(['edge_requests']);
    expect(r.total.upperBound).toBe(true);
    expect(r.resources.find((x) => x.resource === 'edge_requests')?.usd).toBeNull();
    const byResource = Object.fromEntries(r.resources.map((x) => [x.resource, x.usd]));
    const ranked = Object.entries(byResource).filter(([, v]) => v !== null).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)).map(([k]) => k);
    expect(ranked.slice(0, 2)).toEqual(['fast_data_transfer', 'function_invocations']);
    expect(r.drivers[0]?.title).toBe('nw-storefront · Fast Data Transfer');
    expect(r.drivers.length).toBe(5);
    expect(r.savings.map((s) => s.id)).toEqual(['vercel-static-paths-invoke-functions', 'vercel-image-cache-busting']);
    // 118M invocations ($70.80) + 39 CPU-hours ($4.99)
    expect(r.savings[0]?.savingUsd).toBe(75.79);
    // (1,350,000 - 24) transformations at $0.05 / 1K
    expect(r.savings[1]?.savingUsd).toBe(67.5);
    expect(r.savingsTotalUsd).toBe(143.29);
    expect(r.findings.join(' ')).toMatch(/Speed Insights/);
    expect(r.disclaimer).toBe(VERCEL_DISCLAIMER);
  });

  it('scales a shorter window to 30 days and bills only seats above the first', () => {
    const r = analyze(snap({ period: { days: 15, start: null, end: null }, seats: { paid: 3 }, usage: [line('function_invocations', 1_000_000, 'invocations')] }));
    expect(r.resources.find((x) => x.resource === 'function_invocations')?.usd).toBe(1.2);
    expect(r.resources.find((x) => x.resource === 'additional_seats')?.usd).toBe(40);
    expect(r.total.usd).toBe(41.2);
    expect(r.notes.join(' ')).toContain('scaled to a 30-day month');
  });

  it('keeps an unknown resource out of the total and says so', () => {
    const r = analyze(snap({ usage: [line('blob_storage', 50, 'GB-months'), line('web_analytics_events', 1_000_000, 'events')] }));
    expect(r.total.usd).toBe(30);
    expect(r.total.unknownResources).toEqual(['blob_storage']);
    expect(r.lines.find((l) => l.resource === 'blob_storage')?.usd).toBeNull();
    expect(r.findings.join(' ')).toContain('price unknown');
  });

  it('suggests no saving the snapshot cannot back', () => {
    const r = analyze(snap({ usage: [line('function_invocations', 50_000_000, 'invocations', { path: '/api/*' }), line('image_transformations', 100_000, 'transformations')] }));
    expect(r.savings).toEqual([]);
  });

  it('flags a non-iad1 region as possibly dearer', () => {
    expect(analyze(snap({ region: 'fra1' })).notes.join(' ')).toContain('"fra1"');
  });

  it('recognises static asset paths', () => {
    for (const p of ['/_next/static/*', '/images/*', '/favicon.ico', '/assets/app.css', '/logo.svg']) expect(isStaticPath(p), p).toBe(true);
    for (const p of ['/api/*', '/', '/products/[id]', null]) expect(isStaticPath(p), String(p)).toBe(false);
  });
});

describe('frumo vercel CLI', () => {
  it('demo and --from on the same fixture give the same report', async () => {
    const a = io();
    expect(await main(['vercel', 'demo', '--json'], a.io)).toBe(0);
    const b = io();
    expect(await main(['vercel', '--from', vercelDemoSnapshotPath(), '--json'], b.io)).toBe(0);
    const ja = JSON.parse(a.out()) as VercelAuditResult;
    const jb = JSON.parse(b.out()) as VercelAuditResult;
    expect(ja.input.sourceKind).toBe('demo');
    expect(jb.input.sourceKind).toBe('file');
    expect({ ...jb, input: { ...jb.input, sourceKind: 'demo' } }).toEqual(ja);
    expect(ja.total.usd).toBe(573.51);
  });

  it('prints a terminal summary with the disclaimer and no waitlist or ref links', async () => {
    const c = io();
    expect(await main(['vercel', 'demo', '--no-color'], c.io)).toBe(0);
    const text = c.out();
    expect(text).toContain('Total (priced lines)');
    expect(text).toContain('$574');
    expect(text).toContain('unofficial, not affiliated with Vercel Inc.');
    expect(text.replace(/\s+/g, ' ')).toContain(VERCEL_DISCLAIMER);
    expect(text).not.toMatch(/marianoventures|waitlist|\?ref=/i);
    expect(text).not.toContain('\u001b[');
  });

  it('JSON never includes waitlist or ref links', async () => {
    const c = io();
    await main(['vercel', 'demo', '--json'], c.io);
    expect(c.out()).not.toMatch(/marianoventures|waitlist|\?ref=/i);
    expect((JSON.parse(c.out()) as VercelAuditResult).disclaimer).toBe(VERCEL_DISCLAIMER);
  });

  it('--help says unofficial, fixture-only and has no token option', async () => {
    const c = io();
    expect(await main(['vercel', '--help'], c.io)).toBe(0);
    expect(c.out()).toBe(VERCEL_HELP);
    expect(VERCEL_HELP).toMatch(/Unofficial; not affiliated with or endorsed by Vercel Inc\./);
    expect(VERCEL_HELP).toMatch(/no live mode/i);
    expect(VERCEL_HELP).not.toMatch(/VERCEL_TOKEN/);
    expect(HELP).toContain('frumo vercel demo');
  });

  it.each([
    ['--token', 'abc'],
    ['--token=abc'],
    ['--api-key', 'abc'],
    ['--vercel-token', 'abc'],
    ['VERCEL_TOKEN=abc'],
    ['--from', 'VERCEL_TOKEN'],
    ['Bearer abc'],
    ['demo', 'tok3nLikeStringAbCdEf12345678'],
    ['--token abc'],
    ['--api-key abc'],
    ['--from x.json tok3nLikeStringAbCdEf12345678'],
  ])('refuses a token-looking argument: %s', async (...args: string[]) => {
    const c = io();
    expect(await main(['vercel', ...args], c.io)).toBe(2);
    expect(c.err()).toContain('live Vercel audit is not part of this draft');
    expect(c.err()).toContain('Do not pass secrets as command-line arguments');
    expect(c.out()).toBe('');
  });

  it('never prints the refused token (sentinel)', async () => {
    const sentinel = 'SENTINELvercel9token8value7XYZ12345';
    const cases = [
      ['vercel', 'demo', sentinel],
      ['vercel', `--token=${sentinel}`],
      ['vercel', `--token ${sentinel}`],
      ['vercel', '--from', sentinel],
      ['vercel', `VERCEL_TOKEN=${sentinel}`],
      // Not token-shaped, but still never echoed: unknown options and extra positionals.
      ['vercel', '--sentinel-flag'],
      ['vercel', 'demo', 'SENTINEL-short'],
      ['vercel', 'SENTINEL'],
    ];
    for (const argv of cases) {
      const c = io();
      expect(await main(argv, c.io)).toBe(2);
      expect(c.out() + c.err()).not.toContain(sentinel);
      expect(c.out() + c.err()).not.toContain('SENTINEL');
    }
  });

  it('ignores a VERCEL_TOKEN in the environment (no live mode, nothing read or printed)', async () => {
    const sentinel = 'SENTINELenv1token2value3';
    const c = io({ VERCEL_TOKEN: sentinel });
    expect(await main(['vercel', 'demo', '--json'], c.io)).toBe(0);
    expect(c.out() + c.err()).not.toContain(sentinel);
  });

  it('parses args and rejects bad combinations', () => {
    expect(parseVercelArgs(['demo', '-q', '--json']).mode).toBe('demo');
    expect(() => parseVercelArgs([])).toThrow(UsageError);
    expect(() => parseVercelArgs(['live'])).toThrow(/no live mode/);
    expect(() => parseVercelArgs(['--wat'])).toThrow(/Unknown option/);
    expect(() => parseVercelArgs(['demo', '--from', 'x.json'])).toThrow(UsageError);
    expect(() => parseVercelArgs(['demo', '--color', '--no-color'])).toThrow(UsageError);
    expect(looksLikeVercelToken('fixtures/vercel-demo-snapshot.json')).toBe(false);
    expect(looksLikeVercelToken('--no-color')).toBe(false);
  });

  it('reports an unreadable or invalid --from file', async () => {
    const missing = io();
    expect(await main(['vercel', '--from', join(dir, 'missing.json')], missing.io)).toBe(2);
    const badPath = join(dir, 'bad.json');
    writeFileSync(badPath, JSON.stringify({ schema: 'nope' }));
    const bad = io();
    expect(await main(['vercel', '--from', badPath], bad.io)).toBe(1);
    expect(bad.err()).toContain('schema');
  });

  it('the main CLI points "vercel" users at the right order', () => {
    expect(() => parseCliArgs(['--json', 'vercel'])).toThrow(/Put "vercel" first/);
    expect(() => parseCliArgs(['nope'])).toThrow(/sentry, vercel, help/);
  });

  it('the demo fixture uses only fictional names', () => {
    const text = readFileSync(vercelDemoSnapshotPath(), 'utf8');
    expect(text).toContain('"fictional": true');
    expect(text).toMatch(/Northwind Apps/);
  });
});
