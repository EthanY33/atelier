/**
 * accessibility-design-audit: WCAG A and AA audit of a page (2.1 by default)
 * with axe-core in headless Chromium. Waits for the page to finish loading,
 * runs axe, and writes a markdown report grouped by impact plus the raw axe
 * result.
 */
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_BASELINE, baselineLine, baselinedText, fixedSection, openBaseline, withoutPositions } from '../../lib/baseline.mjs';
import { isMain } from '../../lib/cli.mjs';
import { DEFAULT_FAIL_ON, FAIL_ON_LEVELS, describeFailOn, passes } from '../../lib/gate.mjs';
import { resolveOutPath, writeFileAtomic } from '../../lib/io.mjs';
import { PreflightError, formatError, launchChromium } from '../../lib/preflight.mjs';
import { localFileScope, restrictLocalFiles } from '../html-to-video/local-files.mjs';
import { MANUAL_CRITERIA, WCAG_TAGS, wcagVersionOf } from './wcag.mjs';

const require = createRequire(import.meta.url);

/** axe tags run by default: every WCAG 2.0 and 2.1 Level A and AA rule. */
export const DEFAULT_TAGS = WCAG_TAGS['2.1'];

const IMPACTS = ['critical', 'serious', 'moderate', 'minor'];
const MAX_TARGETS = 5;
const MAX_REASON_CHARS = 300;
const MAX_HTML_CHARS = 200;
const DEFAULTS = Object.freeze({ timeoutMs: 30_000, settleTimeoutMs: 10_000, analyzeTimeoutMs: 60_000 });
const URL_SCHEMES = new Set(['http:', 'https:', 'file:', 'data:']);
const SHADOW_JOIN = ' >>> ';
const FRAME_JOIN = ' >>frame>> ';

/** An audit that could not run. `code` says why (HTTP_ERROR, LOAD_TIMEOUT, ...). */
export class AuditError extends Error {
  constructor(message, { code, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'AuditError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Input handling
// ---------------------------------------------------------------------------

/**
 * Turn a URL or a local file path into the URL Chromium should open.
 * A string with a scheme of two or more characters is a URL and is never
 * looked up on disk: `https://x` resolves to the path `<cwd>/https:/x`, which
 * a repository can hold on POSIX. A Windows drive letter (`C:\x\page.html`)
 * is one character, so it is a path. Anything else is a file path, resolved
 * against the working directory.
 * @param {string} input
 * @returns {string}
 */
function resolveTarget(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new TypeError('auditPage: url must be a non-empty string (a URL or a path to an HTML file)');
  }
  if (/^[a-z][a-z0-9+.-]+:/i.test(input)) {
    let parsed;
    try {
      parsed = new URL(input);
    } catch {
      throw new AuditError(`not a valid URL: ${input}`, { code: 'INVALID_URL' });
    }
    if (!URL_SCHEMES.has(parsed.protocol)) {
      const fileHint = existsSync(resolve(input)) ? `. For the file with that name, pass ./${input}` : '';
      throw new AuditError(`unsupported URL scheme "${parsed.protocol}" in ${input}; use http, https, file or data${fileHint}`, { code: 'UNSUPPORTED_SCHEME' });
    }
    return input;
  }
  const abs = resolve(input);
  if (existsSync(abs)) {
    if (statSync(abs).isDirectory()) {
      throw new AuditError(`${abs} is a directory; pass the HTML file inside it (for example ${join(input, 'index.html')})`, { code: 'INPUT_IS_DIRECTORY' });
    }
    return pathToFileURL(abs).href;
  }
  const looksLikeHost = /^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(input) && !/\.html?$/i.test(input);
  const hint = looksLikeHost ? `. For a website, pass a full URL such as https://${input}` : '';
  throw new AuditError(`no such file: ${abs}${hint}`, { code: 'INPUT_NOT_FOUND' });
}

// localFileScope's codes as AuditError codes. A file: URL that cannot be
// opened stays NAVIGATION_FAILED, as when Chromium reported it.
const SCOPE_ERROR_CODES = {
  PAGE_NOT_FOUND: 'NAVIGATION_FAILED',
  PAGE_IS_DIRECTORY: 'INPUT_IS_DIRECTORY',
  ROOT_NOT_FOUND: 'INPUT_NOT_FOUND',
  OUTSIDE_ROOT: 'OUTSIDE_ROOT',
};

/**
 * The files a local page may load: those under `root`, by default the
 * page's own folder (see ../html-to-video/local-files.mjs). Null for http(s)
 * and data: pages, which Chromium keeps away from local files itself.
 * @param {string} target - URL from resolveTarget
 * @param {string} [root]
 */
function resolveFileScope(target, root) {
  try {
    return localFileScope(target, root);
  } catch (err) {
    const code = SCOPE_ERROR_CODES[err?.code];
    if (!code) throw err;
    throw new AuditError(err.message, { code, cause: err });
  }
}

let axeNames;
/** The tags and the ids of all axe rules, or null when axe-core cannot be loaded here. */
function knownAxeNames() {
  if (axeNames !== undefined) return axeNames;
  try {
    const rules = createRequire(require.resolve('@axe-core/playwright'))('axe-core').getRules();
    axeNames = { tags: new Set(rules.flatMap((r) => r.tags)), ids: new Set(rules.map((r) => r.ruleId)) };
  } catch {
    axeNames = null;
  }
  return axeNames;
}

function normalizeTags(tags) {
  if (tags === undefined || tags === null) return [...DEFAULT_TAGS];
  const list = (Array.isArray(tags) ? tags : String(tags).split(','))
    .map((t) => String(t).trim())
    .filter(Boolean);
  if (list.length === 0) throw new AuditError('tags must name at least one axe tag', { code: 'INVALID_TAGS' });
  const known = knownAxeNames()?.tags;
  const unknown = known ? list.filter((t) => !known.has(t)) : [];
  if (unknown.length > 0) {
    throw new AuditError(
      `unknown axe tag${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} (common tags: wcag2a, wcag2aa, wcag21a, wcag21aa, wcag22aa, best-practice)`,
      { code: 'UNKNOWN_TAG' },
    );
  }
  return [...new Set(list)];
}

/** The rules to skip. axe itself would refuse an unknown id only after the page is open. */
function normalizeIgnore(ignore) {
  const list = [...new Set([ignore ?? []].flat().map((id) => String(id).trim()).filter(Boolean))];
  const known = knownAxeNames()?.ids;
  const unknown = known ? list.filter((id) => !known.has(id)) : [];
  if (unknown.length > 0) {
    throw new AuditError(
      `unknown axe rule${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} (rule ids are the headings in a11y-report.md)`,
      { code: 'UNKNOWN_RULE' },
    );
  }
  return list;
}

function positiveMs(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`auditPage: ${name} must be a positive number of milliseconds`);
  }
  return value;
}

