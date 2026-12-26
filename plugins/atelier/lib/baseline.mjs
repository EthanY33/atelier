/**
 * The audit baseline: a file with the findings a site already has, so that the
 * audits fail only on new ones. One file holds both audits and every page of a
 * site.
 *
 * An entry is { page, rule, selector, count }. Its selector leaves out what
 * changes while the finding stays, such as positions and build hashes, so
 * several findings can share one entry. The first `count` of them, in the
 * order the audit reports them, are the known ones. `dynamic`, which most
 * entries do not have, is how many of them only a run with --dynamic finds.
 */
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonFile, resolveOutPath, writeFileAtomic } from './io.mjs';
import { PreflightError } from './preflight.mjs';

/** The file updateBaseline writes when baseline names none. */
export const DEFAULT_BASELINE = '.atelier/audit-baseline.json';
const SCHEMA_VERSION = '1';
/** Most entries a report lists under "Fixed since baseline". */
const MAX_FIXED = 20;

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const keyOf = (...parts) => parts.join('\u0000');

/** A selector without the positions that one more element on the page would move. */
export function withoutPositions(selector) {
  return selector.replace(/:nth-(?:of-type|child)\(\d+\)/g, '');
}

/**
 * A script or stylesheet name without the hash that changes with each build: index-BxK3f9aQ.js is
 * index-*.js. Bundlers write 8 or more hex digits (webpack) or 8 characters of a larger alphabet
 * (Vite, Rollup, esbuild). A last part of any other length is a name, like widget-chatSupport.js.
 */
function withoutBuildHash(name) {
  const end = name.search(/(?:\.(?:chunk|min|bundle))?\.(?:m?js|css)$/);
  if (end < 0) return name;
  const [, tail = ''] = /[-._]([\da-f]{8,}|[\w-]{8})$/.exec(name.slice(0, end)) ?? [];
  // A word has no digit and no capital inside.
  return /\d|\B[A-Z]/.test(tail) ? `${name.slice(0, end - tail.length)}*${name.slice(end)}` : name;
}

