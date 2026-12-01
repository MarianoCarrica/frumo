#!/usr/bin/env node
// Compares a frumo report (schema frumo.report/v1) to a monthly budget, for the
// "Frumo PostHog bill check" GitHub Action. Dependency-free; Node 18+.
//
// Node 18 compatibility is enforced by the Node 18 API rule in test/repo-rules.test.ts, which
// also scans this file.
//
// Usage:
//   node check.mjs --validate     checks the settings below and exits 2 on a bad value (run.sh
//                                 calls this before frumo-cli is downloaded)
//   node check.mjs <report.json>  runs the check
// Settings come from the environment (set by action.yml from the action inputs):
//   BILL_CHECK_BUDGET_USD            required, positive number
//   BILL_CHECK_WARN_AT_PERCENT       default DEFAULT_WARN_PERCENT (80), 1-100
//   BILL_CHECK_FAIL_ON_OVER_BUDGET   default true
//   BILL_CHECK_FAIL_ON_UNKNOWN       default true
//   BILL_CHECK_FRUMO_EXIT            set by run.sh: frumo-cli's exit code (non-zero means unknown)
// Writes a Markdown summary to $GITHUB_STEP_SUMMARY (stdout when unset) and the outputs
// total-usd, budget-usd, status, scope and partial to $GITHUB_OUTPUT. Exit codes: 0 done,
// 1 over budget with fail-on-over-budget or unknown with fail-on-unknown, 2 bad settings.
// This script never reads or prints the PostHog key.

import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REPORT_SCHEMA = 'frumo.report/v1';

/**
 * The frumo-cli version the action runs by default (action.yml's frumo-version default must equal
 * it; test/bill-check.test.ts checks). Pinned to the release published on npm, not to package.json:
 * package.json can be ahead of npm between a version bump and its release, and npx can only run a
 * version that is already published. Raise it after a release, once check.mjs reads that report.
 */
export const SUPPORTED_FRUMO_VERSION = '0.2.0';

/** warn-at-percent when the input is empty. The only place this default is set. */
export const DEFAULT_WARN_PERCENT = 80;

/** What each kind of total means: they cover different periods. */
export const PERIOD_PROJECTED = "PostHog's projection for your current billing period";
export const PERIOD_RUN_RATE = '30-day run rate: recent usage scaled to 30 days and priced at list prices';
export const SOURCE_PROJECTED = 'PostHog projected';
export const SOURCE_ESTIMATE = 'Frumo estimate from list prices';
export const SOURCE_ESTIMATE_PROJECT = 'Frumo estimate from list prices, this project only';

export class ConfigError extends Error {}

/**
 * Parses a positive dollar amount. A dot is the decimal mark; commas are accepted only as
 * thousands separators (1,500 or 1,500.00), so a decimal comma such as 1500,00 is refused rather
 * than read 100 times too large. At most 2 decimals (whole cents), so the budget compared is the
 * budget shown. Throws ConfigError for empty, NaN, zero or negative values.
 */
export function parseBudget(raw) {
  const text = String(raw ?? '').trim().replace(/^\$/, '');
  if (text.includes(',') && !/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(text)) {
    throw new ConfigError('budget-usd must use a dot for decimals (1500.00); commas are only allowed as thousands separators (1,500 or 1,500.00).');
  }
  const plain = text.replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(plain)) throw new ConfigError('budget-usd must be a positive number, e.g. 1500.');
  if (/\.\d{3,}$/.test(plain)) throw new ConfigError('budget-usd must be a positive number with at most 2 decimals, e.g. 1500.50.');
  const value = Number(plain);
  if (!Number.isFinite(value) || value <= 0) throw new ConfigError('budget-usd must be a positive number, e.g. 1500.');
  return value;
}

/** Parses warn-at-percent (default DEFAULT_WARN_PERCENT). Must be from 1 to 100. */
export function parseWarnPercent(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return DEFAULT_WARN_PERCENT;
  const value = /^\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
  if (!Number.isFinite(value) || value < 1 || value > 100) throw new ConfigError('warn-at-percent must be a number from 1 to 100.');
  return value;
}

