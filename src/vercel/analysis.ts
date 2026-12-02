/**
 * `frumo vercel` analysis: pure functions from a snapshot to a report. No I/O, no network.
 * Unofficial; not affiliated with or endorsed by Vercel Inc.
 */
import {
  PRO_CREDIT_NOTE,
  PRO_INCLUDED_PAID_SEATS,
  VERCEL_PRICE_REGION,
  VERCEL_PRICING_RETRIEVED,
  VERCEL_PRICING_SOURCES,
  VERCEL_PRO_PRICES,
  isVercelResource,
  priceUnits,
  round2,
} from './pricing.js';
import type { PriceBasis, VercelResource } from './pricing.js';
import type { VercelSnapshot, VercelUsageLine } from './snapshot.js';

export const VERCEL_REPORT_SCHEMA = 'frumo.vercel.report/v0';

export const VERCEL_DISCLAIMER = `Unofficial prototype. Not affiliated with or endorsed by Vercel Inc. Estimates are list-price run rates from Vercel's public Pro prices retrieved ${VERCEL_PRICING_RETRIEVED} ("starting at" iad1 rates where prices vary by region), not an invoice: no tax, no enterprise contracts, no discounts, and no included amount or monthly credit that the price pages leave unclear. frumo vercel reads a snapshot file only and makes no calls to Vercel.`;

export type VercelSourceKind = 'demo' | 'file';

export interface VercelLine {
  resource: string;
  label: string;
  project: string | null;
  path: string | null;
  /** Units per 30-day month. */
  unitsPerMonth: number;
  unit: string;
  priceText: string;
  basis: PriceBasis | 'unknown';
  /** null = unknown price. */
  usd: number | null;
}

export interface VercelResourceCost {
  resource: string;
  label: string;
  unitsPerMonth: number;
  unit: string;
  priceText: string;
  basis: PriceBasis | 'unknown';
  includedUnits: number | null;
  /** The included amount is unclear and was not deducted, so the cost is an upper bound. */
  includedUnknown: boolean;
  usd: number | null;
  note: string;
}

export interface VercelDriver {
  rank: number;
  title: string;
  resource: string;
  unitsPerMonth: number;
  unit: string;
  usd: number;
  share: number;
}

export interface VercelSaving {
  id: string;
  title: string;
  kind: 'no-regret' | 'trade-off';
  savingUsd: number;
  evidence: string;
  assumption: string;
  steps: string[];
  snippet: { title: string; code: string } | null;
}

export interface VercelAuditResult {
  schema: typeof VERCEL_REPORT_SCHEMA;
  tool: { name: 'frumo'; version: string };
  generatedAt: string;
  disclaimer: string;
  input: {
    sourceKind: VercelSourceKind;
    label: string | null;
    fictional: boolean;
    team: string;
    plan: 'pro';
    region: string;
    periodDays: number;
    paidSeats: number;
  };
  pricing: { retrieved: string; sources: string[]; priceRegion: string; creditNote: string };
  resources: VercelResourceCost[];
  lines: VercelLine[];
  total: {
    /** Sum of every priced resource, per 30-day month. */
    usd: number;
    /** Resources whose price is unknown (not in the total). */
    unknownResources: string[];
    /** True when at least one priced line had an unclear included amount (the total is an upper bound). */
    upperBound: boolean;
  };
  drivers: VercelDriver[];
  savings: VercelSaving[];
  savingsTotalUsd: number;
  findings: string[];
  notes: string[];
}

export interface VercelAnalysisOptions {
  toolVersion: string;
  sourceKind: VercelSourceKind;
  now?: Date;
}

const MAX_DRIVERS = 5;

/** Paths that serve static files: no function needs to run for them. */
const STATIC_PATH = /^\/(?:_next\/static|static|assets|images?|fonts)(?:\/|$)|^\/favicon\.ico$|\.(?:js|mjs|css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|map)(?:\*)?$/i;

export function isStaticPath(path: string | null): boolean {
  return path !== null && STATIC_PATH.test(path.trim());
}

/** Cost of `units` per month of a resource at the pinned prices; null when the price is unknown. */
export function resourceCost(resource: string, units: number): number | null {
  if (!isVercelResource(resource)) return null;
  return priceUnits(VERCEL_PRO_PRICES[resource], units).usd;
}

function lineTitle(line: { label: string; project: string | null; path: string | null }): string {
  return [line.project, line.label, line.path].filter((x): x is string => x !== null && x !== '').join(' · ');
}

function scaled(line: VercelUsageLine, factor: number): number {
  return line.units * factor;
}

