/**
 * Vercel Pro public list prices for the `frumo vercel` prototype, pinned and dated.
 *
 * Unofficial; not affiliated with or endorsed by Vercel Inc. Where Vercel prices vary by region,
 * the figure is the official "starting at" rate, which is the Washington, D.C. (iad1) rate. It is a
 * floor, not a typical bill. Where a page does not state a price or an included amount, the field is
 * null ("unknown") rather than a guess.
 *
 * Every per-unit Vercel price lives in this file (test/repo-rules.test.ts enforces it).
 */

export const VERCEL_PRICING_RETRIEVED = '2026-12-02';

export const VERCEL_PRICING_SOURCES = [
  'https://vercel.com/pricing',
  'https://vercel.com/docs/pricing',
  'https://vercel.com/docs/functions/usage-and-pricing',
  'https://vercel.com/docs/pricing/regional-pricing',
] as const;

/** Region whose rates are used when a price varies by region. */
export const VERCEL_PRICE_REGION = 'iad1';

/** Resources frumo knows a unit for. A snapshot may also name other resources; they price as unknown. */
export const VERCEL_RESOURCES = [
  'function_invocations',
  'active_cpu',
  'provisioned_memory',
  'fast_data_transfer',
  'fast_origin_transfer',
  'image_transformations',
  'web_analytics_events',
  'speed_insights_events',
  'build_cpu_minutes',
  'edge_requests',
  'additional_seats',
] as const;
export type VercelResource = (typeof VERCEL_RESOURCES)[number];

export type PriceBasis = 'flat' | 'starting-at-iad1';

export interface VercelPrice {
  resource: VercelResource;
  label: string;
  /** Unit the snapshot's `units` must be in. */
  unit: string;
  /** Price for `perUnits` units; null = not on the pinned pages (priced as unknown). */
  usd: number | null;
  perUnits: number;
  basis: PriceBasis;
  /** Human label for the price, e.g. "$0.60 / 1M" or "starting at (iad1) $0.15 / GB". */
  priceText: string;
  /** Units included on Pro before billing. 0 = the page says none; null = unclear, so not deducted. */
  includedUnits: number | null;
  /** Why the price or included amount is what it is, with the conflicting wording where pages disagree. */
  note: string;
  source: string;
}

const PRICING = 'https://vercel.com/pricing';
const DOCS = 'https://vercel.com/docs/pricing';
const FUNCTIONS = 'https://vercel.com/docs/functions/usage-and-pricing';
const REGIONAL = 'https://vercel.com/docs/pricing/regional-pricing';