/** Parses a true/false input such as fail-on-over-budget (default true). */
export function parseBool(raw, name = 'fail-on-over-budget') {
  const text = String(raw ?? '').trim().toLowerCase();
  if (text === '' || text === 'true') return true;
  if (text === 'false') return false;
  throw new ConfigError(`${name} must be true or false.`);
}

/** Parses every setting from the environment. Throws ConfigError on the first bad value. */
export function parseSettings(env) {
  return {
    budgetUsd: parseBudget(env.BILL_CHECK_BUDGET_USD),
    warnPercent: parseWarnPercent(env.BILL_CHECK_WARN_AT_PERCENT),
    failOnOver: parseBool(env.BILL_CHECK_FAIL_ON_OVER_BUDGET),
    failOnUnknown: parseBool(env.BILL_CHECK_FAIL_ON_UNKNOWN, 'fail-on-unknown'),
  };
}

function isReport(report) {
  return report !== null && typeof report === 'object' && report.schema === REPORT_SCHEMA;
}

/**
 * The monthly total to compare: PostHog's own projection when the report has one,
 * otherwise frumo's estimate from list prices. Null when the report has neither.
 *
 * scope says what the number covers: 'org' for PostHog's projection (the organisation's bill)
 * or an estimate built from organisation usage; 'project' for an estimate of the audited
 * project only, which is what frumo produces when the key has no billing:read
 * (report.input.scope === 'project'). The organisation's bill may then be higher.
 */
export function pickTotal(report) {
  if (!isReport(report)) return null;
  // Rounded to whole cents once, here: the status, the summary and the outputs all use this value.
  const projected = report.billingApi?.projectedTotalUsd;
  if (typeof projected === 'number' && Number.isFinite(projected)) return { usd: cents(projected), source: SOURCE_PROJECTED, scope: 'org', period: PERIOD_PROJECTED };
  const estimate = report.costs?.totalUsd;
  if (typeof estimate === 'number' && Number.isFinite(estimate)) {
    return report.input?.scope === 'organization'
      ? { usd: cents(estimate), source: SOURCE_ESTIMATE, scope: 'org', period: PERIOD_RUN_RATE }
      : { usd: cents(estimate), source: SOURCE_ESTIMATE_PROJECT, scope: 'project', period: PERIOD_RUN_RATE };
  }
  return null;
}

/**
 * Meters whose unknown usage frumo shows as "unknown" in its own bill (CORE_METERS in
 * src/report/format.ts; test/bill-check.test.ts checks the two agree).
 */
export const CORE_METERS = new Set(['events', 'identifiedEvents', 'recordings', 'flagRequests']);

/**
 * The core meters frumo measures in project scope (no organisation usage): CORE_METERS that
 * deriveProjectUsage in src/analysis/context.ts fills from HogQL. The other core meter,
 * flagRequests, is never queried in project scope, so its null usage there means "not measured",
 * not "a product left out" (test/bill-check.test.ts checks this set against both sources).
 */
export const PROJECT_SCOPE_CORE_METERS = new Set(['events', 'identifiedEvents', 'recordings']);

/**
 * Cost lines frumo could not price and would itself show as missing (the visibleBillLines rule
 * in src/report/format.ts): a line with usage whose price is unverified, or a core meter whose
 * usage is unknown. In project scope, meters frumo never queries there are not counted. These
 * lines count as $0 in costs.totalUsd, so an estimate with them is a lower bound. Empty when the
 * total is PostHog's projection, which does not depend on frumo's cost lines.
 */
export function missingLines(report, total) {
  if (!isReport(report) || !total || total.source === SOURCE_PROJECTED) return [];
  const lines = Array.isArray(report.costs?.lines) ? report.costs.lines : [];
  const projectScope = report.input?.scope !== 'organization';
  const counts = (l) => {
    if (!l || (l.missing !== 'usage-unknown' && l.missing !== 'price-unverified')) return false;
    if (typeof l.units === 'number' && l.units > 0) return true;
    return l.missing === 'usage-unknown' && (projectScope ? PROJECT_SCOPE_CORE_METERS : CORE_METERS).has(l.usageKey);
  };
  return lines
    .filter(counts)
    .map((l) => ({ label: typeof l.label === 'string' && l.label !== '' ? l.label : String(l.product ?? 'unknown product'), missing: l.missing }));
}