/** A runtime-ux-audit selector without what differs between two builds of the same page. */
export function stableSelector(selector) {
  return withoutPositions(selector)
    .replace(/\bscript:inline\(\d+\)/g, 'script:inline')
    .replace(/(\.(?:m?js|css))\?[^"\s]*/g, '$1')
    .replace(/[^\s"'/?#]+/g, (name) => withoutBuildHash(name));
}

/**
 * What the file calls a page: for a local one its path from the folder of the
 * baseline file, for a served one its address without the host. That holds in
 * another checkout, and on localhost as well as on a preview address.
 * @param {string} target - the page as the audit was given it
 * @param {string} file - the baseline file, as an absolute path
 * @param {string} [cwd]
 * @returns {string}
 */
export function pageName(target, file, cwd = process.cwd()) {
  let path = target;
  let rest = '';
  // A scheme has two characters or more: C:\page.html is a path.
  if (/^[a-z][a-z0-9+.-]+:/i.test(target)) {
    try {
      const url = new URL(target);
      rest = url.search + url.hash;
      if (/^https?:$/.test(url.protocol)) return url.pathname + rest;
      if (url.protocol !== 'file:') return target;
      path = fileURLToPath(url);
    } catch {
      return target; // The audit refuses it in its own words.
    }
  }
  return relative(dirname(file), resolve(cwd, path)).split(sep).join('/') + rest;
}

function invalid(message, fix, cause) {
  return new PreflightError(message, { code: 'BASELINE_INVALID', fix, cause });
}

const RESTORE = 'Restore the file from version control, or delete it and record it again with --update-baseline.';

/** What is wrong with one list of a parsed baseline file, or null. */
function listProblem(audit, list) {
  if (!Array.isArray(list)) return `"${audit}" must be a list`;
  const seen = new Set();
  for (const [i, e] of list.entries()) {
    if (![e?.page, e?.rule, e?.selector].every((v) => typeof v === 'string') || !Number.isInteger(e.count) || e.count < 1) {
      return `${audit}[${i}] must have page, rule and selector as text and count as a whole number from 1 up`;
    }
    if (e.dynamic !== undefined && !(Number.isInteger(e.dynamic) && e.dynamic >= 1 && e.dynamic <= e.count)) {
      return `${audit}[${i}] must have dynamic as a whole number from 1 to its count, or not at all`;
    }
    // Adding the two up would accept more findings than either side of a merge did.
    const key = keyOf(e.page, e.rule, e.selector);
    if (seen.has(key)) return `${audit}[${i}] repeats the page, rule and selector of an earlier entry`;
    seen.add(key);
  }
  return null;
}

/** Read and check the file. With `optional`, a missing one is an empty baseline. */
function readBaseline(file, optional) {
  let data;
  try {
    data = readJsonFile(file);
  } catch (err) {
    if (optional && err.cause?.code === 'ENOENT') return { a11y: [], ux: [] };
    throw invalid(err.message, err.cause instanceof SyntaxError ? RESTORE : 'Check the --baseline path, or record the file with --update-baseline.', err);
  }
  if (data?.schemaVersion !== SCHEMA_VERSION) {
    throw invalid(`${file} has schemaVersion ${JSON.stringify(data?.schemaVersion)}; this version of atelier reads "${SCHEMA_VERSION}".`, `Update atelier if a newer version wrote the file. If not: ${RESTORE}`);
  }
  const problem = listProblem('a11y', data.a11y) ?? listProblem('ux', data.ux);
  if (problem) throw invalid(`${file} is not a valid baseline: ${problem}.`, RESTORE);
  return data;
}

/**
 * Open the baseline for one audit of one page. The audit tells it what it
 * finds, and learns which findings to leave out.
 * @param {'a11y'|'ux'} audit
 * @param {{ url: string, baseline?: string, updateBaseline?: boolean, cwd?: string }} options - as given to the audit
 * @returns {ReturnType<typeof tracker>|null} null when the options ask for no baseline
 * @throws {PreflightError} BASELINE_INVALID when the file is missing, malformed or newer than this
 *   version. An update may start a new file, but it never replaces one that it cannot read.
 *   OUTPUT_OUTSIDE_ROOT when an update would write out of `cwd` through a link.
 */
export function openBaseline(audit, { url, baseline, updateBaseline = false, cwd = process.cwd() }) {
  if (baseline === undefined && !updateBaseline) return null;
  const file = resolve(cwd, baseline ?? DEFAULT_BASELINE);
  if (updateBaseline) resolveOutPath(file, cwd);
  const page = pageName(url, file, cwd);
  const entries = readBaseline(file, updateBaseline)[audit].filter((e) => e.page === page);
  return tracker({ audit, file, cwd, page, entries, update: updateBaseline });
}

function tracker({ audit, file, cwd, page, entries, update }) {
  const tallies = new Map();
  const tally = (rule, selector) => {
    const key = keyOf(rule, selector);
    if (!tallies.has(key)) tallies.set(key, { rule, selector, known: 0, dynamic: 0, found: 0, onlyDynamic: 0, review: 0 });
    return tallies.get(key);
  };
  for (const e of entries) Object.assign(tally(e.rule, e.selector), { known: e.count, dynamic: e.dynamic ?? 0 });
  const ran = new Map();
  let leftOut = 0;

  /** Where the known findings are that the run did not report: up for review, not checked, or gone. */
  const missing = (t) => {
    const all = Math.max(0, t.known - t.found);
    const review = Math.min(all, t.review);
    const notChecked = Math.min(all - review, ran.get(t.rule)?.(t) ?? t.known);
    return { review, notChecked, gone: all - review - notChecked };
  };

  return {
    /** The name of the page in the file. */
    page,
    /** True for an update, which leaves nothing out. */
    update,
    /** How many findings isKnown() left out so far. */
    get leftOut() {
      return leftOut;
    },
    /** How many known findings this run could not look for. They stay in the file. */
    get notChecked() {
      return [...tallies.values()].reduce((sum, t) => sum + missing(t).notChecked, 0);
    },
    /** Count a finding, and say whether to leave it out because the baseline has it. */
    isKnown(rule, selector) {
      const t = tally(rule, selector);
      t.found++;
      if (update || t.found > t.known) return false;
      leftOut++;
      return true;
    },
    /** Count a finding that needs review. The baseline never takes one in, but it is not fixed either. */
    needsReview(rule, selector) {
      tally(rule, selector).review++;
    },
    /** Mark a finding that isKnown() counted as one that a run without --dynamic does not find. */
    onlyDynamic(rule, selector) {
      tally(rule, selector).onlyDynamic++;
    },
    /**
     * Say that a rule ran, so that a known finding it did not report is gone.
     * @param {string} rule
     * @param {(entry: { selector: string, known: number, dynamic: number }) => number} [unseen] - how
     *   many findings of an entry the rule could not have seen in this run; none by default
     */
    ruleRan(rule, unseen = () => 0) {
      ran.set(rule, unseen);
    },
    /** The known findings that are gone. `count` is how many of them. */
    fixed() {
      return [...tallies.values()]
        .map((t) => ({ rule: t.rule, selector: t.selector, count: missing(t).gone }))
        .filter((e) => e.count > 0);
    },
    /** Write what this page has now. The other pages and the other audit keep their entries. */
    save() {
      const mine = [...tallies.values()].map((t) => {
        // What was not checked stays, and so does a known finding that now needs review.
        const { review, notChecked } = missing(t);
        const kept = review + notChecked;
        return { page, rule: t.rule, selector: t.selector, count: t.found + kept, dynamic: t.onlyDynamic + Math.min(t.dynamic, kept) };
      }).filter((e) => e.count > 0);
      // Read again: the other audit may have saved since this one started.
      const data = readBaseline(file, true);
      const next = { ...data, [audit]: [...data[audit].filter((e) => e.page !== page), ...mine] };
      const list = (all) => all
        .map((e) => ({ page: e.page, rule: e.rule, selector: e.selector, count: e.count, ...(e.dynamic ? { dynamic: e.dynamic } : {}) }))
        .sort((a, b) => cmp(a.page, b.page) || cmp(a.rule, b.rule) || cmp(a.selector, b.selector));
      writeFileAtomic(file, `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, a11y: list(next.a11y), ux: list(next.ux) }, null, 2)}\n`, cwd);
    },
  };
}

/**
 * The "Fixed since baseline" section of a report, or '' when there is nothing to list.
 * @param {Array<{ rule: string, selector: string, count: number }>} fixed - from fixed()
 * @param {(text: string) => string} code - the report's own code span: the file can hold any text
 * @returns {string}
 */
export function fixedSection(fixed, code) {
  if (!fixed.length) return '';
  const items = fixed.slice(0, MAX_FIXED)
    .map((e) => `- ${code(e.rule)}${e.selector ? `: ${code(e.selector)}` : ''}${e.count > 1 ? ` (${e.count} findings)` : ''}`);
  if (fixed.length > MAX_FIXED) items.push(`- ... and ${fixed.length - MAX_FIXED} more`);
  return ['## Fixed since baseline', '', 'These known findings are gone. Until `--update-baseline` takes them out of the file, they do not count if they come back.', '', ...items, ''].join('\n');
}

const knownFindings = (n) => `${n} known finding${n === 1 ? '' : 's'}`;

/**
 * What a report says about the known findings, or '' for an update that could check them all.
 * @param {{ update?: boolean, leftOut?: number, notChecked?: number }} baseline - from openBaseline()
 * @returns {string}
 */
export function baselinedText({ update = false, leftOut = 0, notChecked = 0 }) {
  if (update) return notChecked ? `${knownFindings(notChecked)} kept, not checked` : '';
  return `${knownFindings(leftOut)} left out${notChecked ? `, ${notChecked} not checked` : ''}`;
}

/**
 * What a CLI prints about the baseline, or '' when its options ask for none.
 * @param {{ baseline?: string, updateBaseline?: boolean }} options
 * @param {{ baselined?: number, fixed?: Array<{ count: number }>, notChecked?: number }} result
 * @returns {string}
 */
export function baselineLine({ baseline, updateBaseline }, { baselined, fixed, notChecked = 0 }) {
  if (updateBaseline) {
    const kept = baselinedText({ update: true, notChecked });
    return `Baseline written to: ${resolve(baseline ?? DEFAULT_BASELINE)}\n${kept && `Baseline: ${kept}\n`}`;
  }
  if (baseline === undefined) return '';
  const gone = fixed.reduce((sum, e) => sum + e.count, 0);
  return `Baseline: ${knownFindings(baselined)} left out, ${gone} fixed${notChecked ? `, ${notChecked} not checked` : ''}\n`;
}
