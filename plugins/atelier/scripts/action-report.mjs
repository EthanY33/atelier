/**
 * action-report.mjs: what the GitHub Action says about its audits besides the
 * exit code. action.yml runs it after the audits; it writes the count outputs
 * and the job summary, and prints the annotations. It has no say in whether
 * the job passes.
 *
 * Environment:
 *   OUT, TARGET, ROOT, FAIL_ON,          the Action's inputs of those names
 *   BASELINE, ANNOTATIONS
 *   A11Y_CODE, UX_CODE                   the exit code of each audit in this
 *                                        run, empty when it was not selected
 *   GITHUB_OUTPUT, GITHUB_STEP_SUMMARY   the files GitHub reads after the step
 *   GITHUB_WORKSPACE                     the folder annotation paths start from
 */
import { appendFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openBaseline } from '../lib/baseline.mjs';
import { isMain } from '../lib/cli.mjs';
import { DEFAULT_FAIL_ON, failingSeverities } from '../lib/gate.mjs';
import { readJsonFile, readTextFile } from '../lib/io.mjs';
import { formatError } from '../lib/preflight.mjs';
import { formatTarget, groupByImpact, mdCodeSpan, newViolations } from '../skills/accessibility-design-audit/index.mjs';
import { isInside, safeRealpath } from '../skills/runtime-ux-audit/lib/url.mjs';

/** The most bytes the job summary may take. GitHub drops one over 1 MiB. */
const SUMMARY_LIMIT = 900_000;
/** GitHub shows at most this many errors per step, and as many warnings. */
const MAX_PER_LEVEL = 10;
/** Longest selector in an annotation: the page chooses it. */
const MAX_SELECTOR = 200;

// count() gives failed rules, not elements: the numbers on the CLI's
// Violations line, and a total that adds the axe rules without an impact.
// findings() gives one entry per failed rule, with the first element it hit.
const AUDITS = [
  {
    id: 'a11y',
    name: 'Accessibility',
    count(raw) {
      const { critical, serious, moderate, minor, all } = groupByImpact(raw.violations);
      return { critical: critical.length, serious: serious.length, moderate: moderate.length, minor: minor.length, total: all.length };
    },
    findings: (raw) => raw.violations.map((v) => ({
      rule: v.id,
      severity: v.impact ?? 'unrated',
      help: v.help,
      helpUrl: v.helpUrl,
      instances: v.nodes.length,
      selector: formatTarget(v.nodes[0]?.target).selector,
    })),
  },
  {
    id: 'ux',
    name: 'Runtime UX',
    count(raw) {
      const { critical, serious, moderate, minor } = raw.summary.rules;
      return { critical, serious, moderate, minor, total: critical + serious + moderate + minor };
    },
    findings: (raw) => raw.violations.map((v) => ({
      rule: v.ruleId,
      severity: v.severity,
      help: v.description,
      helpUrl: v.helpUrl,
      instances: v.nodes.length + (v.nodesTruncated ?? 0),
      selector: v.nodes[0].selector,
      location: v.nodes[0].location,
    })),
  },
];

/**
 * The selected audits and what each one found. One that could not run wrote
 * nothing, so whatever is in its folder is from an earlier run and stays unread.
 * @param {string} out - the report folder
 * @param {Record<string, string|undefined>} codes - exit code per audit id, empty when not selected
 * @param {{ url: string, baseline?: string }} page - the audited page, and the baseline the audits were given
 * @returns {Array<{ id: string, name: string, reportPath: string, failed?: boolean,
 *   counts?: { critical: number, serious: number, moderate: number, minor: number, total: number },
 *   findings?: Array<{ rule: string, severity: string, help: string, helpUrl: string, instances: number, selector: string, location?: string }>,
 *   report?: string }>}
 */