/** The sentence used in the summary and the ::warning:: when some products have no cost. */
export function partialNote(missing) {
  const names = missing.map((m) => `${m.label} (${m.missing === 'usage-unknown' ? 'usage unknown' : 'price unverified'})`).join(', ');
  return `The estimate leaves out ${missing.length} product${missing.length === 1 ? '' : 's'} frumo could not price, counted as $0: ${names}. The real bill may be higher.`;
}

/**
 * The status for a total. Same as classify(), except that a partial estimate (some products
 * counted as $0) is never ok or warn: it is unknown, unless the known part alone is already over.
 */
export function statusFor(total, budgetUsd, warnPercent, partial) {
  // total.usd is already in whole cents (pickTotal), so "$1,000.00 of $1,000.00" is never "over".
  const status = classify(total?.usd, budgetUsd, warnPercent);
  return partial && status !== 'over' ? 'unknown' : status;
}

/** The sentence used in the summary and the ::warning:: when the total covers one project only. */
export function projectScopeNote(report) {
  const id = report?.input?.projectId;
  const which = typeof id === 'string' || typeof id === 'number' ? `project ${id}` : 'this project';
  return `This figure covers ${which} only, because frumo could not read the organisation's billing usage (the key has no billing:read scope, or PostHog's billing API failed), and leaves out feature flag requests and mobile recordings, which frumo cannot measure without it. Your organisation's PostHog bill may be higher.`;
}

/**
 * ok below warn%, warn from warn% up to and including the budget, over above the budget,
 * unknown without a number. Compared as total*100 vs warn*budget to avoid float drift.
 */
export function classify(totalUsd, budgetUsd, warnPercent) {
  if (typeof totalUsd !== 'number' || !Number.isFinite(totalUsd)) return 'unknown';
  if (totalUsd > budgetUsd) return 'over';
  if (totalUsd * 100 >= warnPercent * budgetUsd) return 'warn';
  return 'ok';
}

/** Up to n drivers with a known cost, most expensive first. */
export function topDrivers(report, n = 3) {
  const drivers = Array.isArray(report?.drivers) ? report.drivers : [];
  return drivers
    .filter((d) => d && typeof d.title === 'string' && typeof d.costUsd === 'number' && Number.isFinite(d.costUsd))
    .map((d, i) => ({ d, i }))
    .sort((a, b) => b.d.costUsd - a.d.costUsd || a.i - b.i)
    .slice(0, n)
    .map(({ d }) => ({ title: d.title, costUsd: d.costUsd }));
}

/** Rounds to whole cents, as every figure in the summary and outputs is shown. */
export function cents(value) {
  return Number(value.toFixed(2));
}

/** "62.7%": the total as a share of the budget, formatted once for the summary and the messages. */
export function sharePercent(totalUsd, budgetUsd) {
  return `${((totalUsd / budgetUsd) * 100).toFixed(1)}%`;
}

