#!/usr/bin/env node
// Compares a frumo report (schema frumo.report/v1) to a monthly budget, for the
// "Frumo PostHog bill check" GitHub Action. Dependency-free; Node 18+.
//
// Usage: node check.mjs <report.json>
// Settings come from the environment (set by action.yml from the action inputs):
//   BILL_CHECK_BUDGET_USD            required, positive number
//   BILL_CHECK_WARN_AT_PERCENT       default 80, 1-100
//   BILL_CHECK_FAIL_ON_OVER_BUDGET   default true
//   BILL_CHECK_FAIL_ON_UNKNOWN       default true
// Writes a Markdown summary to $GITHUB_STEP_SUMMARY (stdout when unset) and the outputs
// total-usd, budget-usd, status and scope to $GITHUB_OUTPUT. Exit codes: 0 done, 1 over budget
// with fail-on-over-budget or unknown with fail-on-unknown, 2 bad settings.
// This script never reads or prints the PostHog key.

import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REPORT_SCHEMA = 'frumo.report/v1';
export const SOURCE_PROJECTED = 'PostHog projected';
export const SOURCE_ESTIMATE = 'Frumo estimate from list prices';
export const SOURCE_ESTIMATE_PROJECT = 'Frumo estimate from list prices, this project only';

export class ConfigError extends Error {}

/** Parses a positive dollar amount. Throws ConfigError for empty, NaN, zero or negative values. */
export function parseBudget(raw) {
  const text = String(raw ?? '').trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(text)) throw new ConfigError('budget-usd must be a positive number, e.g. 1500.');
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) throw new ConfigError('budget-usd must be a positive number, e.g. 1500.');
  return value;
}

/** Parses warn-at-percent (default 80). Must be from 1 to 100. */
export function parseWarnPercent(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return 80;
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
  const projected = report.billingApi?.projectedTotalUsd;
  if (typeof projected === 'number' && Number.isFinite(projected)) return { usd: projected, source: SOURCE_PROJECTED, scope: 'org' };
  const estimate = report.costs?.totalUsd;
  if (typeof estimate === 'number' && Number.isFinite(estimate)) {
    return report.input?.scope === 'organization'
      ? { usd: estimate, source: SOURCE_ESTIMATE, scope: 'org' }
      : { usd: estimate, source: SOURCE_ESTIMATE_PROJECT, scope: 'project' };
  }
  return null;
}

/** The sentence used in the summary and the ::warning:: when the total covers one project only. */
export function projectScopeNote(report) {
  const id = report?.input?.projectId;
  const which = typeof id === 'string' || typeof id === 'number' ? `project ${id}` : 'this project';
  return `This figure covers ${which} only, because the key has no billing:read scope. Your organisation's PostHog bill may be higher.`;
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

export function usd(value) {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Escapes text from the report so it renders as plain text in Markdown (and in a table cell). */
export function escapeMarkdown(text) {
  return String(text)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_[\]<>|#!~&$]/g, (ch) => `\\${ch}`);
}

const STATUS_LINE = {
  ok: '✅ **OK**: under the warning level.',
  warn: '⚠️ **Warning**: close to the budget.',
  over: '❌ **Over budget**.',
  unknown: '❔ **Unknown**: no usable frumo report, so the bill could not be checked.',
};

/** Markdown for the job summary. */
export function renderSummary({ status, total, budgetUsd, warnPercent, report, reason }) {
  const lines = ['## Frumo PostHog bill check', '', `Status: ${STATUS_LINE[status]}`, ''];
  if (total) {
    const pct = (total.usd / budgetUsd) * 100;
    lines.push(`- **Monthly total:** ${usd(total.usd)} (${total.source})`);
    lines.push(`- **Budget:** ${usd(budgetUsd)} (warning at ${warnPercent}%)`);
    lines.push(`- **Share of budget:** ${pct.toFixed(1)}%`);
    if (total.scope === 'project') lines.push(`- **Project only:** ${escapeMarkdown(projectScopeNote(report))}`);
  } else {
    lines.push(`- **Budget:** ${usd(budgetUsd)} (warning at ${warnPercent}%)`);
    if (reason) lines.push(`- **Why unknown:** ${escapeMarkdown(reason)}`);
  }
  if (isReport(report)) {
    if (report.input?.fictional === true) lines.push('- **Data:** fictional demo data, not a real PostHog account');
    const noRegret = report.savings?.noRegretUsd;
    if (typeof noRegret === 'number' && Number.isFinite(noRegret) && noRegret > 0) {
      lines.push(`- **No-regret savings frumo found:** ${usd(noRegret)} per month`);
    }
    const drivers = topDrivers(report, 3);
    if (drivers.length > 0) {
      lines.push('', '### Top cost drivers', '', '| # | Driver | Monthly cost |', '|---|---|---:|');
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
  let budgetUsd, warnPercent, failOnOver, failOnUnknown;
  try {
    budgetUsd = parseBudget(env.BILL_CHECK_BUDGET_USD);
    warnPercent = parseWarnPercent(env.BILL_CHECK_WARN_AT_PERCENT);
    failOnOver = parseBool(env.BILL_CHECK_FAIL_ON_OVER_BUDGET);
    failOnUnknown = parseBool(env.BILL_CHECK_FAIL_ON_UNKNOWN, 'fail-on-unknown');
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    command('error', error.message);
    return 2;
  }

  const { report, reason } = readReport(argv[0]);
  const total = pickTotal(report);
  const status = classify(total?.usd, budgetUsd, warnPercent);
  const summary = renderSummary({ status, total, budgetUsd, warnPercent, report, reason });

  if (env.GITHUB_STEP_SUMMARY) append(env.GITHUB_STEP_SUMMARY, summary);
  else io.stdout(summary);

  const outputs = formatOutputs({
    'total-usd': total ? total.usd.toFixed(2) : '',
    'budget-usd': String(budgetUsd),
    status,
    scope: total ? total.scope : '',
  });
  if (env.GITHUB_OUTPUT) append(env.GITHUB_OUTPUT, outputs);
  else io.stderr(outputs);

  const share = total ? `${((total.usd / budgetUsd) * 100).toFixed(1)}% of ${usd(budgetUsd)}` : '';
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