export function readAudits(out, codes, page) {
  return AUDITS.filter(({ id }) => codes[id]).map(({ id, name, count, findings }) => {
    const reportPath = join(out, id, `${id}-report.md`);
    if (codes[id] !== '0' && codes[id] !== '1') return { id, name, reportPath };
    const raw = readJsonFile(join(out, id, `${id}-raw.json`));
    // ux-raw.json holds only what counts, but a11y-raw.json also what the baseline accepts.
    if (id === 'a11y' && page.baseline) raw.violations = newViolations(raw.violations, openBaseline(id, page));
    return { id, name, reportPath, failed: codes[id] === '1', counts: count(raw), findings: findings(raw), report: readTextFile(reportPath) };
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

// Selectors and file names come from the page. Escaped as GitHub's runner
// decodes them, they cannot end their property, the command or the line.
const escapeMessage = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (s) => escapeMessage(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** One workflow command, as a line. */
function command(name, properties, message) {
  const list = Object.entries(properties).map(([key, value]) => `${key}=${escapeProperty(value)}`);
  return `::${name} ${list.join(',')}::${escapeMessage(message)}\n`;
}

/** `path` relative to the workspace with forward slashes, or null when it is not a file in there. */
function workspaceFile(path, workspace) {
  const top = safeRealpath(workspace);
  const file = safeRealpath(path);
  if (!top || !file || !isInside(top, file) || !statSync(file).isFile()) return null;
  return relative(top, file).split(sep).join('/');
}

/** The audited page as a path, or null when the target is not a local file. */
function pagePath(target, workspace) {
  // A scheme has two characters or more: C:\page.html is a path.
  if (!/^[a-z][a-z0-9+.-]+:/i.test(target)) return resolve(workspace, target);
  try {
    return fileURLToPath(target);
  } catch {
    return null;
  }
}

/**
 * The file and line an annotation points at: none unless the page is a file in
 * the workspace. A runtime UX location reads path:line:column, with the path
 * relative to the root of the page. Any other location, and an accessibility
 * finding, which has none, gets the page itself.
 */
function annotationFile(location, { target, root, workspace }) {
  const page = workspace ? pagePath(target, workspace) : null;
  const pageFile = page && workspaceFile(page, workspace);
  if (!pageFile) return {};
  const [, path, line] = /^(.+):(\d+):\d+$/.exec(location ?? '') ?? [];
  const file = path && workspaceFile(resolve(root ? resolve(workspace, root) : dirname(page), path), workspace);
  return file ? { file, line } : { file: pageFile };
}

/**
 * One workflow command per failed rule, worst first: an error for a rule that
 * fails its audit at the failOn level, a warning for any other but a minor
 * one. When there are more than GitHub shows, a notice counts the rest.
 * @param {ReturnType<typeof readAudits>} audits
 * @param {{ target: string, root?: string, workspace?: string }} page
 * @param {string} failOn
 * @returns {string}
 */
export function buildAnnotations(audits, page, failOn) {
  const findings = audits.flatMap((a) => (a.findings ?? []).map((f) => ({ ...f, reportPath: a.reportPath })));
  // Without findings failOn may be a level the audits refused.
  if (!findings.length) return '';
  const lines = [];
  const left = [];
  const errors = failingSeverities(failOn);
  const warnings = ['critical', 'serious', 'moderate', 'unrated'].filter((s) => !errors.includes(s));
  for (const [level, severities] of [['error', errors], ['warning', warnings]]) {
    const ranked = severities.flatMap((s) => findings.filter((f) => f.severity === s));
    for (const f of ranked.slice(0, MAX_PER_LEVEL)) {
      const selector = f.selector.replace(/\s+/g, ' ').trim();
      const first = selector.length > MAX_SELECTOR ? `${selector.slice(0, MAX_SELECTOR - 3)}...` : selector;
      // The rule is in the message too, because the log leaves out the title.
      const facts = `${f.rule}, ${f.severity}, ${f.instances} instance${f.instances === 1 ? '' : 's'}`;
      lines.push(command(level, { ...annotationFile(f.location, page), title: f.rule },
        `${f.help.replace(/\.$/, '')} (${facts}). First: ${first}. Help: ${f.helpUrl}`));
    }
    left.push(...ranked.slice(MAX_PER_LEVEL));
  }
  if (left.length) {
    const reports = [...new Set(left.map((f) => f.reportPath))].join(' and ');
    lines.push(command('notice', { title: 'atelier' },
      `${left.length} failed rule${left.length === 1 ? ' was' : 's were'} left out, because GitHub shows at most ${MAX_PER_LEVEL} errors and ${MAX_PER_LEVEL} warnings per step. See ${reports}.`));
  }
  return lines.join('');
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [io]
 * @returns {number} 0, or 2 when a report could not be read or a result not written.
 */
export function main(env = process.env, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const audits = readAudits(env.OUT, { a11y: env.A11Y_CODE, ux: env.UX_CODE }, { url: env.TARGET, baseline: env.BASELINE });
    appendFileSync(env.GITHUB_OUTPUT, buildOutputs(audits));
    appendFileSync(env.GITHUB_STEP_SUMMARY, buildSummary(audits));
    if (env.ANNOTATIONS !== 'false') {
      const page = { target: env.TARGET, root: env.ROOT, workspace: env.GITHUB_WORKSPACE };
      stdout.write(buildAnnotations(audits, page, env.FAIL_ON || DEFAULT_FAIL_ON));
    }
    return 0;
  } catch (err) {
    stderr.write(`${formatError(err)}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = main();