export const VERCEL_PRO_PRICES: Readonly<Record<VercelResource, VercelPrice>> = {
  function_invocations: {
    resource: 'function_invocations',
    label: 'Function invocations',
    unit: 'invocations',
    usd: 0.6,
    perUnits: 1_000_000,
    basis: 'flat',
    priceText: '$0.60 / 1M',
    includedUnits: 0,
    note: '"Pro doesn\'t include allowances for Active CPU, Provisioned Memory, or Invocations" (functions docs).',
    source: FUNCTIONS,
  },
  active_cpu: {
    resource: 'active_cpu',
    label: 'Active CPU',
    unit: 'CPU-hours',
    usd: 0.128,
    perUnits: 1,
    basis: 'starting-at-iad1',
    priceText: 'starting at (iad1) $0.128 / hour',
    includedUnits: 0,
    note: 'Varies by region, $0.128 (iad1) to $0.221 (gru1) per hour. No Pro allowance.',
    source: FUNCTIONS,
  },
  provisioned_memory: {
    resource: 'provisioned_memory',
    label: 'Provisioned Memory',
    unit: 'GB-hours',
    usd: 0.0106,
    perUnits: 1,
    basis: 'starting-at-iad1',
    priceText: 'starting at (iad1) $0.0106 / GB-hr',
    includedUnits: 0,
    note: 'Varies by region, $0.0106 (iad1) to $0.0183 (gru1) per GB-hr. No Pro allowance.',
    source: FUNCTIONS,
  },
  fast_data_transfer: {
    resource: 'fast_data_transfer',
    label: 'Fast Data Transfer',
    unit: 'GB',
    usd: 0.15,
    perUnits: 1,
    basis: 'starting-at-iad1',
    priceText: 'starting at (iad1) $0.15 / GB',
    includedUnits: null,
    note: 'Included amount on Pro is unclear: vercel.com/pricing says "1TB / month included", the pricing docs say "Flat Rate CDN". frumo does not deduct it, so this line is an upper bound. Varies by region, $0.15 to $0.35 per GB.',
    source: PRICING,
  },
  fast_origin_transfer: {
    resource: 'fast_origin_transfer',
    label: 'Fast Origin Transfer',
    unit: 'GB',
    usd: 0.06,
    perUnits: 1,
    basis: 'starting-at-iad1',
    priceText: 'starting at (iad1) $0.06 / GB',
    includedUnits: null,
    note: 'Pro included amount not stated ("Usage-based"). Varies by region, $0.06 to $0.43 per GB.',
    source: REGIONAL,
  },
  image_transformations: {
    resource: 'image_transformations',
    label: 'Image transformations',
    unit: 'transformations',
    usd: 0.05,
    perUnits: 1_000,
    basis: 'starting-at-iad1',
    priceText: 'starting at (iad1) $0.05 / 1K (range $0.05-$0.0812)',
    includedUnits: null,
    note: 'Range $0.05-$0.0812 per 1K by region; frumo uses the low end. Pro included amount not stated, so not deducted.',
    source: DOCS,
  },
  web_analytics_events: {
    resource: 'web_analytics_events',
    label: 'Web Analytics events',
    unit: 'events',
    usd: 0.03,
    perUnits: 1_000,
    basis: 'flat',
    priceText: '$0.03 / 1K',
    includedUnits: 0,
    note: 'Pro included: "None" (pricing docs). Web Analytics Plus ($10 / month) is not modelled.',
    source: DOCS,
  },
  speed_insights_events: {
    resource: 'speed_insights_events',
    label: 'Speed Insights events',
    unit: 'events',
    usd: 0.65,
    perUnits: 10_000,
    basis: 'flat',
    priceText: '$0.65 / 10K',
    includedUnits: null,
    note: 'vercel.com/pricing lists a free 10K events per team (rolling 30 days) and $0.65 / 10K with the Plus add-on ($10 / project / month, not modelled). How the free events apply is unclear, so none are deducted.',
    source: DOCS,
  },
  build_cpu_minutes: {
    resource: 'build_cpu_minutes',
    label: 'Build CPU minutes',
    unit: 'CPU-minutes',
    usd: 0.0035,
    perUnits: 1,
    basis: 'flat',
    priceText: 'starting at $0.0035 / CPU minute',
    includedUnits: null,
    note: '"For paid teams, build usage starts at $0.0035 per CPU minute" (pricing docs). vercel.com/pricing lists Basic builds at $0.007 per minute; the two are not reconciled here. Rounded up to whole minutes by Vercel.',
    source: DOCS,
  },
  edge_requests: {
    resource: 'edge_requests',
    label: 'Edge Requests',
    unit: 'requests',
    usd: null,
    perUnits: 1_000_000,
    basis: 'flat',
    priceText: 'unknown',
    includedUnits: null,
    note: 'Not priced in this prototype: the Pro rate was not pinned from the four source pages on the retrieval date.',
    source: PRICING,
  },
  additional_seats: {
    resource: 'additional_seats',
    label: 'Team seats (additional paid)',
    unit: 'seats',
    usd: 20,
    perUnits: 1,
    basis: 'flat',
    priceText: '$20 / month per additional paid seat',
    includedUnits: 0,
    note: 'Pro includes 1 paid seat; viewer seats are free. The snapshot gives total paid seats; frumo bills seats above 1. The Pro base fee is not included.',
    source: DOCS,
  },
};

/** Seats included with Pro (the first paid seat). */
export const PRO_INCLUDED_PAID_SEATS = 1;

/** The monthly Pro usage credit as stated on vercel.com/pricing. Not subtracted: what it covers is not pinned here. */
export const PRO_CREDIT_NOTE =
  'vercel.com/pricing says "Pro plans have a $20 included credit to use across resources"; frumo does not subtract it because which lines it offsets is not pinned here.';

export function isVercelResource(value: string): value is VercelResource {
  return (VERCEL_RESOURCES as readonly string[]).includes(value);
}

export interface PricedUnits {
  usd: number | null;
  /** True when the included amount is unknown and was not deducted (the cost is an upper bound). */
  includedUnknown: boolean;
}

/** List-price cost of `units` (already per 30-day month) for one resource. */
export function priceUnits(price: VercelPrice, units: number): PricedUnits {
  if (price.usd === null) return { usd: null, includedUnknown: price.includedUnits === null };
  const billable = Math.max(0, units - (price.includedUnits ?? 0));
  return { usd: round2((billable / price.perUnits) * price.usd), includedUnknown: price.includedUnits === null };
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
