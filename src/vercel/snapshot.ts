/**
 * The `frumo vercel` snapshot (schema "frumo.vercel-snapshot/v0"): boring JSON that a person fills
 * in from their Vercel Usage page, or the bundled fictional demo. There is no live collector.
 *
 * The parser copies only the fields listed here; anything else in the input is dropped.
 */
import { Issues, isRecord } from '../util/validate.js';
import { VERCEL_PRO_PRICES, isVercelResource } from './pricing.js';

export const VERCEL_SNAPSHOT_SCHEMA = 'frumo.vercel-snapshot/v0';

export interface VercelUsageLine {
  /** One of VERCEL_RESOURCES, or any other name (priced as unknown). */
  resource: string;
  /** Usage over `period.days`. */
  units: number;
  /** Unit label; must match the price list's unit for known resources. */
  unit: string;
  project: string | null;
  /** Route or path pattern this usage came from, when known (e.g. "/_next/static/*"). */
  path: string | null;
  /** For image transformations: distinct output variants (source × width × quality) actually needed. */
  variants: number | null;
}

export interface VercelSnapshot {
  schema: typeof VERCEL_SNAPSHOT_SCHEMA;
  source: { fictional: boolean; label: string | null };
  team: { name: string };
  plan: 'pro';
  region: string;
  period: { days: number; start: string | null; end: string | null };
  /** Total paid (developer) seats; viewer seats are free and not counted. */
  seats: { paid: number };
  usage: VercelUsageLine[];
}

export function parseVercelSnapshot(input: unknown, what: string): VercelSnapshot {
  const issues = new Issues();
  const root = issues.record(input, '');
  if (!root) issues.throwIfAny(what);
  const r = root as Record<string, unknown>;
  if (r.schema !== VERCEL_SNAPSHOT_SCHEMA) issues.add('schema', `expected "${VERCEL_SNAPSHOT_SCHEMA}", got ${JSON.stringify(r.schema)}`);

  const src = issues.optionalRecord(r.source, 'source');
  const team = issues.record(r.team, 'team');
  const teamName = team ? issues.string(team.name, 'team.name', 200) : null;
  if (r.plan !== 'pro') issues.add('plan', 'only "pro" is supported in this prototype');
  const region = issues.string(r.region ?? 'iad1', 'region', 20);
  const period = issues.record(r.period, 'period');
  const days = period ? issues.numberInRange(period.days, 'period.days', 1, 366) : null;
  const seats = issues.record(r.seats, 'seats');
  const paid = seats ? issues.numberInRange(seats.paid, 'seats.paid', 0, 100_000) : null;
  if (paid !== null && !Number.isInteger(paid)) issues.add('seats.paid', 'expected a whole number');

  const usage: VercelUsageLine[] = [];
  const rows = issues.array(r.usage, 'usage', 10_000) ?? [];
  rows.forEach((row, i) => {
    const p = `usage[${i}]`;
    if (!isRecord(row)) {
      issues.add(p, 'expected an object');
      return;
    }
    const resource = issues.string(row.resource, `${p}.resource`, 100);
    const units = issues.count(row.units, `${p}.units`);
    const unit = issues.string(row.unit, `${p}.unit`, 50);
    const project = issues.nullableString(row.project, `${p}.project`, 200);
    const path = issues.nullableString(row.path, `${p}.path`, 500);
    const variants = issues.nullableCount(row.variants, `${p}.variants`);
    if (resource === 'additional_seats') issues.add(`${p}.resource`, 'give paid seats in "seats.paid", not as a usage line');
    if (resource !== null && unit !== null && isVercelResource(resource) && VERCEL_PRO_PRICES[resource].unit.toLowerCase() !== unit.toLowerCase()) {
      issues.add(`${p}.unit`, `${resource} must be in "${VERCEL_PRO_PRICES[resource].unit}", got "${unit}"`);
    }
    if (resource !== null && units !== null && unit !== null) usage.push({ resource, units, unit, project, path, variants });
  });

  issues.throwIfAny(what);
  return {
    schema: VERCEL_SNAPSHOT_SCHEMA,
    source: { fictional: src?.fictional === true, label: typeof src?.label === 'string' ? src.label.slice(0, 200) : null },
    team: { name: teamName ?? '' },
    plan: 'pro',
    region: region ?? 'iad1',
    period: {
      days: days ?? 30,
      start: typeof period?.start === 'string' ? period.start.slice(0, 40) : null,
      end: typeof period?.end === 'string' ? period.end.slice(0, 40) : null,
    },
    seats: { paid: paid ?? 0 },
    usage,
  };
}
