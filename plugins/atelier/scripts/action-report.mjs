/**
 * action-report.mjs: what the GitHub Action says about its audits besides the
 * exit code. action.yml runs it after the audits; it writes the count outputs
 * and the job summary. It has no say in whether the job passes.
 *
 * Environment:
 *   OUT                                  the Action's report folder
 *   A11Y_CODE, UX_CODE                   the exit code of each audit in this
 *                                        run, empty when it was not selected
 *   GITHUB_OUTPUT, GITHUB_STEP_SUMMARY   the files GitHub reads after the step
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

import { isMain } from '../lib/cli.mjs';
import { readJsonFile, readTextFile } from '../lib/io.mjs';
import { formatError } from '../lib/preflight.mjs';
import { groupByImpact, mdCodeSpan } from '../skills/accessibility-design-audit/index.mjs';

/** The most bytes the job summary may take. GitHub drops one over 1 MiB. */
const SUMMARY_LIMIT = 900_000;

// count() gives failed rules, not elements: the numbers on the CLI's
// Violations line, and a total that adds the axe rules without an impact.
const AUDITS = [
  {
    id: 'a11y',
    name: 'Accessibility',
    count(raw) {
      const { critical, serious, moderate, minor, all } = groupByImpact(raw.violations);
      return { critical: critical.length, serious: serious.length, moderate: moderate.length, minor: minor.length, total: all.length };
    },
  },
  {
    id: 'ux',
    name: 'Runtime UX',
    count(raw) {
      const { critical, serious, moderate, minor } = raw.summary.rules;
      return { critical, serious, moderate, minor, total: critical + serious + moderate + minor };
    },
  },
];

/**
 * The selected audits and what each one found. One that could not run wrote
 * nothing, so whatever is in its folder is from an earlier run and stays unread.
 * @param {string} out - the report folder
 * @param {Record<string, string|undefined>} codes - exit code per audit id, empty when not selected
 * @returns {Array<{ id: string, name: string, reportPath: string, failed?: boolean,
 *   counts?: { critical: number, serious: number, moderate: number, minor: number, total: number }, report?: string }>}
 */
export function readAudits(out, codes) {
  return AUDITS.filter(({ id }) => codes[id]).map(({ id, name, count }) => {
    const reportPath = join(out, id, `${id}-report.md`);
    if (codes[id] !== '0' && codes[id] !== '1') return { id, name, reportPath };
    const raw = readJsonFile(join(out, id, `${id}-raw.json`));
    return { id, name, reportPath, failed: codes[id] === '1', counts: count(raw), report: readTextFile(reportPath) };
  });
}

/**
 * The count outputs, one name=value line each. An audit that did not finish
 * leaves its own empty, because 0 would read as a clean page.
 * @param {ReturnType<typeof readAudits>} audits
 * @returns {string}
 */
export function buildOutputs(audits) {
  const lines = [];
  for (const { id } of AUDITS) {
    const counts = audits.find((a) => a.id === id)?.counts;
    lines.push(`${id}-critical=${counts?.critical ?? ''}`, `${id}-serious=${counts?.serious ?? ''}`);
  }
  const finished = audits.filter((a) => a.counts);
  lines.push(`violations-total=${finished.length ? finished.reduce((sum, a) => sum + a.counts.total, 0) : ''}`);
  return `${lines.join('\n')}\n`;
}

/** The report in at most `max` bytes: all of it, or the lines that fit and where to find the rest. */
function fitReport({ report, reportPath }, max) {
  const text = `\n${report}`;
  if (Buffer.byteLength(text) <= max) return text;
  const note = `\nThe report was cut here to stay under GitHub's size limit for job summaries. The full report is ${mdCodeSpan(reportPath)}.\n`;
  const bytes = Buffer.from(text);
  const end = bytes.lastIndexOf('\n', Math.max(0, max - Buffer.byteLength(note) - 1));
  return bytes.toString('utf8', 0, end + 1) + note;
}

/**
 * The job summary: a table of counts and results, then the reports of the
 * audits that finished. Long reports share the room and are cut at a line end.
 * @param {ReturnType<typeof readAudits>} audits
 * @returns {string}
 */
export function buildSummary(audits) {
  const table = ['| Audit | Critical | Serious | Moderate | Minor | Result |', '|---|---|---|---|---|---|'];
  for (const { name, counts: c, failed } of audits) {
    table.push(c
      ? `| ${name} | ${c.critical} | ${c.serious} | ${c.moderate} | ${c.minor} | ${failed ? 'failed' : 'passed'} |`
      : `| ${name} | | | | | could not run, see the step log |`);
  }
  const head = `${table.join('\n')}\n`;

  const reports = audits.filter((a) => a.counts);
  const parts = new Map();
  let left = SUMMARY_LIMIT - Buffer.byteLength(head);
  // Shortest first: the room it does not need goes to the longer ones.
  const bySize = reports.toSorted((a, b) => Buffer.byteLength(a.report) - Buffer.byteLength(b.report));
  bySize.forEach((audit, i) => {
    const part = fitReport(audit, Math.floor(left / (bySize.length - i)));
    left -= Buffer.byteLength(part);
    parts.set(audit, part);
  });
  return head + reports.map((a) => parts.get(a)).join('');
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ stderr?: { write(s: string): unknown } }} [io]
 * @returns {number} 0, or 2 when a report could not be read or a result not written.
 */
export function main(env = process.env, { stderr = process.stderr } = {}) {
  try {
    const audits = readAudits(env.OUT, { a11y: env.A11Y_CODE, ux: env.UX_CODE });
    appendFileSync(env.GITHUB_OUTPUT, buildOutputs(audits));
    appendFileSync(env.GITHUB_STEP_SUMMARY, buildSummary(audits));
    return 0;
  } catch (err) {
    stderr.write(`${formatError(err)}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = main();