export function usd(value) {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const ZWJ = '\u200D';

/**
 * Escapes text from the report so it renders as plain text in Markdown (and in a table cell).
 * Also stops GitHub's autolinking of URL-like text (http://..., www...., name@host): report
 * strings such as driver titles can come from event properties anyone with the public project
 * token can set, so they must never become clickable links. A zero-width joiner after every
 * "://", every "www." (wherever it starts: GitHub also links www. after "_" or other punctuation)
 * and every "@" breaks the autolink and is invisible when read.
 */
export function escapeMarkdown(text) {
  return String(text)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_[\]<>|#!~&$]/g, (ch) => `\\${ch}`)
    // Block-level Markdown at the start of a line: a list item ("- ", "+ ", "1. ", "1) ") or a
    // setext underline ("==="). Escaping the first character keeps it plain text.
    .replace(/^(\s*)([-+=])/, '$1\\$2')
    .replace(/^(\s*\d+)([.)])/, '$1\\$2')
    .replace(/:\/\//g, `://${ZWJ}`)
    .replace(/www\./gi, (m) => `${m}${ZWJ}`)
    .replace(/@/g, `@${ZWJ}`);
}

const STATUS_LINE = {
  ok: '✅ **OK**: under the warning level.',
  warn: '⚠️ **Warning**: close to the budget.',
  over: '❌ **Over budget**.',
  unknown: '❔ **Unknown**: the bill could not be checked.',
};

/** Markdown for the job summary. */
export function renderSummary({ status, total, budgetUsd, warnPercent, report, reason, missing = [] }) {
  const lines = ['## Frumo PostHog bill check', '', `Status: ${STATUS_LINE[status]}`, ''];
  if (total) {
    lines.push(`- **${missing.length > 0 ? 'Known part of the total' : 'Total checked'}:** ${usd(total.usd)} (${total.source})`);
    lines.push(`- **What it covers:** ${total.period}. It is compared to your monthly budget, so it can differ from a calendar month or your invoice.`);
    lines.push(`- **Budget:** ${usd(budgetUsd)} (warning at ${warnPercent}%)`);
    lines.push(`- **Share of budget:** ${sharePercent(total.usd, budgetUsd)}`);
    if (total.scope === 'project') lines.push(`- **Project only:** ${escapeMarkdown(projectScopeNote(report))}`);
    if (missing.length > 0) lines.push(`- **Partial estimate:** ${escapeMarkdown(partialNote(missing))}`);
    if (status === 'unknown' && reason) lines.push(`- **Why unknown:** ${escapeMarkdown(reason)}`);
  } else {
    lines.push(`- **Budget:** ${usd(budgetUsd)} (warning at ${warnPercent}%)`);
    if (reason) lines.push(`- **Why unknown:** ${escapeMarkdown(reason)}`);
  }
  if (isReport(report)) {
    if (report.input?.fictional === true) lines.push('- **Data:** fictional demo data, not a real PostHog account');
    const noRegret = report.savings?.noRegretUsd;
    if (typeof noRegret === 'number' && Number.isFinite(noRegret) && noRegret > 0) {
      lines.push(`- **No-regret savings frumo found:** ${usd(noRegret)} per 30 days`);
    }
    const drivers = topDrivers(report, 3);
    if (drivers.length > 0) {
      lines.push('', '### Top cost drivers', '', '| # | Driver | Cost per 30 days |', '|---|---|---:|');
      drivers.forEach((d, i) => lines.push(`| ${i + 1} | ${escapeMarkdown(d.title)} | ${usd(d.costUsd)} |`));
    }
    if (typeof report.disclaimer === 'string' && report.disclaimer.trim() !== '') {
      lines.push('', escapeMarkdown(report.disclaimer));
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/** Lines for $GITHUB_OUTPUT (name=value). Values never contain newlines. */
export function formatOutputs(outputs) {
  return Object.entries(outputs)
    .map(([name, value]) => {
      const text = String(value ?? '');
      if (/[\r\n]/.test(text)) throw new Error(`output ${name} contains a newline`);
      return `${name}=${text}\n`;
    })
    .join('');
}

/** Escapes a workflow-command message (`::warning::...`) the way the runner expects. */
export function escapeCommand(text) {
  return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** frumo-cli's exit code for a UsageError (bad option or host). The source of truth is src/cli.ts; test/bill-check.test.ts checks the two agree. */
export const FRUMO_USAGE_ERROR_EXIT = 2;

/** Why the bill is unknown when npx or frumo-cli exited non-zero (other than a usage error). */
export function frumoFailureReason(code) {
  if (code === '127') return 'npx could not be run (exit 127); check that Node.js and npm are installed on the runner';
  const shown = /^\d{1,3}$/.test(code) ? code : '(not a number)';
  return `npx or frumo-cli exited with code ${shown}; see the messages above (the npm download, the PostHog API, the key's scopes or the project ID)`;
}

function readReport(path) {
  if (!path) return { report: null, reason: 'no report path given' };
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { report: null, reason: 'the report file could not be read' };
  }
  if (text.trim() === '') return { report: null, reason: 'frumo wrote an empty report (see its message in the log)' };
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return { report: null, reason: 'the report is not valid JSON' };
  }
  if (!isReport(report)) return { report: null, reason: `the report is not ${REPORT_SCHEMA}` };
  return { report, reason: 'the report has no monthly total' };
}

/**
 * Runs the check. Returns the exit code instead of exiting, so tests can call it.
 * io: { argv, env, stdout(text), stderr(text), append(path, text) }
 */
export function run(io) {
  const { argv, env } = io;
  const append = io.append ?? ((path, text) => appendFileSync(path, text, 'utf8'));
  const command = (kind, message) => io.stdout(`::${kind} title=Frumo bill check::${escapeCommand(message)}\n`);
  let settings;
  try {
    settings = parseSettings(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    command('error', error.message);
    return 2;
  }
  if (argv[0] === '--validate') return 0;
  const { budgetUsd, warnPercent, failOnOver, failOnUnknown } = settings;

  const frumoExit = String(env.BILL_CHECK_FRUMO_EXIT ?? '').trim();
  // frumo-cli exits 2 for a UsageError (src/cli.ts), such as a host its normalizeHost refuses: a
  // setup error, like a bad input, so it stops the run whatever fail-on-unknown says.
  if (frumoExit === String(FRUMO_USAGE_ERROR_EXIT)) {
    command('error', 'frumo-cli refused its settings (exit 2, a usage error; see its message above). Fix the action inputs, for example the host. This is a setup error, so it fails the run even with fail-on-unknown: false.');
    return 2;
  }
  const frumoFailed = frumoExit !== '' && frumoExit !== '0';
  const read = frumoFailed ? { report: null, reason: frumoFailureReason(frumoExit) } : readReport(argv[0]);
  const { report } = read;
  const total = pickTotal(report);
  const missing = missingLines(report, total);
  const partial = missing.length > 0;
  const status = statusFor(total, budgetUsd, warnPercent, partial);
  const reason = total && partial ? `some products have no cost, and the known part (${usd(total.usd)}) is not over budget on its own` : read.reason;
  const summary = renderSummary({ status, total, budgetUsd, warnPercent, report, reason, missing });

  if (env.GITHUB_STEP_SUMMARY) append(env.GITHUB_STEP_SUMMARY, summary);
  else io.stdout(summary);

  const outputs = formatOutputs({
    'total-usd': total ? total.usd.toFixed(2) : '',
    'budget-usd': budgetUsd.toFixed(2),
    status,
    scope: total ? total.scope : '',
    partial: partial ? 'true' : 'false',
  });
  if (env.GITHUB_OUTPUT) append(env.GITHUB_OUTPUT, outputs);
  else io.stderr(outputs);

  const share = total ? `${sharePercent(total.usd, budgetUsd)} of ${usd(budgetUsd)}` : '';
  if (status === 'warn') {
    command('warning', `PostHog bill is at ${share} (${usd(total.usd)}, ${total.source}).`);
  } else if (status === 'over') {
    command('error', `PostHog bill is over budget: ${usd(total.usd)} is ${share} (${total.source}).`);
  } else if (status === 'unknown') {
    command(failOnUnknown ? 'error' : 'warning', `Bill unknown: ${reason}.`);
  } else {
    io.stdout(`Frumo bill check: ok, ${usd(total.usd)} is ${share} (${total.source}).\n`);
  }
  if (total?.scope === 'project') command('warning', projectScopeNote(report));
  if (partial) command('warning', partialNote(missing));

  if (status === 'over' && failOnOver) return 1;
  if (status === 'unknown' && failOnUnknown) return 1;
  return 0;
}

/** True when Node was started on this file, also through a symlinked path (same check as src/cli.ts). */
function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = run({
    argv: process.argv.slice(2),
    env: process.env,
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  });
}
