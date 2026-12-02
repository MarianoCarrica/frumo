/** Terminal and JSON reports for `frumo vercel`. No waitlist line, no links other than the price sources. */
import { clip, count, pct, usd } from '../report/format.js';
import { padEnd, padStart, paint, wrapText } from '../report/terminal.js';
import type { VercelAuditResult } from './analysis.js';

export interface VercelTerminalOptions {
  color: boolean;
  width?: number;
}

function volume(units: number, unit: string): string {
  const n = units >= 10_000 ? count(units) : units >= 100 ? Math.round(units).toLocaleString('en-US') : Number(units.toFixed(1)).toString();
  return `${n} ${unit}`;
}

export function renderVercelTerminal(result: VercelAuditResult, options: VercelTerminalOptions): string {
  const p = paint(options.color);
  const width = Math.max(72, Math.min(options.width ?? 100, 120));
  const out: string[] = [];
  const h = (title: string, note = ''): void => {
    out.push('', `${p.bold(title)}${note ? `  ${p.dim(note)}` : ''}`);
  };
  const bullet = (text: string, mark: string): void => {
    wrapText(text, width - 4, '').forEach((l, i) => out.push(`  ${i === 0 ? mark : ' '} ${l}`));
  };

  out.push(`${p.bold('frumo')} ${result.tool.version} ${p.dim('· Vercel bill audit (prototype) · unofficial, not affiliated with Vercel Inc.')}`);
  out.push('');
  const i = result.input;
  const source = i.sourceKind === 'demo' ? `Demo snapshot: ${i.label ?? 'fictional team'}` : `Snapshot file${i.label ? `: ${i.label}` : ''}`;
  out.push(`  ${p.dim('Data    ')} ${source} · team "${i.team}" · Pro · ${i.paidSeats} paid seats · last ${i.periodDays} days → per 30-day month`);
  out.push(`  ${p.dim('Pricing ')} Vercel Pro public list prices, retrieved ${result.pricing.retrieved}; "starting at" ${result.pricing.priceRegion} where regional`);

  h('ESTIMATED MONTHLY RUN RATE', 'list prices, not your invoice');
  out.push(p.dim(`  ${padEnd('Resource', 30)}${padStart('Usage/mo', 24)}  ${padEnd('Price', 52)}${padStart('Cost/mo', 10)}`));
  for (const r of result.resources) {
    const cost = r.usd === null ? p.yellow('unknown') : `${usd(r.usd)}${r.includedUnknown && r.usd > 0 ? '*' : ''}`;
    out.push(`  ${padEnd(clip(r.label, 29), 30)}${padStart(volume(r.unitsPerMonth, r.unit), 24)}  ${padEnd(clip(r.priceText, 51), 52)}${padStart(cost, 10)}`);
  }
  out.push(`  ${padEnd(p.bold('Total (priced lines)'), 108)}${padStart(p.bold(usd(result.total.usd)), 10)}`);
  if (result.total.upperBound) out.push(p.dim('  * included amount unclear on the price pages, not deducted: an upper bound'));
  if (result.total.unknownResources.length > 0) out.push(p.dim(`  Not in the total (price unknown): ${result.total.unknownResources.join(', ')}`));

  if (result.drivers.length > 0) {
    h('TOP COST DRIVERS');
    out.push(p.dim(`  ${padEnd('#', 4)}${padEnd('Project · resource · path', 60)}${padStart('Cost/mo', 12)}${padStart('Share', 8)}`));
    for (const d of result.drivers) {
      out.push(`  ${padEnd(String(d.rank), 4)}${padEnd(clip(d.title, 58), 60)}${padStart(usd(d.usd), 12)}${padStart(pct(d.share), 8)}`);
    }
  }

  h('NO-REGRET SAVINGS', `${usd(result.savingsTotalUsd)}/mo if all applied`);
  if (result.savings.length === 0) out.push('  None the snapshot can back with numbers.');
  result.savings.forEach((s, idx) => {
    out.push('', `  ${p.bold(`${idx + 1}. ${s.title}`)}`, `     ${p.green(p.bold(`−${usd(s.savingUsd)}/mo`))}  ${p.green(s.kind)}  ${p.dim(`[${s.id}]`)}`);
    const field = (label: string, text: string): void => {
      const lines = wrapText(text, width, '               ');
      out.push(`     ${p.dim(padEnd(label, 10))}${(lines[0] ?? '').trimStart()}`, ...lines.slice(1));
    };
    field('Evidence', s.evidence);
    field('Assumes', s.assumption);
    for (const step of s.steps) field('Step', step);
    if (s.snippet) {
      out.push(`     ${p.dim(`── ${s.snippet.title} ──`)}`);
      for (const line of s.snippet.code.split('\n')) out.push(`     ${p.cyan(line)}`);
    }
  });

  if (result.findings.length > 0) {
    h('ALSO NOTICED');
    for (const f of result.findings) bullet(f, '-');
  }
  h('NOTES');
  for (const n of result.notes) bullet(n, '-');
  out.push(`  ${p.dim(`Sources: ${result.pricing.sources.join(' , ')}`)}`);
  out.push('');
  out.push(...wrapText(result.disclaimer, width, '').map((l) => p.dim(l)));
  return `${out.join('\n')}\n`;
}

/** Machine-readable report (schema "frumo.vercel.report/v0"). Never contains a waitlist link. */
export function renderVercelJson(result: VercelAuditResult): string {
  return `${JSON.stringify(result, (_key, value: unknown) => (typeof value === 'number' && !Number.isFinite(value) ? null : value), 2)}\n`;
}