async function loadAxeBuilder() {
  try {
    const { AxeBuilder } = await import('@axe-core/playwright');
    return AxeBuilder;
  } catch (err) {
    throw new PreflightError('@axe-core/playwright is not installed next to the atelier plugin.', {
      code: 'AXE_MISSING',
      fix: 'Reinstall the plugin (/plugin install atelier@atelier), or run `npm ci` in the plugin directory.',
      cause: err,
    });
  }
}

// ---------------------------------------------------------------------------
// Page loading
// ---------------------------------------------------------------------------

const firstLine = (err) => String(err?.message ?? err).split(/\r?\n/)[0].trim();

/**
 * Race `promise` against a timer. The loser is still observed so a late
 * rejection (for example when the browser closes) is never unhandled.
 */
function withTimeout(promise, ms, makeError) {
  let timer;
  promise.catch(() => {});
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

async function openPage(page, target, { timeoutMs, settleTimeoutMs, waitFor, allowHttpError }) {
  let response;
  try {
    response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  } catch (err) {
    throw new AuditError(`could not open ${target}: ${firstLine(err)}`, { code: 'NAVIGATION_FAILED', cause: err });
  }
  // file:// answers 200 and data: URLs have no response; only real HTTP errors stop here.
  const status = response ? response.status() : 0;
  if (status >= 400 && !allowHttpError) {
    const text = response.statusText();
    throw new AuditError(
      `${target} answered HTTP ${status}${text ? ` ${text}` : ''}; refusing to audit an error page (use --allow-http-error to audit it anyway)`,
      { code: 'HTTP_ERROR' },
    );
  }
  try {
    await page.waitForLoadState('load', { timeout: timeoutMs });
  } catch (err) {
    throw new AuditError(`${target} did not fire its load event within ${timeoutMs} ms (raise the timeout for slow pages)`, { code: 'LOAD_TIMEOUT', cause: err });
  }
  // Best effort: pages with analytics beacons or websockets never go idle.
  await page.waitForLoadState('networkidle', { timeout: settleTimeoutMs }).catch(() => {});
  await withTimeout(
    page.evaluate(() => (document.fonts ? document.fonts.ready.then(() => true) : true)),
    settleTimeoutMs,
    () => new Error('fonts not ready'),
  ).catch(() => {});
  if (waitFor) {
    try {
      await page.waitForSelector(waitFor, { state: 'attached', timeout: timeoutMs });
    } catch (err) {
      const why = err?.name === 'TimeoutError' ? `did not appear within ${timeoutMs} ms` : `failed: ${firstLine(err)}`;
      throw new AuditError(`wait-for selector ${JSON.stringify(waitFor)} ${why}`, { code: 'WAIT_FOR_FAILED', cause: err });
    }
  }
}

/**
 * Run axe on the open page, without the rules in `ignore` and the elements that match `exclude`.
 * With `ancestry`, each element also has its full path, which a baseline needs.
 */
async function runAxe(AxeBuilder, page, { tags, ignore, exclude, ancestry }) {
  const builder = new AxeBuilder({ page });
  // First, because options() replaces what the other calls set.
  if (ancestry) builder.options({ ancestry: true });
  builder.withTags(tags);
  if (ignore.length > 0) builder.disableRules(ignore);
  for (const selector of exclude) {
    const valid = await page.evaluate((s) => {
      try {
        document.createDocumentFragment().querySelector(s);
        return true;
      } catch {
        return false;
      }
    }, selector);
    if (!valid) throw new AuditError(`the browser cannot parse the exclude selector ${JSON.stringify(selector)}`, { code: 'INVALID_SELECTOR' });
    builder.exclude(selector);
  }
  return builder.analyze();
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/**
 * Groups axe violations by impact level. Violations with no known impact
 * appear only in `all`.
 * @param {Array} violations
 * @returns {{ critical: Array, serious: Array, moderate: Array, minor: Array, all: Array }}
 */
export function groupByImpact(violations) {
  const grouped = { critical: [], serious: [], moderate: [], minor: [], all: violations };
  for (const v of violations) {
    if (IMPACTS.includes(v.impact)) grouped[v.impact].push(v);
  }
  return grouped;
}

/**
 * A markdown code span that page-controlled text cannot break out of: the
 * fence is one backtick longer than the longest backtick run inside.
 * @param {unknown} text
 * @returns {string}
 */
export function mdCodeSpan(text) {
  const s = String(text).replace(/[\r\n]+/g, ' ');
  const longest = Math.max(0, ...(s.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = s.startsWith('`') || s.endsWith('`') || s === '' ? ' ' : '';
  return `${fence}${pad}${s}${pad}${fence}`;
}

/** Plain markdown text on one line, with markup characters escaped. */
function mdText(text) {
  return String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_[\]<>|~&#!]/g, '\\$&');
}

/**
 * Render an axe node target as one readable selector. axe nests arrays for
 * shadow DOM and lists one entry per frame for iframes.
 * @param {Array<string|string[]>} target
 * @returns {{ selector: string, where: string[] }} `where` names the boundaries crossed.
 */
export function formatTarget(target) {
  if (!Array.isArray(target) || target.length === 0) return { selector: '(unknown)', where: [] };
  let shadow = false;
  const parts = target.map((part) => {
    if (Array.isArray(part)) {
      if (part.length > 1) shadow = true;
      return part.map(String).join(SHADOW_JOIN);
    }
    return String(part);
  });
  const where = [];
  if (parts.length > 1) where.push('iframe');
  if (shadow) where.push('shadow DOM');
  return { selector: parts.join(FRAME_JOIN), where };
}

/**
 * What a baseline calls an element: its path without positions, then its own id, or else its first
 * two classes. Not node.target, which axe picks to fit the whole page, so that one more image
 * anywhere can change it.
 */
function baselineSelector({ ancestry, html }) {
  // One attribute after the other, so that text inside a value is never taken for one.
  const attribute = /\s+([^\s=>]+)="([^"]*)"/y;
  attribute.lastIndex = /^<[^\s>]*/.exec(html)?.[0].length ?? 0;
  let own = '';
  for (let m = attribute.exec(html); m; m = attribute.exec(html)) {
    const [, name, value] = m;
    if (name === 'id' && value) {
      own = `#${value}`;
      break;
    }
    if (name === 'class') own = value.split(/\s+/).filter(Boolean).slice(0, 2).map((c) => `.${c}`).join('');
  }
  return withoutPositions(formatTarget(ancestry).selector) + own;
}

/**
 * The violations that a baseline does not know. One that it knows in part keeps the other elements,
 * and its impact is worked out again from them.
 * @param {Array} violations - from an axe run with a baseline, whose elements have their `ancestry`
 * @param {NonNullable<ReturnType<typeof openBaseline>>} baseline
 * @returns {Array}
 */
export function newViolations(violations, baseline) {
  return violations.flatMap((v) => {
    const nodes = v.nodes.filter((n) => !baseline.isKnown(v.id, baselineSelector(n)));
    if (nodes.length === v.nodes.length) return [v];
    if (nodes.length === 0) return [];
    return [{ ...v, nodes, impact: IMPACTS.find((i) => nodes.some((n) => n.impact === i)) ?? null }];
  });
}

/** Page text on one line without control characters, at most `max` characters, ending in "..." when cut. */
function clip(text, max) {
  const s = String(text).replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  // The second replace drops half an emoji left by the cut.
  return s.length > max ? `${s.slice(0, max - 3).replace(/[\ud800-\udbff]$/, '')}...` : s;
}

/**
 * axe's failureSummary as one line per group. A group is a fixed header ("Fix
 * any of the following:") above one indented message per failed check; the
 * header is only worth printing when there are several messages.
 */
function failureReasons(summary) {
  return String(summary ?? '').split('\n\n').flatMap((group) => {
    const [header, ...messages] = group.split('\n').map((line) => line.trim()).filter(Boolean);
    if (messages.length < 2) return messages;
    return [`${header} ${messages.join('; ')}`];
  });
}

/** The first elements of a rule, each with the reasons axe gave and its HTML. */
function nodeLines(label, nodes) {
  if (nodes.length === 0) return [];
  const shown = nodes.length > MAX_TARGETS ? `, first ${MAX_TARGETS} shown` : '';
  const lines = [`- **${label} (${nodes.length}${shown}):**`];
  for (const n of nodes.slice(0, MAX_TARGETS)) {
    const { selector, where } = formatTarget(n.target);
    lines.push(`  - ${mdCodeSpan(selector)}${where.length ? ` (in ${where.join(', in ')})` : ''}`);
    const details = failureReasons(n.failureSummary).map((reason) => clip(reason, MAX_REASON_CHARS));
    if (n.html) details.push(clip(n.html, MAX_HTML_CHARS));
    lines.push(...details.map((text) => `    - ${mdCodeSpan(text)}`));
  }
  return lines;
}

function helpLink(url) {
  return typeof url === 'string' && /^https:\/\/[^\s<>]+$/.test(url) ? `<${url}>` : mdCodeSpan(url ?? '');
}

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Render the markdown report. `incomplete` is axe's list of rules it could not
 * decide; `incompleteCount` alone prints their number without the list.
 * @param {{ url: string, finalUrl?: string, timestamp: string, violations: ReturnType<typeof groupByImpact>,
 *   tags?: string[], axeVersion?: string, incomplete?: Array, incompleteCount?: number,
 *   failOn?: string, ignore?: string[], exclude?: string[],
 *   baseline?: { page: string, leftOut: number, notChecked?: number, update?: boolean } }} info
 * @returns {string}
 */
export function buildMarkdownReport({ url, finalUrl, timestamp, violations, tags = DEFAULT_TAGS, axeVersion, incomplete = [], incompleteCount = incomplete.length, failOn = DEFAULT_FAIL_ON, ignore = [], exclude = [], baseline }) {
  const counts = IMPACTS.map((i) => `${i} ${violations[i].length}`).join(', ');
  const lines = ['# Accessibility audit', '', `- **URL:** ${mdCodeSpan(url)}`];
  if (finalUrl && finalUrl !== url) lines.push(`- **Final URL:** ${mdCodeSpan(finalUrl)}`);
  lines.push(`- **Timestamp:** ${mdText(timestamp)}`);
  const version = wcagVersionOf(tags);
  if (version) lines.push(`- **Standard:** WCAG ${version} A and AA`);
  lines.push(
    `- **Rules:** axe-core ${mdText(axeVersion ?? 'unknown')}, tags ${tags.map(mdCodeSpan).join(', ')}`,
    '- **Coverage:** axe checks only part of WCAG, so a clean result is not a conformance claim.',
    `- **Total violations:** ${violations.all.length} (${counts})`,
  );
  if (incompleteCount > 0) {
    lines.push(`- **Needs manual review:** ${incompleteCount} rule${incompleteCount === 1 ? '' : 's'} axe could not decide (see "incomplete" in a11y-raw.json)`);
  }
  if (failOn !== DEFAULT_FAIL_ON) lines.push(`- **Fails on:** ${mdText(describeFailOn(failOn))}`);
  if (ignore.length > 0) lines.push(`- **Ignored rules:** ${ignore.map(mdCodeSpan).join(', ')}`);
  if (exclude.length > 0) lines.push(`- **Excluded:** ${exclude.map(mdCodeSpan).join(', ')}`);
  const baselined = baseline ? baselinedText(baseline) : '';
  if (baselined) lines.push(`- **Baselined:** ${baselined} (page ${mdCodeSpan(baseline.page)})`);
  lines.push('');

  const nested = [...violations.all, ...incomplete].some((v) => (v.nodes ?? []).some((n) => formatTarget(n.target).where.length > 0));
  if (nested) {
    lines.push(`Selector notation: \`${SHADOW_JOIN.trim()}\` enters a shadow root, \`${FRAME_JOIN.trim()}\` enters an iframe.`, '');
  }
  if (violations.all.length === 0) lines.push(baseline && !baseline.update ? 'No new violations found.' : 'No violations found.', '');

  const unrated = violations.all.filter((v) => !IMPACTS.includes(v.impact));
  const sections = [...IMPACTS.map((i) => [capitalize(i), violations[i]]), ['Unrated', unrated]];
  for (const [label, items] of sections) {
    if (items.length === 0) continue;
    lines.push(`## ${label} Violations (${items.length})`, '');
    for (const v of items) {
      lines.push(`### ${mdText(v.id)}`, '');
      lines.push(`- **Impact:** ${mdText(v.impact ?? 'unknown')}`);
      if (v.help) lines.push(`- **Rule:** ${mdText(v.help)}`);
      lines.push(`- **Description:** ${mdText(v.description)}`);
      lines.push(`- **Help URL:** ${helpLink(v.helpUrl)}`, ...nodeLines('Affected elements', v.nodes ?? []), '');
    }
  }

  if (incomplete.length > 0) {
    lines.push(`## Needs manual review (${incomplete.length})`, '');
    lines.push('axe could not decide whether these elements pass, so they do not count as violations. Check them by hand.', '');
    for (const r of incomplete) {
      lines.push(`### ${mdText(r.id)}`, '');
      if (r.help) lines.push(`- **Rule:** ${mdText(r.help)}`);
      lines.push(`- **Help URL:** ${helpLink(r.helpUrl)}`, ...nodeLines('Elements to check', r.nodes ?? []), '');
    }
  }

  if (tags.includes('wcag22aa')) {
    lines.push('## Not covered by automated checks', '');
    lines.push('These criteria are new in WCAG 2.2 and axe has no rule for them. Check them by hand, along with the older criteria it covers only in part or not at all.', '');
    lines.push(...MANUAL_CRITERIA.map((c) => `- **${c.id} ${c.name}, ${c.level}:** ${c.check}`), '');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Runs a WCAG A and AA audit (2.1 by default) on a page using axe-core via
 * Playwright.
 *
 * The page is audited after its load event, then up to `settleTimeoutMs` for
 * network idle and web fonts, then `waitFor` when given. A page opened from
 * disk only loads files under `root`, so the report cannot quote another
 * local file.
 *
 * @param {object} opts
 * @param {string} opts.url - http(s), file or data URL, or a path to a local HTML file.
 * @param {string} opts.outDir - Directory for a11y-report.md and a11y-raw.json.
 * @param {string[]|string} [opts.tags] - axe tags (default DEFAULT_TAGS). Unknown tags throw.
 * @param {'2.0'|'2.1'|'2.2'} [opts.wcagVersion] - Run the Level A and AA tags of this WCAG version
 *   instead of `tags`; giving both throws.
 * @param {string} [opts.waitFor] - CSS selector that must be in the DOM before the audit.
 * @param {'critical'|'serious'|'moderate'|'minor'|'none'} [opts.failOn='serious'] - The least serious
 *   impact that makes `pass` false. A violation without an impact never does.
 * @param {string[]|string} [opts.ignore] - axe rule ids to skip. Unknown ids throw.
 * @param {string[]|string} [opts.exclude] - CSS selectors of elements to leave out, with everything
 *   inside them. They match in the page itself, not inside its frames and shadow roots.
 * @param {string} [opts.baseline] - A baseline file. The findings in it are left out of `violations`
 *   and the report, so only new ones count. A file that cannot be used throws BASELINE_INVALID.
 * @param {boolean} [opts.updateBaseline=false] - Write the findings of this run to `baseline`
 *   (default: DEFAULT_BASELINE) and leave nothing out.
 * @param {number} [opts.timeoutMs=30000] - Navigation, load event and waitFor timeout.
 * @param {number} [opts.settleTimeoutMs=10000] - Max wait for network idle and fonts (best effort).
 * @param {number} [opts.analyzeTimeoutMs=60000] - Max time for the axe run.
 * @param {boolean} [opts.allowHttpError=false] - Audit 4xx/5xx responses instead of throwing.
 * @param {string} [opts.root] - Local pages only: the folder whose files the page may load
 *   (default: the HTML file's folder). Dot-named files and folders never load.
 * @param {(message: string) => void} [opts.onWarning] - Receives one message per blocked local
 *   file, up to five, then one saying that more were blocked (default: printed to stderr).
 * @param {import('playwright').Browser} [opts.browser] - Browser to reuse; left open.
 * @returns {Promise<{ violations: { critical: Array, serious: Array, moderate: Array, minor: Array, all: Array },
 *   pass: boolean, reportPath: string, rawPath: string, url: string, tags: string[],
 *   baselined?: number, fixed?: Array<{ rule: string, selector: string, count: number }>, notChecked?: number }>}
 *   `baselined` and `fixed` only with `baseline`: how many findings were left out, and the known ones that
 *   are gone. `notChecked` also with `updateBaseline`: how many known findings this run could not look for.
 */
export async function auditPage(opts = {}) {
  const { url, outDir, wcagVersion, waitFor, allowHttpError = false, root, onWarning, browser: sharedBrowser } = opts;
  if (typeof outDir !== 'string' || outDir === '') throw new TypeError('auditPage: outDir must be a non-empty string');
  if (wcagVersion != null) {
    if (typeof wcagVersion !== 'string' || !Object.hasOwn(WCAG_TAGS, wcagVersion)) {
      throw new TypeError('auditPage: wcagVersion must be "2.0", "2.1" or "2.2"');
    }
    if (opts.tags != null) throw new TypeError('auditPage: give wcagVersion or tags, not both');
  }
  if (waitFor !== undefined && (typeof waitFor !== 'string' || waitFor.trim() === '')) {
    throw new TypeError('auditPage: waitFor must be a non-empty CSS selector');
  }
  if (root != null && (typeof root !== 'string' || root.trim() === '')) {
    throw new TypeError('auditPage: root must be a non-empty string (a directory path)');
  }
  if (onWarning != null && typeof onWarning !== 'function') {
    throw new TypeError('auditPage: onWarning must be a function (message) => void');
  }
  const failOn = opts.failOn ?? DEFAULT_FAIL_ON;
  if (!FAIL_ON_LEVELS.includes(failOn)) throw new TypeError(`auditPage: failOn must be one of ${FAIL_ON_LEVELS.join(', ')}`);
  const exclude = [opts.exclude ?? []].flat();
  if (exclude.some((s) => typeof s !== 'string')) throw new TypeError('auditPage: exclude must be a CSS selector or an array of them');
  if (opts.baseline != null && (typeof opts.baseline !== 'string' || opts.baseline.trim() === '')) {
    throw new TypeError('auditPage: baseline must be a non-empty string (the path of a file)');
  }
  const warn = onWarning ?? ((message) => process.stderr.write(`atelier: warning: ${message}\n`));
  const timeoutMs = positiveMs(opts.timeoutMs, DEFAULTS.timeoutMs, 'timeoutMs');
  const settleTimeoutMs = positiveMs(opts.settleTimeoutMs, DEFAULTS.settleTimeoutMs, 'settleTimeoutMs');
  const analyzeTimeoutMs = positiveMs(opts.analyzeTimeoutMs, DEFAULTS.analyzeTimeoutMs, 'analyzeTimeoutMs');
  const reportPath = join(outDir, 'a11y-report.md');
  const rawPath = join(outDir, 'a11y-raw.json');
  for (const file of [reportPath, rawPath]) resolveOutPath(file); // refuse a path before the browser starts
  const target = resolveTarget(url);
  const fileScope = resolveFileScope(target, root ?? undefined);
  const tags = wcagVersion == null ? normalizeTags(opts.tags) : [...WCAG_TAGS[wcagVersion]];
  const AxeBuilder = await loadAxeBuilder();
  const ignore = normalizeIgnore(opts.ignore);
  const baseline = openBaseline('a11y', { url, baseline: opts.baseline ?? undefined, updateBaseline: Boolean(opts.updateBaseline) });

  const browser = sharedBrowser ?? (await launchChromium());
  let context;
  let result;
  let finalUrl;
  try {
    context = await browser.newContext();
    if (fileScope) await restrictLocalFiles(context, fileScope, warn);
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    await openPage(page, target, { timeoutMs, settleTimeoutMs, waitFor, allowHttpError: Boolean(allowHttpError) });
    finalUrl = page.url();
    result = await withTimeout(
      runAxe(AxeBuilder, page, { tags, ignore, exclude, ancestry: baseline !== null }),
      analyzeTimeoutMs,
      () => new AuditError(
        `axe did not finish within ${analyzeTimeoutMs} ms on ${target} (the page may be blocking its main thread)`,
        { code: 'ANALYZE_TIMEOUT' },
      ),
    );
  } finally {
    // Closing also aborts an axe run that timed out.
    if (sharedBrowser) await context?.close().catch(() => {});
    else await browser.close().catch(() => {});
  }

  const ran = result.passes.length + result.violations.length + result.incomplete.length + result.inapplicable.length;
  if (ran === 0) {
    throw new AuditError(`axe ran no rules for tags ${tags.join(', ')}${ignore.length > 0 ? ' without the ignored ones' : ''}; nothing was checked`, { code: 'NO_RULES' });
  }

  if (baseline) {
    // A rule that threw is in `incomplete`, with its error: nobody knows what it would have found.
    for (const rule of [result.passes, result.violations, result.incomplete, result.inapplicable].flat()) {
      if (!rule.error) baseline.ruleRan(rule.id);
    }
    for (const rule of result.incomplete) for (const node of rule.nodes) baseline.needsReview(rule.id, baselineSelector(node));
  }
  const violations = groupByImpact(baseline ? newViolations(result.violations, baseline) : result.violations);
  // An update leaves nothing out, and what is fixed leaves the file.
  const gate = baseline !== null && !baseline.update;
  const fixed = gate ? baseline.fixed() : [];
  let markdown = buildMarkdownReport({
    url: target,
    finalUrl,
    timestamp: new Date().toISOString(),
    violations,
    tags,
    failOn,
    ignore,
    exclude,
    baseline: baseline ?? undefined,
    axeVersion: result.testEngine?.version,
    incomplete: result.incomplete,
  });
  if (fixed.length > 0) markdown += `\n${fixedSection(fixed, mdCodeSpan)}`;

  writeFileAtomic(reportPath, markdown);
  writeFileAtomic(rawPath, `${JSON.stringify(result, null, 2)}\n`);
  if (baseline?.update) baseline.save();
  const pass = passes(violations.all.map((v) => v.impact), failOn);
  return {
    violations, pass, reportPath, rawPath, url: target, tags,
    ...(gate ? { baselined: baseline.leftOut, fixed } : {}),
    ...(baseline ? { notChecked: baseline.notChecked } : {}),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const USAGE = `Usage: atelier a11y <url|file> [outDir] [options]

Audit a web page or local HTML file for WCAG A and AA issues with axe-core in
headless Chromium. Writes <outDir>/a11y-report.md and <outDir>/a11y-raw.json.

Arguments:
  <url|file>                http(s), file or data URL, or a path to an HTML file
  [outDir]                  output directory (default: a11y-report)

Options:
  -o, --out <dir>           output directory (same as [outDir])
  --wcag <2.0|2.1|2.2>      WCAG version to check, Level A and AA (default: 2.1)
  --tags <list>             comma-separated axe tags, instead of --wcag
                            (default: ${DEFAULT_TAGS.join(',')})
  --fail-on <level>         exit 1 for this impact or worse: critical, serious,
                            moderate, minor or none (default: serious)
  --ignore <rule-id>        skip an axe rule such as color-contrast; repeatable
  --exclude <selector>      leave out what matches this CSS selector, with
                            everything inside it; repeatable
  --baseline <file>         leave out the known findings this file lists, so
                            that only new ones count
  --update-baseline         write the findings of this run to the --baseline file
                            (default: ${DEFAULT_BASELINE}) and exit 0
  --wait-for <selector>     wait until this CSS selector is in the DOM
  --timeout <ms>            navigation, load event and wait-for timeout
                            (default: ${DEFAULTS.timeoutMs})
  --settle-timeout <ms>     max wait for network idle and fonts (default: ${DEFAULTS.settleTimeoutMs})
  --analyze-timeout <ms>    max time for the axe run (default: ${DEFAULTS.analyzeTimeoutMs})
  --allow-http-error        audit the page even when it answers HTTP 4xx or 5xx
  --root <dir>              local pages: the folder whose files the page may load
                            (default: the HTML file's folder)
  -h, --help                show this help

Exit codes:
  0  no critical or serious violations (by default; see --fail-on)
  1  critical or serious violations found (by default; see --fail-on)
  2  usage error, or the audit could not run`;

const CLI_OPTIONS = {
  out: { type: 'string', short: 'o' },
  wcag: { type: 'string' },
  tags: { type: 'string' },
  'fail-on': { type: 'string' },
  ignore: { type: 'string', multiple: true },
  exclude: { type: 'string', multiple: true },
  baseline: { type: 'string' },
  'update-baseline': { type: 'boolean' },
  'wait-for': { type: 'string' },
  timeout: { type: 'string' },
  'settle-timeout': { type: 'string' },
  'analyze-timeout': { type: 'string' },
  'allow-http-error': { type: 'boolean' },
  root: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

const MS_FLAGS = [
  ['timeout', 'timeoutMs'],
  ['settle-timeout', 'settleTimeoutMs'],
  ['analyze-timeout', 'analyzeTimeoutMs'],
];

/**
 * Run the CLI with `argv` (arguments after the script name).
 * @param {string[]} [argv]
 * @param {{ stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [io]
 * @returns {Promise<number>} Exit code: 0 pass, 1 violations at the --fail-on level or worse, 2 error.
 */
export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const usageError = (msg) => {
    stderr.write(`atelier: ${msg}\n\n${USAGE}\n`);
    return 2;
  };
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: CLI_OPTIONS, allowPositionals: true, strict: true }));
  } catch (err) {
    return usageError(err.message);
  }
  if (values.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (positionals.length === 0) return usageError('missing <url|file>');
  if (positionals.length > 2) return usageError(`unexpected argument: ${positionals[2]}`);
  if (positionals[1] !== undefined && values.out !== undefined) {
    return usageError('give the output directory once, as [outDir] or --out');
  }

  const opts = {
    url: positionals[0],
    outDir: values.out ?? positionals[1] ?? 'a11y-report',
    waitFor: values['wait-for'],
    allowHttpError: Boolean(values['allow-http-error']),
    root: values.root,
    failOn: values['fail-on'],
    ignore: values.ignore,
    exclude: values.exclude,
    baseline: values.baseline,
    updateBaseline: values['update-baseline'],
    onWarning: (message) => stderr.write(`atelier: warning: ${message}\n`),
  };
  for (const [flag, key] of MS_FLAGS) {
    if (values[flag] === undefined) continue;
    const n = Number(values[flag]);
    if (!/^\d+$/.test(values[flag].trim()) || n <= 0) {
      return usageError(`--${flag} must be a positive whole number of milliseconds, got "${values[flag]}"`);
    }
    opts[key] = n;
  }
  if (values.wcag !== undefined) {
    if (values.tags !== undefined) return usageError('give --wcag or --tags, not both');
    if (!Object.hasOwn(WCAG_TAGS, values.wcag)) return usageError(`--wcag must be 2.0, 2.1 or 2.2, got "${values.wcag}"`);
    opts.wcagVersion = values.wcag;
  }
  if (values.tags !== undefined) {
    opts.tags = values.tags.split(',').map((t) => t.trim()).filter(Boolean);
    if (opts.tags.length === 0) return usageError('--tags needs at least one tag');
  }
  if (opts.failOn !== undefined && !FAIL_ON_LEVELS.includes(opts.failOn)) {
    return usageError(`--fail-on must be one of ${FAIL_ON_LEVELS.join(', ')}, got "${opts.failOn}"`);
  }
  if (opts.waitFor !== undefined && opts.waitFor.trim() === '') return usageError('--wait-for needs a CSS selector');
  if (opts.root !== undefined && opts.root.trim() === '') return usageError('--root needs a directory');
  if (opts.baseline !== undefined && opts.baseline.trim() === '') return usageError('--baseline needs a file');

  try {
    const { violations, pass, reportPath, baselined, fixed, notChecked } = await auditPage(opts);
    stdout.write(`Report written to: ${reportPath}\n`);
    stdout.write(`Violations: ${IMPACTS.map((i) => `${i} ${violations[i].length}`).join(', ')}\n`);
    stdout.write(baselineLine(opts, { baselined, fixed, notChecked }));
    return pass || opts.updateBaseline ? 0 : 1;
  } catch (err) {
    stderr.write(`${formatError(err)}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