export function runVercelAnalysis(snapshot: VercelSnapshot, options: VercelAnalysisOptions): VercelAuditResult {
  const factor = 30 / snapshot.period.days;
  const extraSeats = Math.max(0, snapshot.seats.paid - PRO_INCLUDED_PAID_SEATS);

  // Per-resource totals (units per month), in first-seen order, plus the seat line.
  const totals = new Map<string, { units: number; unit: string }>();
  for (const u of snapshot.usage) {
    const t = totals.get(u.resource);
    if (t) t.units += scaled(u, factor);
    else totals.set(u.resource, { units: scaled(u, factor), unit: u.unit });
  }
  if (extraSeats > 0) totals.set('additional_seats', { units: extraSeats, unit: 'seats' });

  const resources: VercelResourceCost[] = [...totals.entries()].map(([resource, t]) => {
    if (!isVercelResource(resource)) {
      return {
        resource,
        label: resource,
        unitsPerMonth: t.units,
        unit: t.unit,
        priceText: 'unknown',
        basis: 'unknown',
        includedUnits: null,
        includedUnknown: true,
        usd: null,
        note: 'Not in frumo\'s pinned Vercel price list, so it is left out of the total rather than guessed.',
      };
    }
    const price = VERCEL_PRO_PRICES[resource];
    const priced = priceUnits(price, t.units);
    return {
      resource,
      label: price.label,
      unitsPerMonth: t.units,
      unit: price.unit,
      priceText: price.priceText,
      basis: price.usd === null ? 'unknown' : price.basis,
      includedUnits: price.includedUnits,
      includedUnknown: priced.includedUnknown,
      usd: priced.usd,
      note: price.note,
    };
  });
  const byResource = new Map(resources.map((r) => [r.resource, r]));

  // Line costs: every included amount is 0 or not deducted, so cost is linear and splits by share of units.
  const lines: VercelLine[] = snapshot.usage.map((u) => {
    const r = byResource.get(u.resource);
    const units = scaled(u, factor);
    const usd = r && r.usd !== null ? (r.unitsPerMonth > 0 ? round2((r.usd * units) / r.unitsPerMonth) : 0) : null;
    return {
      resource: u.resource,
      label: r?.label ?? u.resource,
      project: u.project,
      path: u.path,
      unitsPerMonth: units,
      unit: u.unit,
      priceText: r?.priceText ?? 'unknown',
      basis: r?.basis ?? 'unknown',
      usd,
    };
  });
  const seatResource = byResource.get('additional_seats');
  if (seatResource) {
    lines.push({
      resource: 'additional_seats',
      label: seatResource.label,
      project: null,
      path: null,
      unitsPerMonth: extraSeats,
      unit: 'seats',
      priceText: seatResource.priceText,
      basis: seatResource.basis,
      usd: seatResource.usd,
    });
  }

  const totalUsd = round2(resources.reduce((sum, r) => sum + (r.usd ?? 0), 0));
  const unknownResources = resources.filter((r) => r.usd === null).map((r) => r.resource);
  const upperBound = resources.some((r) => r.usd !== null && r.usd > 0 && r.includedUnknown);

  const drivers: VercelDriver[] = lines
    .filter((l): l is VercelLine & { usd: number } => l.usd !== null && l.usd > 0)
    .sort((a, b) => b.usd - a.usd)
    .slice(0, MAX_DRIVERS)
    .map((l, i) => ({
      rank: i + 1,
      title: lineTitle(l),
      resource: l.resource,
      unitsPerMonth: l.unitsPerMonth,
      unit: l.unit,
      usd: l.usd,
      share: totalUsd > 0 ? l.usd / totalUsd : 0,
    }));

  const savings = findSavings(snapshot, factor, resources);
  const findings = findFindings(resources);
  const notes = [
    `Prices are Vercel's public Pro list prices retrieved ${VERCEL_PRICING_RETRIEVED}. Where they vary by region, frumo uses the "starting at" rate for ${VERCEL_PRICE_REGION} (Washington, D.C.): a floor, not a typical bill.`,
    PRO_CREDIT_NOTE,
    'The Pro base fee, tax, enterprise contracts and discounts are not included.',
  ];
  if (snapshot.region !== VERCEL_PRICE_REGION) {
    notes.push(`The snapshot says region "${snapshot.region}". Prices there can be higher than the ${VERCEL_PRICE_REGION} rates used here.`);
  }
  if (snapshot.period.days !== 30) notes.push(`Usage covers ${snapshot.period.days} days and is scaled to a 30-day month.`);
  for (const r of resources) if (r.includedUnknown && r.usd !== null && r.usd > 0) notes.push(`${r.label}: ${r.note}`);

  return {
    schema: VERCEL_REPORT_SCHEMA,
    tool: { name: 'frumo', version: options.toolVersion },
    generatedAt: (options.now ?? new Date()).toISOString(),
    disclaimer: VERCEL_DISCLAIMER,
    input: {
      sourceKind: options.sourceKind,
      label: snapshot.source.label,
      fictional: snapshot.source.fictional,
      team: snapshot.team.name,
      plan: snapshot.plan,
      region: snapshot.region,
      periodDays: snapshot.period.days,
      paidSeats: snapshot.seats.paid,
    },
    pricing: { retrieved: VERCEL_PRICING_RETRIEVED, sources: [...VERCEL_PRICING_SOURCES], priceRegion: VERCEL_PRICE_REGION, creditNote: PRO_CREDIT_NOTE },
    resources,
    lines,
    total: { usd: totalUsd, unknownResources, upperBound },
    drivers,
    savings,
    savingsTotalUsd: round2(savings.reduce((sum, s) => sum + s.savingUsd, 0)),
    findings,
    notes,
  };
}

/** Monthly saving from removing `units` of a resource, at the same prices. 0 when unknown. */
function removalSaving(resources: readonly VercelResourceCost[], resource: VercelResource, units: number): number {
  const r = resources.find((x) => x.resource === resource);
  if (!r || r.usd === null) return 0;
  const after = resourceCost(resource, Math.max(0, r.unitsPerMonth - units));
  return after === null ? 0 : round2(r.usd - after);
}

function findSavings(snapshot: VercelSnapshot, factor: number, resources: readonly VercelResourceCost[]): VercelSaving[] {
  const savings: VercelSaving[] = [];

  // 1. Functions (usually middleware) running on static asset paths.
  const staticInvocations = snapshot.usage.filter((u) => u.resource === 'function_invocations' && isStaticPath(u.path));
  if (staticInvocations.length > 0) {
    const staticCpu = snapshot.usage.filter((u) => u.resource === 'active_cpu' && isStaticPath(u.path));
    const inv = staticInvocations.reduce((s, u) => s + scaled(u, factor), 0);
    const cpu = staticCpu.reduce((s, u) => s + scaled(u, factor), 0);
    const saving = round2(removalSaving(resources, 'function_invocations', inv) + removalSaving(resources, 'active_cpu', cpu));
    if (saving > 0) {
      const paths = [...new Set(staticInvocations.map((u) => u.path ?? ''))];
      savings.push({
        id: 'vercel-static-paths-invoke-functions',
        title: 'Stop running a function on static asset paths',
        kind: 'no-regret',
        savingUsd: saving,
        evidence: `${Math.round(inv).toLocaleString('en-US')} function invocations/mo${cpu > 0 ? ` and ${cpu.toFixed(1)} Active CPU hours/mo` : ''} are on static paths: ${paths.join(', ')}.`,
        assumption: 'These paths serve files that need no code (a middleware matcher that is too wide is the usual cause). Provisioned Memory for them is not counted, so the real saving is a little higher.',
        steps: [
          'Narrow the middleware matcher so it skips static files, images and the favicon.',
          'Redeploy, then check that Function invocations on those paths drop to zero in the Usage page.',
        ],
        snippet: {
          title: 'middleware.ts (Next.js)',
          code: "export const config = {\n  matcher: ['/((?!_next/static|_next/image|images|fonts|favicon.ico).*)'],\n};",
        },
      });
    }
  }

  // 2. Image transformations far above the number of distinct variants (a cache-busting src).
  const busted = snapshot.usage.filter((u) => u.resource === 'image_transformations' && u.variants !== null && scaled(u, factor) > u.variants * 10);
  for (const u of busted) {
    const extra = scaled(u, factor) - (u.variants ?? 0);
    const saving = removalSaving(resources, 'image_transformations', extra);
    if (saving <= 0) continue;
    savings.push({
      id: 'vercel-image-cache-busting',
      title: `Cache the transformed image${u.path ? ` ${u.path}` : ''} instead of re-transforming it`,
      kind: 'no-regret',
      savingUsd: saving,
      evidence: `${Math.round(scaled(u, factor)).toLocaleString('en-US')} transformations/mo${u.project ? ` in ${u.project}` : ''} for ${u.variants ?? 0} distinct variants.`,
      assumption: 'Each variant needs transforming about once a month; the rest come from a changing query string (e.g. ?v=<timestamp>) that defeats the image cache. Priced at the low end of the $0.05-$0.0812 / 1K range.',
      steps: [
        'Remove the changing query parameter from the image src (use a content hash in the file name instead).',
        'Keep the list of widths in images.deviceSizes / imageSizes short.',
      ],
      snippet: null,
    });
  }

  return savings.sort((a, b) => b.savingUsd - a.savingUsd).slice(0, 4);
}

function findFindings(resources: readonly VercelResourceCost[]): string[] {
  const out: string[] = [];
  const si = resources.find((r) => r.resource === 'speed_insights_events');
  if (si && si.usd !== null && si.usd > 0) {
    out.push(
      `Speed Insights costs about $${si.usd.toFixed(2)}/mo here. If nobody on the team reads it, turning it off saves that; usage data can't show whether it is read, so it is not counted as a saving.`,
    );
  }
  for (const r of resources) {
    if (r.usd === null) out.push(`${r.label}: ${Math.round(r.unitsPerMonth).toLocaleString('en-US')} ${r.unit}/mo, price unknown (not in the total).`);
  }
  return out;
}
