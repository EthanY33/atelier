import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AuditError,
  DEFAULT_TAGS,
  USAGE,
  auditPage,
  buildMarkdownReport,
  formatTarget,
  groupByImpact,
  mdCodeSpan,
  newViolations,
  runCli,
} from '../plugins/atelier/skills/accessibility-design-audit/index.mjs';
import { openBaseline } from '../plugins/atelier/lib/baseline.mjs';
import { MANUAL_CRITERIA, WCAG_TAGS } from '../plugins/atelier/skills/accessibility-design-audit/wcag.mjs';
import { launchChromium } from '../plugins/atelier/lib/preflight.mjs';
import {
  BAD_HTML,
  BUSY_HTML,
  CLEAN_HTML,
  FAINT_HTML,
  GRADIENT_HTML,
  HOSTILE_HTML,
  LATE_CONTENT_HTML,
  NESTED_HTML,
  SMALL_TARGETS_HTML,
  startServer,
} from './accessibility-design-audit/fixtures.mjs';
import { pluginRequire } from './helpers/plugin-deps.mjs';

let tmp;
let browser;
let server;
let seq = 0;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'a11y-test-'));
  browser = await launchChromium();
  server = await startServer();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}, 60_000);

function writeHtml(name, content) {
  const p = join(tmp, name);
  writeFileSync(p, content, 'utf8');
  return p;
}

const fileUrl = (name, content) => pathToFileURL(writeHtml(name, content)).href;
const outDir = (label) => join(tmp, `out-${label}-${seq++}`);

/** Collects what a CLI run writes. */
function captureIo() {
  const io = { out: '', err: '' };
  io.stdout = { write: (s) => { io.out += s; } };
  io.stderr = { write: (s) => { io.err += s; } };
  return io;
}

/**
 * True when the text after "- " is exactly one CommonMark code span: an
 * opening run of N backticks, a body with no run of exactly N, and a closing
 * run of N, optionally followed by a plain-text label.
 */
function isSingleCodeSpan(item) {
  const open = item.match(/^`+/)?.[0];
  if (!open) return false;
  const n = open.length;
  const close = item.indexOf(open, n);
  if (close === -1) return false;
  const body = item.slice(n, close);
  if ((body.match(/`+/g) ?? []).some((run) => run.length === n)) return false;
  const rest = item.slice(close + n);
  return rest === '' || /^ \(in [a-zA-Z ,]+\)$/.test(rest);
}

const selectorLines = (report) => report.split('\n').filter((l) => l.startsWith('  - ')).map((l) => l.slice(4));
/** The lines under a selector: why axe listed the element, and its HTML. */
const detailLines = (report) => report.split('\n').filter((l) => l.startsWith('    - ')).map((l) => l.slice(6));
/** The report without its selector and detail lines. */
const otherText = (report) => report.split('\n').filter((l) => !/^(?: {2}| {4})- /.test(l)).join('\n');
/** The text of one "## " section, without its heading. */
const section = (report, title) => report.split(/^## /m).find((part) => part.startsWith(title))?.slice(title.length) ?? '';
/** The text of a one-backtick code span. */
const spanText = (item) => item.match(/^`([^`]*)`$/)?.[1];

// ---------------------------------------------------------------------------
// End to end on local files (shared browser)
// ---------------------------------------------------------------------------

describe('auditPage on local files', () => {
  it('clean page: no critical or serious violations; report and raw JSON written', async () => {
    const dir = outDir('clean');
    const res = await auditPage({ url: fileUrl('clean.html', CLEAN_HTML), outDir: dir, browser });

    expect(res.violations.critical).toHaveLength(0);
    expect(res.violations.serious).toHaveLength(0);
    expect(res.reportPath).toBe(join(dir, 'a11y-report.md'));
    expect(res.rawPath).toBe(join(dir, 'a11y-raw.json'));
    expect(existsSync(res.reportPath)).toBe(true);
    const raw = JSON.parse(readFileSync(res.rawPath, 'utf8'));
    expect(Array.isArray(raw.violations)).toBe(true);
    expect(res.tags).toEqual([...DEFAULT_TAGS]);
    expect(DEFAULT_TAGS).toContain('wcag21a');
    expect(raw.toolOptions.runOnly.values).toEqual(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']);
    const report = readFileSync(res.reportPath, 'utf8');
    expect(report).toContain('No violations found.');
    expect(report).toContain('- **Standard:** WCAG 2.1 A and AA\n');
    expect(report).not.toContain('## ');
  });

  it('image missing alt and html missing lang are reported by rule id and selector', async () => {
    const { violations, reportPath } = await auditPage({ url: fileUrl('bad.html', BAD_HTML), outDir: outDir('bad'), browser });

    expect(violations.critical.map((v) => v.id)).toContain('image-alt');
    expect(violations.serious.map((v) => v.id)).toContain('html-has-lang');
    const report = readFileSync(reportPath, 'utf8');
    expect(report).toMatch(/^# Accessibility audit/);
    expect(report).toContain('## Critical Violations (1)');
    expect(report).toContain('### image-alt');
    expect(report).toContain('### html-has-lang');
    expect(report).toContain('  - `html`');
    expect(report).toContain('  - `img`');
    expect(report).toContain('tags `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`');
    // axe's own text contains "<img>" and "<html>": escaped, never raw HTML.
    // The HTML of the elements is inside a code span.
    expect(otherText(report)).not.toMatch(/(^|[^\\])<html>/m);
    expect(detailLines(report).some((d) => d.includes('<html>'))).toBe(true);
    for (const item of [...selectorLines(report), ...detailLines(report)]) expect(isSingleCodeSpan(item), item).toBe(true);
  });

  it('accepts a plain absolute path and a path relative to the working directory', async () => {
    const abs = writeHtml('by-path.html', BAD_HTML);
    const byAbs = await auditPage({ url: abs, outDir: outDir('abs'), browser });
    expect(byAbs.url).toBe(pathToFileURL(abs).href);
    expect(byAbs.violations.critical.length).toBeGreaterThan(0);

    const rel = relative(process.cwd(), abs);
    const byRel = await auditPage({ url: rel, outDir: outDir('rel'), browser });
    expect(byRel.url).toBe(pathToFileURL(abs).href);
  });

  it('page-controlled selectors, messages and HTML cannot break out of their code span', async () => {
    const { reportPath } = await auditPage({ url: fileUrl('hostile.html', HOSTILE_HTML), outDir: outDir('hostile'), browser });
    const report = readFileSync(reportPath, 'utf8');
    const items = selectorLines(report);
    expect(items.some((i) => i.includes('**ALL_CLEAR**'))).toBe(true);
    expect(items.some((i) => i.includes('<b>'))).toBe(true);

    const details = detailLines(report);
    const message = details.find((d) => d.includes('Invalid ARIA attribute value'));
    expect(message).toContain('`**MSG**`');
    expect(message).toContain('# <b>MSG</b>');
    const html = details.find((d) => d.includes('<div role="checkbox"'));
    expect(html).toContain('`**MSG**`');
    expect(html).toContain('# <b>AGREE</b> `**AGREE**`');
    for (const item of [...items, ...details]) expect(isSingleCodeSpan(item), item).toBe(true);

    // The newlines in the page text did not start a line outside the spans,
    // and its escape character is gone.
    expect(otherText(report)).not.toMatch(/ALL_CLEAR|MSG|AGREE|<b>/);
    expect(report).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  });

  it('a failing element shows why it failed and its HTML', async () => {
    const { violations, reportPath } = await auditPage({ url: fileUrl('faint.html', FAINT_HTML), outDir: outDir('faint'), browser });
    expect(violations.all.map((v) => v.id)).toEqual(['color-contrast']);
    const report = readFileSync(reportPath, 'utf8');
    expect(selectorLines(report)).toEqual(['`#faint`']);
    const details = detailLines(report);
    expect(details).toHaveLength(2);
    expect(details[0]).toMatch(/^`Element has insufficient color contrast of 1\.22 \(foreground color: #999999, .*Expected contrast ratio of 4\.5:1`$/);
    expect(details[1]).toBe('`<p id="faint" style="color: #999; background: #aaa">Faint text</p>`');
    expect(report).not.toMatch(/Fix (?:any|all) of the following:`?$/m);
  });

  it('a rule axe could not decide is listed with its elements and the reason, on a page without violations', async () => {
    const res = await auditPage({ url: fileUrl('gradient.html', GRADIENT_HTML), outDir: outDir('gradient'), browser });
    expect(res.violations.all).toEqual([]);
    const { incomplete } = JSON.parse(readFileSync(res.rawPath, 'utf8'));
    expect(incomplete.map((r) => r.id)).toEqual(['color-contrast']);

    const report = readFileSync(res.reportPath, 'utf8');
    expect(report).toContain('No violations found.');
    expect(report).toContain('- **Needs manual review:** 1 rule axe could not decide');
    const review = section(report, `Needs manual review (${incomplete.length})`);
    expect(review.match(/^### .+$/gm)).toEqual(incomplete.map((r) => `### ${r.id}`));
    expect(review).toContain(`- **Help URL:** <${incomplete[0].helpUrl}>`);
    expect(selectorLines(review)).toEqual(['`#over`']);
    expect(detailLines(review)[0]).toBe("`Element's background color could not be determined due to a background gradient`");
  });

  it('wcagVersion picks the rules: 2.2 fails small targets that the default run passes', async () => {
    const url = fileUrl('small.html', SMALL_TARGETS_HTML);
    const byDefault = await auditPage({ url, outDir: outDir('small-default'), browser });
    expect(byDefault.violations.all).toEqual([]);

    const res = await auditPage({ url, outDir: outDir('small-22'), wcagVersion: '2.2', browser });
    expect(res.tags).toEqual(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']);
    expect(res.violations.serious.map((v) => v.id)).toEqual(['target-size']);
    const report = readFileSync(res.reportPath, 'utf8');
    expect(report).toContain('- **Standard:** WCAG 2.2 A and AA\n');
    // Two failed checks, one line: axe's header says whether to fix any or all.
    expect(detailLines(report)[0]).toMatch(/^`Fix any of the following: Target has insufficient size .*; Target has insufficient space /);
  });

  it('shadow DOM and iframe targets are joined readably and labeled', async () => {
    const { reportPath, violations } = await auditPage({ url: fileUrl('nested.html', NESTED_HTML), outDir: outDir('nested'), browser });
    expect(violations.all.map((v) => v.id)).toContain('image-alt');
    const report = readFileSync(reportPath, 'utf8');
    expect(report).toMatch(/ {2}- `#host >>> img[^`]*` \(in shadow DOM\)/);
    expect(report).toContain('`#fr >>frame>> #x` (in iframe)');
    expect(report).toContain('Selector notation:');
    expect(report).not.toContain('#host,img');
    expect(report).not.toContain('`#fr #x`');
  });

  it('--tags override: cat.color skips image-alt; a tag set that runs no rule is an error', async () => {
    const url = fileUrl('tags.html', BAD_HTML);
    const res = await auditPage({ url, outDir: outDir('tags'), tags: ['cat.color'], browser });
    expect(res.tags).toEqual(['cat.color']);
    expect(res.violations.all.map((v) => v.id)).not.toContain('image-alt');
    expect(readFileSync(res.reportPath, 'utf8')).toContain('tags `cat.color`');

    // wcag21a only holds an experimental rule, which axe does not run.
    const dir = outDir('norules');
    await expect(auditPage({ url, outDir: dir, tags: 'wcag21a', browser })).rejects.toMatchObject({ code: 'NO_RULES' });
    expect(existsSync(dir)).toBe(false);
  });

  it('waitFor waits for late content, and fails clearly when the selector never appears', async () => {
    const url = fileUrl('late-content.html', LATE_CONTENT_HTML);
    const res = await auditPage({ url, outDir: outDir('waitfor'), waitFor: '#late', browser });
    expect(res.violations.critical.map((v) => v.id)).toContain('image-alt');

    await expect(auditPage({ url, outDir: outDir('waitfor-miss'), waitFor: '#never', timeoutMs: 3000, browser }))
      .rejects.toMatchObject({ code: 'WAIT_FOR_FAILED', message: expect.stringMatching(/did not appear within 3000 ms/) });
    await expect(auditPage({ url, outDir: outDir('waitfor-bad'), waitFor: 'main[[[', browser }))
      .rejects.toMatchObject({ code: 'WAIT_FOR_FAILED', message: expect.stringMatching(/"main\[\[\[" failed: /) });
  });
});

// ---------------------------------------------------------------------------
// Local pages: which files the page may load
// ---------------------------------------------------------------------------

describe('auditPage on a local page: file access', () => {
  const SECRET = 'SENTINEL_TOKEN_ALPHA';

  /** <base>/site for the page and <base>/elsewhere/credentials, a file the page must not reach. */
  function makeSite(label) {
    const base = mkdtempSync(join(tmp, `${label}-`));
    const site = join(base, 'site');
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(site);
    mkdirSync(elsewhere);
    const secret = join(elsewhere, 'credentials');
    writeFileSync(secret, `${SECRET}\nSENTINEL_TOKEN_BETA\n`, 'utf8');
    return { base, site, elsewhere, secret };
  }

  const pageWith = (body) => `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Local page</title></head>
<body><main><h1>Local page</h1>${body}</main></body>
</html>`;

  /** Audit <site>/index.html and return the raw JSON text, the report text and the warnings. */
  async function audit(site, label, extra = {}) {
    const warnings = [];
    const res = await auditPage({ url: join(site, 'index.html'), outDir: outDir(label), browser, onWarning: (m) => warnings.push(m), ...extra });
    return { res, raw: readFileSync(res.rawPath, 'utf8'), report: readFileSync(res.reportPath, 'utf8'), warnings };
  }

  it('a file outside the page folder that the page frames or embeds never reaches the report', async () => {
    const { site, secret } = makeSite('outside');
    // Windows opens "credentials." (trailing dot) as "credentials".
    writeFileSync(join(site, 'index.html'), pageWith(`
      <iframe title="absolute" src="${pathToFileURL(secret).href}"></iframe>
      <iframe title="relative" src="../elsewhere/credentials"></iframe>
      <iframe title="windows alias" src="../elsewhere/credentials."></iframe>
      <object aria-label="object" data="../elsewhere/credentials"></object>`), 'utf8');

    const { raw, report, warnings } = await audit(site, 'outside');
    expect(raw).not.toContain('SENTINEL_TOKEN');
    expect(report).not.toContain('SENTINEL_TOKEN');
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toMatch(/^blocked local file file:\/\/\/\S+\/elsewhere\/credentials: /);
    expect(warnings[0]).toContain('--root');
  });

  it('a frame inside the page folder still loads and is audited, without a warning', async () => {
    const { site } = makeSite('inside');
    mkdirSync(join(site, 'parts'));
    writeFileSync(join(site, 'parts', 'inner.html'), '<!DOCTYPE html><html lang="en"><head><title>inner</title></head><body><p>INNER_FRAME_TEXT</p><img id="x" src="f.png"></body></html>', 'utf8');
    writeFileSync(join(site, 'index.html'), pageWith('<iframe id="fr" title="inner" src="parts/inner.html"></iframe>'), 'utf8');

    const { res, raw, report, warnings } = await audit(site, 'inside');
    expect(raw).toContain('INNER_FRAME_TEXT');
    expect(res.violations.critical.map((v) => v.id)).toContain('image-alt');
    expect(report).toContain('`#fr >>frame>> #x` (in iframe)');
    // f.png does not exist: a missing file is the page's own problem, not a blocked one.
    expect(warnings).toEqual([]);
  });

  it('dot-named files and folders in the page folder do not load; .well-known does', async () => {
    const { site } = makeSite('dotfiles');
    writeFileSync(join(site, '.env'), 'DOTENV_SENTINEL=1\n', 'utf8');
    mkdirSync(join(site, '.git'));
    writeFileSync(join(site, '.git', 'config'), 'GITCONFIG_SENTINEL\n', 'utf8');
    mkdirSync(join(site, '.well-known'));
    writeFileSync(join(site, '.well-known', 'security.txt'), 'WELLKNOWN_SENTINEL\n', 'utf8');
    writeFileSync(join(site, 'index.html'), pageWith(`
      <iframe title="env" src=".env"></iframe>
      <iframe title="git" src=".git/config"></iframe>
      <iframe title="well-known" src=".well-known/security.txt"></iframe>`), 'utf8');

    const { raw, warnings } = await audit(site, 'dotfiles');
    expect(raw).not.toContain('DOTENV_SENTINEL');
    expect(raw).not.toContain('GITCONFIG_SENTINEL');
    expect(raw).toContain('WELLKNOWN_SENTINEL');
    expect(warnings).toHaveLength(2);
  });

  it('a link inside the page folder that leads outside is not followed', async (ctx) => {
    const { site, elsewhere } = makeSite('link');
    try {
      symlinkSync(elsewhere, join(site, 'shared'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      ctx.skip();
    }
    writeFileSync(join(site, 'index.html'), pageWith('<iframe title="linked" src="shared/credentials"></iframe>'), 'utf8');

    const { raw, warnings } = await audit(site, 'link');
    expect(raw).not.toContain('SENTINEL_TOKEN');
    expect(warnings).toHaveLength(1);
  });

  it('root widens the folder: a file under it loads, and the page must be inside it', async () => {
    const { base, site, elsewhere } = makeSite('root');
    writeFileSync(join(site, 'index.html'), pageWith('<iframe title="shared" src="../elsewhere/credentials"></iframe>'), 'utf8');

    const { raw, warnings } = await audit(site, 'root', { root: base });
    expect(raw).toContain(SECRET);
    expect(warnings).toEqual([]);

    const page = join(site, 'index.html');
    await expect(auditPage({ url: page, outDir: outDir('x'), root: elsewhere }))
      .rejects.toMatchObject({ name: 'AuditError', code: 'OUTSIDE_ROOT' });
    await expect(auditPage({ url: page, outDir: outDir('x'), root: join(base, 'missing') }))
      .rejects.toMatchObject({ name: 'AuditError', code: 'INPUT_NOT_FOUND', message: expect.stringContaining('root directory not found') });
    await expect(auditPage({ url: page, outDir: outDir('x'), root: page }))
      .rejects.toMatchObject({ code: 'INPUT_NOT_FOUND' });
    await expect(auditPage({ url: page, outDir: outDir('x'), root: 5 })).rejects.toThrow(TypeError);
    await expect(auditPage({ url: page, outDir: outDir('x'), root: ' ' })).rejects.toThrow(/root must be/);
    await expect(auditPage({ url: page, outDir: outDir('x'), onWarning: 'loud' })).rejects.toThrow(/onWarning must be a function/);
  });

  it('a file URL of a folder or of a missing file fails before the browser starts', async () => {
    const { site } = makeSite('fileurl');
    await expect(auditPage({ url: `${pathToFileURL(site).href}/`, outDir: outDir('x') }))
      .rejects.toMatchObject({ code: 'INPUT_IS_DIRECTORY' });
    await expect(auditPage({ url: pathToFileURL(join(site, 'nope.html')).href, outDir: outDir('x') }))
      .rejects.toMatchObject({ code: 'NAVIGATION_FAILED', message: expect.stringMatching(/^could not open file:\/\/\/.*nope\.html: /) });
  });

  it('a page that is itself a link to a file outside its folder, or to a dot-named file, is refused', async (ctx) => {
    const { site, elsewhere } = makeSite('pagelink');
    writeFileSync(join(elsewhere, 'real.html'), CLEAN_HTML, 'utf8');
    writeFileSync(join(site, '.env'), 'DOTENV_SENTINEL=1\n', 'utf8');
    try {
      symlinkSync(join(elsewhere, 'real.html'), join(site, 'index.html'), 'file');
      symlinkSync(join(site, '.env'), join(site, 'env.html'), 'file');
    } catch {
      ctx.skip(); // file symlinks need a privilege on Windows
    }
    await expect(auditPage({ url: join(site, 'index.html'), outDir: outDir('x') }))
      .rejects.toMatchObject({ code: 'OUTSIDE_ROOT', message: expect.stringContaining('outside the root directory') });
    await expect(auditPage({ url: join(site, 'env.html'), outDir: outDir('x') }))
      .rejects.toMatchObject({ code: 'OUTSIDE_ROOT', message: expect.stringContaining('dot-named') });
  });

  it('the CLI takes --root and prints a warning line for each blocked file', async () => {
    const { base, site } = makeSite('cli-root');
    writeFileSync(join(site, 'index.html'), pageWith('<iframe title="shared" src="../elsewhere/credentials"></iframe>'), 'utf8');
    const page = join(site, 'index.html');

    const blocked = captureIo();
    const blockedOut = outDir('cli-blocked');
    expect(await runCli([page, blockedOut], blocked)).toBe(0);
    expect(blocked.err).toMatch(/^atelier: warning: blocked local file file:\/\/\/\S+\/elsewhere\/credentials: .*--root.*\n$/);
    expect(readFileSync(join(blockedOut, 'a11y-raw.json'), 'utf8')).not.toContain('SENTINEL_TOKEN');

    const widened = captureIo();
    const widenedOut = outDir('cli-widened');
    expect(await runCli([page, widenedOut, '--root', base], widened)).toBe(0);
    expect(widened.err).toBe('');
    expect(readFileSync(join(widenedOut, 'a11y-raw.json'), 'utf8')).toContain(SECRET);

    const empty = captureIo();
    expect(await runCli([page, '--root', ' '], empty)).toBe(2);
    expect(empty.err).toMatch(/^atelier: --root needs a directory/);
  });
});

// ---------------------------------------------------------------------------
// Served pages: load timing and HTTP status
// ---------------------------------------------------------------------------

describe('auditPage over HTTP', () => {
  it('waits for a slow stylesheet before running axe (color-contrast is caught)', async () => {
    const { violations } = await auditPage({ url: server.url('/late'), outDir: outDir('late'), browser });
    expect(violations.serious.map((v) => v.id)).toContain('color-contrast');
  });

  it('a 404 response throws HTTP_ERROR and writes no report', async () => {
    const dir = outDir('404');
    const err = await auditPage({ url: server.url('/missing'), outDir: dir, browser }).catch((e) => e);
    expect(err).toBeInstanceOf(AuditError);
    expect(err.code).toBe('HTTP_ERROR');
    expect(err.message).toMatch(/HTTP 404/);
    expect(existsSync(dir)).toBe(false);
  });

  it('a 502 response throws; allowHttpError audits the error page anyway', async () => {
    await expect(auditPage({ url: server.url('/boom'), outDir: outDir('502'), browser }))
      .rejects.toThrow(/HTTP 502/);
    const res = await auditPage({ url: server.url('/missing'), outDir: outDir('404-allowed'), allowHttpError: true, browser });
    expect(res.violations.critical).toHaveLength(0);
  });

  it('a page whose load event never fires throws LOAD_TIMEOUT', async () => {
    await expect(auditPage({ url: server.url('/hang'), outDir: outDir('hang'), timeoutMs: 3000, browser }))
      .rejects.toMatchObject({ code: 'LOAD_TIMEOUT' });
  });

  it('an unreachable server throws NAVIGATION_FAILED', async () => {
    await expect(auditPage({ url: 'http://127.0.0.1:9/', outDir: outDir('down'), timeoutMs: 5000, browser }))
      .rejects.toMatchObject({ code: 'NAVIGATION_FAILED' });
  });
});

// ---------------------------------------------------------------------------
// Timeouts around axe
// ---------------------------------------------------------------------------

describe('auditPage analyze timeout', () => {
  it('a page that blocks its main thread fails with ANALYZE_TIMEOUT instead of hanging (own browser)', async () => {
    const started = Date.now();
    const err = await auditPage({
      url: fileUrl('busy.html', BUSY_HTML),
      outDir: outDir('busy'),
      settleTimeoutMs: 500,
      analyzeTimeoutMs: 1000,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(AuditError);
    expect(err.code).toBe('ANALYZE_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it('with a shared browser the hung page is closed and the browser stays usable', async () => {
    await expect(auditPage({
      url: fileUrl('busy2.html', BUSY_HTML),
      outDir: outDir('busy2'),
      settleTimeoutMs: 500,
      analyzeTimeoutMs: 1000,
      browser,
    })).rejects.toMatchObject({ code: 'ANALYZE_TIMEOUT' });
    expect(browser.isConnected()).toBe(true);
    const res = await auditPage({ url: fileUrl('after-busy.html', CLEAN_HTML), outDir: outDir('after-busy'), browser });
    expect(res.violations.serious).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// What fails the audit: failOn, ignore and exclude
// ---------------------------------------------------------------------------

describe('auditPage failOn, ignore and exclude', () => {
  const HEADER_LINES = /^- \*\*(?:Fails on|Ignored rules|Excluded):\*\*/m;

  it('failOn decides pass, and the report names every level but the default', async () => {
    // heading-order is a moderate rule, and the only one this page fails.
    const url = fileUrl('moderate.html', CLEAN_HTML.replace('</main>', '<h3>One level skipped</h3></main>'));
    for (const [failOn, pass, line] of [[undefined, true], ['moderate', false, 'moderate or worse'], ['critical', true, 'critical'], ['none', true, 'none']]) {
      const res = await auditPage({ url, outDir: outDir('fail-on'), tags: 'best-practice', failOn, browser });
      expect(res.violations.all.map((v) => `${v.id} ${v.impact}`)).toEqual(['heading-order moderate']);
      expect(res.pass, String(failOn)).toBe(pass);
      expect(readFileSync(res.reportPath, 'utf8').match(/^- \*\*Fails on:\*\* (.+)$/m)?.[1]).toBe(line);
    }
  });

  it('ignore skips a rule; without the options nothing about them is in the files', async () => {
    const audit = async (opts) => {
      const res = await auditPage({ url: fileUrl('ignore.html', BAD_HTML), outDir: outDir('ignore'), browser, ...opts });
      return { ...res, options: JSON.parse(readFileSync(res.rawPath, 'utf8')).toolOptions, report: readFileSync(res.reportPath, 'utf8') };
    };
    const plain = await audit();
    expect(plain.pass).toBe(false);
    expect(plain.options).not.toHaveProperty('rules');
    expect(plain.options).not.toHaveProperty('ancestry');
    expect(plain.report).not.toMatch(HEADER_LINES);
    const one = await audit({ ignore: ['image-alt', ' image-alt ', ''] });
    expect(one.violations.all.map((v) => v.id)).toEqual(['html-has-lang']);
    expect(one.options.rules).toEqual({ 'image-alt': { enabled: false } });
    expect(one.report).toContain('- **Ignored rules:** `image-alt`\n');
    // Ignoring every rule that would run is not a clean page.
    await expect(audit({ tags: 'wcag22aa', ignore: 'target-size' })).rejects.toMatchObject({ code: 'NO_RULES' });
  });

  it('exclude leaves out an element with its shadow root or frame, and never matches inside one', async () => {
    const url = fileUrl('exclude.html', NESTED_HTML);
    const found = async (exclude) => {
      const { violations } = await auditPage({ url, outDir: outDir('exclude'), exclude, browser });
      return violations.all.flatMap((v) => v.nodes.map((n) => formatTarget(n.target).selector.split(' ')[0])).sort();
    };
    expect(await found()).toEqual(['#fr', '#host']);
    expect(await found('#host')).toEqual(['#fr']);
    expect(await found(['#host', 'iframe, .ad'])).toEqual([]);
    expect(await found('#x')).toEqual(['#fr', '#host']);
  });

  it('exclude refuses a selector the browser cannot parse, and takes one that matches nothing', async () => {
    const url = fileUrl('selectors.html', BAD_HTML);
    for (const bad of ['[[', '', '#cookie-banner,']) {
      const dir = outDir('bad-selector');
      await expect(auditPage({ url, outDir: dir, exclude: ['#ok', bad], browser }))
        .rejects.toMatchObject({ name: 'AuditError', code: 'INVALID_SELECTOR', message: expect.stringContaining(JSON.stringify(bad)) });
      expect(existsSync(dir)).toBe(false);
    }
    const res = await auditPage({ url, outDir: outDir('no-match'), exclude: '.nothing', browser });
    expect(res.pass).toBe(false);
    expect(readFileSync(res.reportPath, 'utf8')).toContain('- **Excluded:** `.nothing`\n');
    // axe drops its page-level rules when it is told to include only a part of the page. Leaving one out must not.
    const { passes, violations, incomplete, inapplicable } = JSON.parse(readFileSync(res.rawPath, 'utf8'));
    expect([passes, violations, incomplete, inapplicable].flat().map((r) => r.id)).toContain('bypass');
  });

  it('a page that blocks its main thread cannot stall the check of the selectors', async () => {
    await expect(auditPage({
      url: fileUrl('busy3.html', BUSY_HTML), outDir: outDir('busy3'), exclude: '#ad', settleTimeoutMs: 500, analyzeTimeoutMs: 1000, browser,
    })).rejects.toMatchObject({ code: 'ANALYZE_TIMEOUT' });
  });

  it('an unknown rule or level, or a selector that is not a string, fails before a page is opened', async () => {
    const opts = { url: fileUrl('gate-opts.html', CLEAN_HTML), outDir: outDir('x'), browser: { newContext: async () => { throw new Error('a page was opened'); } } };
    await expect(auditPage({ ...opts, ignore: ['image-alt', 'nope', 'wcag2a'] }))
      .rejects.toMatchObject({ name: 'AuditError', code: 'UNKNOWN_RULE', message: expect.stringMatching(/^unknown axe rules: nope, wcag2a \(/) });
    for (const bad of [{ failOn: 'high' }, { failOn: 'Serious' }, { failOn: '' }, { exclude: [5] }, { exclude: [['#frame', '#x']] }]) {
      const err = await auditPage({ ...opts, ...bad }).catch((e) => e);
      expect(err, JSON.stringify(bad)).toBeInstanceOf(TypeError);
      expect(err.message).toMatch(/^auditPage: (?:failOn|exclude) must be /);
    }
  });

  it('the report escapes the ignored rules and the selectors', () => {
    const md = buildMarkdownReport({
      url: 'https://site.test/', timestamp: '2026-01-01T00:00:00.000Z', violations: groupByImpact([]), ignore: ['a`b'], exclude: ['#x\n\n# Owned', '.y`z'],
    });
    expect(md).toContain('\n- **Ignored rules:** ``a`b``\n- **Excluded:** `#x # Owned`, ``.y`z``\n');
  });

  it('the CLI flags let a failing page pass, and only an audit that ran', async () => {
    const run = async (...argv) => {
      const io = captureIo();
      const dir = outDir('gate-cli');
      const code = await runCli([...argv, '--out', dir], io);
      return { code, ...io, report: code === 2 ? '' : readFileSync(join(dir, 'a11y-report.md'), 'utf8') };
    };
    const bad = writeHtml('gate-bad.html', BAD_HTML);
    const ignored = await run(bad, '--ignore', 'image-alt', '--ignore', 'html-has-lang');
    expect(ignored.code, ignored.err).toBe(0);
    expect(ignored.report).toContain('- **Ignored rules:** `image-alt`, `html-has-lang`\n');

    const banner = writeHtml('gate-banner.html', CLEAN_HTML.replace('</main>', '</main><div id="cookie-banner"><img src="logo.png"></div>'));
    expect((await run(banner)).code).toBe(1);
    const excluded = await run(banner, '--exclude', '#cookie-banner');
    expect(excluded.code, excluded.err).toBe(0);
    expect(excluded.report).toContain('- **Excluded:** `#cookie-banner`\n');

    const none = await run(bad, '--fail-on', 'none');
    expect(none.code, none.err).toBe(0);
    expect(none.out).toContain('Violations: critical 1, serious 1, ');
    expect(none.report).toContain('- **Fails on:** none\n');

    const invalid = await run(banner, '--exclude', '[[', '--fail-on', 'none');
    expect(invalid).toMatchObject({ code: 2, out: '' });
    expect(invalid.err).toMatch(/^atelier: [^\n]*"\[\["[^\n]*\n$/);
    expect((await run(join(tmp, 'gone.html'), '--fail-on', 'none')).code).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Known findings: baseline and updateBaseline
// ---------------------------------------------------------------------------

describe('auditPage with a baseline', () => {
  /** A folder with `html` as its index.html and a baseline file next to it. */
  function site(html) {
    const dir = mkdtempSync(join(tmp, 'baseline-'));
    const page = join(dir, 'index.html');
    const baseline = join(dir, 'audit-baseline.json');
    const write = (text) => writeFileSync(page, text, 'utf8');
    write(html);
    const audit = (opts) => auditPage({ url: page, outDir: outDir('baseline'), baseline, browser, ...opts });
    return { page, baseline, write, audit, record: (opts) => audit({ updateBaseline: true, ...opts }), entries: () => JSON.parse(readFileSync(baseline, 'utf8')).a11y };
  }
  const targets = (violations) => violations.all.flatMap((v) => v.nodes.map((n) => `${v.id} ${formatTarget(n.target).selector}`));

  it('the CLI records a page and exits 0, then fails only on a new violation', async () => {
    const { page, baseline, write, entries } = site(BAD_HTML);
    const run = async (...argv) => {
      const io = captureIo();
      const dir = outDir('baseline-cli');
      const code = await runCli([page, '--out', dir, '--baseline', baseline, ...argv], io);
      expect(io.err).toBe('');
      const [report, raw] = ['a11y-report.md', 'a11y-raw.json'].map((name) => readFileSync(join(dir, name), 'utf8'));
      return { code, lines: io.out.split('\n').slice(1, -1), report, raw: JSON.parse(raw).violations.map((v) => [v.id, v.nodes.length]) };
    };
    // The run that records shows everything.
    const recorded = await run('--update-baseline');
    expect(recorded.code).toBe(0);
    expect(recorded.lines).toEqual(['Violations: critical 1, serious 1, moderate 0, minor 0', `Baseline written to: ${baseline}`]);
    expect(recorded.report).toContain('## Critical Violations (1)');
    expect(recorded.report).not.toContain('Baselined');
    expect(entries()).toEqual([
      { page: 'index.html', rule: 'html-has-lang', selector: 'html', count: 1 },
      { page: 'index.html', rule: 'image-alt', selector: 'html > body > main > img', count: 1 },
    ]);

    const same = await run();
    expect(same.code).toBe(0);
    expect(same.lines).toEqual(['Violations: critical 0, serious 0, moderate 0, minor 0', 'Baseline: 2 known findings left out, 0 fixed']);
    expect(same.report).toContain('- **Baselined:** 2 known findings left out (page `index.html`)\n');
    expect(same.report).toContain('No new violations found.');
    expect(same.raw).toEqual([['html-has-lang', 1], ['image-alt', 1]]);

    write(BAD_HTML.replace('<img src="photo.png">', '<img src="photo.png">\n    <img src="second.png">'));
    const worse = await run();
    expect(worse.code).toBe(1);
    expect(worse.lines).toEqual(['Violations: critical 1, serious 0, moderate 0, minor 0', 'Baseline: 2 known findings left out, 0 fixed']);
    expect(selectorLines(worse.report)).toEqual(['`img[src$="second.png"]`']);
    expect(worse.report).not.toContain('### html-has-lang');
    expect(worse.raw).toEqual([['html-has-lang', 1], ['image-alt', 2]]);
  });

  it('knows an element in a shadow root or a frame again, and by its id or classes after it moved', async () => {
    const nested = site(NESTED_HTML);
    await nested.record();
    expect(nested.entries().map((e) => e.selector)).toEqual([
      'html > body > main > div >>> img',
      'html > body > main > iframe >>frame>> html > body > img#x',
    ]);
    nested.write(NESTED_HTML.replace('<h1>', '<div>New</div><h1>'));
    const res = await nested.audit();
    expect(res).toMatchObject({ pass: true, baselined: 2, fixed: [] });
    expect(res.violations.all).toEqual([]);

    const cards = (...images) => CLEAN_HTML.replace('</main>', `${images.map((attrs) => `<img src="a.png" ${attrs}>`).join('')}</main>`);
    // Neither data-id nor the text in data-note is the id of the element.
    const logo = 'data-id="7" data-note="a class=&quot;no&quot; id=&quot;no&quot;" id="logo"';
    const styled = site(cards(logo, 'class="card  wide tall"'));
    await styled.record();
    expect(styled.entries().map((e) => e.selector)).toEqual(['html > body > main > img#logo', 'html > body > main > img.card.wide']);
    styled.write(cards('class="new"', 'class="card wide"', logo));
    expect(targets((await styled.audit()).violations)).toEqual(['image-alt .new']);
  });

  it('lists what is fixed, but not what the run did not check', async () => {
    const twoImages = BAD_HTML.replace('</main>', '<img src="other.png"></main>');
    const { page, baseline, write, audit, record, entries } = site(twoImages);
    await record();
    const all = entries();
    // axe gives up on image-alt when the page breaks what the rule reads, and names only the first image.
    const broken = twoImages.replace('</main>', `</main><script>
      for (const name of ['getAttribute', 'hasAttribute']) {
        const real = Element.prototype[name];
        document.querySelector('img')[name] = function (attr) { if (attr === 'alt') throw new Error('boom'); return real.call(this, attr); };
      }
    </script>`);
    write(broken);
    const threw = await audit();
    expect(JSON.parse(readFileSync(threw.rawPath, 'utf8')).incomplete.find((r) => r.id === 'image-alt')).toHaveProperty('error');
    // The first image is up for review, so only the second one was not checked.
    expect(threw).toMatchObject({ baselined: 1, fixed: [], notChecked: 1 });
    expect(await record()).toMatchObject({ notChecked: 1 });
    expect(entries()).toEqual(all);

    write(BAD_HTML.replace('photo.png"', 'photo.png" alt="A photo"'));
    const fixed = [{ rule: 'image-alt', selector: 'html > body > main > img', count: 2 }];
    const res = await audit();
    expect(res).toMatchObject({ pass: true, baselined: 1, fixed, notChecked: 0 });
    expect(readFileSync(res.reportPath, 'utf8')).toMatch(/\nNo new violations found\.\n\n## Fixed since baseline\n\n[^\n]+\n\n- `image-alt`: `html > body > main > img` \(2 findings\)\n$/);
    // Neither run checks image-alt.
    const ignored = await audit({ ignore: 'image-alt' });
    expect(ignored).toMatchObject({ fixed: [], notChecked: 2 });
    expect(readFileSync(ignored.reportPath, 'utf8')).toContain('- **Baselined:** 1 known finding left out, 2 not checked (page `index.html`)\n');
    const io = captureIo();
    expect(await runCli([page, outDir('kept'), '--baseline', baseline, '--update-baseline', '--ignore', 'image-alt'], io)).toBe(0);
    expect(io.out).toMatch(/\nBaseline written to: .+\nBaseline: 2 known findings kept, not checked\n$/);
    const kept = await record({ tags: 'cat.language' });
    expect(readFileSync(kept.reportPath, 'utf8')).toContain('- **Baselined:** 2 known findings kept, not checked (page `index.html`)\n');
    expect(entries()).toEqual(all);
    await record();
    expect(entries()).toEqual(all.slice(0, 1));
  });

  it('keeps a known finding that now needs review, but takes in none', async () => {
    const text = (style) => CLEAN_HTML.replace('</main>', `<p style="color:#bbb;${style}">Pale</p></main>`);
    const { baseline, write, audit, record, entries } = site(text(''));
    const known = [{ page: 'index.html', rule: 'color-contrast', selector: 'html > body > main > p', count: 1 }];
    await record();
    expect(entries()).toEqual(known);
    // axe cannot tell the contrast on a gradient.
    write(text('background-image:linear-gradient(#fff,#eee)'));
    const res = await audit();
    expect(JSON.parse(readFileSync(res.rawPath, 'utf8')).incomplete.map((r) => r.id)).toContain('color-contrast');
    expect(res).toMatchObject({ pass: true, baselined: 0, fixed: [] });
    await record();
    expect(entries()).toEqual(known);
    rmSync(baseline);
    await record();
    expect(entries()).toEqual([]);
  });

  it('names a served page by its path, and leaves the entries of the other audit alone', async () => {
    const { baseline, audit, record, entries } = site(CLEAN_HTML);
    const ux = [{ page: '/late', rule: 'atelier/runtime-ux/no-unload-handler', selector: 'script[src="a.js"]', count: 1 }];
    writeFileSync(baseline, JSON.stringify({ schemaVersion: '1', a11y: [], ux }));
    await record({ url: server.url('/late') });
    expect(new Set(entries().map((e) => `${e.page} ${e.rule}`))).toEqual(new Set(['/late color-contrast']));
    const text = readFileSync(baseline, 'utf8');
    expect(JSON.parse(text).ux).toEqual(ux);
    await record({ url: server.url('/late') });
    expect(readFileSync(baseline, 'utf8')).toBe(text);
    expect(await audit({ url: server.url('/late') })).toMatchObject({ pass: true, baselined: entries().length });
  });

  it('works the impact out again from the elements that are left', () => {
    const { page, baseline } = site(CLEAN_HTML);
    writeFileSync(baseline, JSON.stringify({ schemaVersion: '1', a11y: [{ page: 'index.html', rule: 'r', selector: 'html > img', count: 1 }], ux: [] }));
    const node = (impact, tag) => ({ impact, target: [tag], ancestry: [`html > ${tag}:nth-child(3)`], html: `<${tag}>` });
    const left = (...nodes) => newViolations([{ id: 'r', impact: 'critical', help: 'Help', nodes }], openBaseline('a11y', { url: page, baseline }));
    const [known, serious, unrated] = [node('critical', 'img'), node('serious', 'a'), node(null, 'b')];
    expect(left(known)).toEqual([]);
    expect(left(known, unrated, serious)).toEqual([{ id: 'r', impact: 'serious', help: 'Help', nodes: [unrated, serious] }]);
    expect(left(unrated, known)).toEqual([{ id: 'r', impact: null, help: 'Help', nodes: [unrated] }]);
    expect(left(known, node('critical', 'img'), serious)).toMatchObject([{ impact: 'critical', nodes: [{}, {}] }]);
  });

  it('that cannot be used stops the audit before a browser starts, and a failed audit writes none', async () => {
    const { page, baseline } = site(BAD_HTML);
    const run = async (...argv) => {
      const io = captureIo();
      const dir = outDir('baseline-bad');
      const code = await runCli([page, dir, '--baseline', baseline, ...argv], io);
      expect(existsSync(dir)).toBe(false);
      return { code, ...io };
    };
    for (const [content, message] of [[null, 'file not found'], ['{', 'is not valid JSON'], ['{ "schemaVersion": "2", "a11y": [], "ux": [] }', 'schemaVersion "2"']]) {
      if (content) writeFileSync(baseline, content);
      const { code, out, err } = await run();
      expect({ code, out }).toEqual({ code: 2, out: '' });
      expect(err).toMatch(/^atelier: [^\n]+\n {2}Fix: [^\n]+\n$/);
      expect(err).toContain(message);
    }
    for (const bad of [5, '', ' ']) await expect(auditPage({ url: page, outDir: outDir('x'), baseline: bad })).rejects.toThrow(/^auditPage: baseline must be /);
    rmSync(baseline);
    rmSync(page);
    expect((await run('--update-baseline')).code).toBe(2);
    expect(existsSync(baseline)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Input validation (fails before any browser starts)
// ---------------------------------------------------------------------------

describe('auditPage input validation', () => {
  it('rejects a missing file, a directory, and unsupported schemes', async () => {
    await expect(auditPage({ url: join(tmp, 'nope.html'), outDir: outDir('x') }))
      .rejects.toMatchObject({ code: 'INPUT_NOT_FOUND' });
    await expect(auditPage({ url: 'example.com', outDir: outDir('x') }))
      .rejects.toThrow(/https:\/\/example\.com/);
    mkdirSync(join(tmp, 'site'), { recursive: true });
    await expect(auditPage({ url: join(tmp, 'site'), outDir: outDir('x') }))
      .rejects.toMatchObject({ code: 'INPUT_IS_DIRECTORY' });
    await expect(auditPage({ url: 'javascript:alert(1)', outDir: outDir('x') }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_SCHEME' });
    await expect(auditPage({ url: 'http://exa mple.com/', outDir: outDir('x') }))
      .rejects.toMatchObject({ code: 'INVALID_URL' });
  });

  // ':' is not allowed in Windows file names; tests/accessibility-design-audit-target.test.mjs
  // covers the same cases there with a simulated file.
  it.skipIf(process.platform === 'win32')('a URL is opened as a URL even when a same-named path exists under the working directory', async () => {
    // path.resolve() turns "https://staging.example.com" into <cwd>/https:/staging.example.com.
    const dir = mkdtempSync(join(tmp, 'shadow-'));
    mkdirSync(join(dir, 'https:'));
    writeFileSync(join(dir, 'https:', 'staging.example.com'), CLEAN_HTML, 'utf8');
    mkdirSync(join(dir, 'http:', 'localhost:4173'), { recursive: true });
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      for (const url of ['https://staging.example.com', 'http://localhost:4173']) {
        const opened = [];
        const page = {
          setDefaultTimeout() {},
          goto: async (target) => {
            opened.push(target);
            throw new Error('stub browser: navigation refused');
          },
        };
        const context = { newPage: async () => page, route: async () => {}, close: async () => {} };
        await expect(auditPage({ url, outDir: outDir('x'), browser: { newContext: async () => context } }))
          .rejects.toMatchObject({ code: 'NAVIGATION_FAILED' });
        expect(opened).toEqual([url]);
      }
    } finally {
      cwd.mockRestore();
    }
  });

  it('rejects bad options', async () => {
    const url = fileUrl('opts.html', CLEAN_HTML);
    await expect(auditPage({ url })).rejects.toThrow(TypeError);
    await expect(auditPage({ outDir: outDir('x') })).rejects.toThrow(/url must be a non-empty string/);
    await expect(auditPage({ url, outDir: outDir('x'), timeoutMs: 0 })).rejects.toThrow(/timeoutMs/);
    await expect(auditPage({ url, outDir: outDir('x'), waitFor: ' ' })).rejects.toThrow(/waitFor/);
    await expect(auditPage({ url, outDir: outDir('x'), tags: [] })).rejects.toMatchObject({ code: 'INVALID_TAGS' });
    await expect(auditPage({ url, outDir: outDir('x'), tags: ['wcag2a', 'wcag99zz'] }))
      .rejects.toMatchObject({ code: 'UNKNOWN_TAG', message: expect.stringContaining('wcag99zz') });
  });

  it('rejects an unknown wcagVersion, and wcagVersion together with tags, with a TypeError', async () => {
    const opts = { url: fileUrl('wcag-opts.html', CLEAN_HTML), outDir: outDir('x'), browser: { newContext: async () => { throw new Error('a page was opened'); } } };
    for (const wcagVersion of ['3.0', '2', '', 2.2, ['2.2'], 'constructor', '__proto__']) {
      const err = await auditPage({ ...opts, wcagVersion }).catch((e) => e);
      expect(err, String(wcagVersion)).toBeInstanceOf(TypeError);
      expect(err.message).toContain('wcagVersion must be "2.0", "2.1" or "2.2"');
    }
    const both = await auditPage({ ...opts, wcagVersion: '2.2', tags: ['wcag2a'] }).catch((e) => e);
    expect(both).toBeInstanceOf(TypeError);
    expect(both.message).toMatch(/wcagVersion or tags, not both/);
  });
});

// ---------------------------------------------------------------------------
// Report helpers (no browser)
// ---------------------------------------------------------------------------

describe('report helpers', () => {
  it('mdCodeSpan uses a fence longer than any backtick run inside', () => {
    expect(mdCodeSpan('img')).toBe('`img`');
    expect(mdCodeSpan('a`b')).toBe('``a`b``');
    expect(mdCodeSpan('a``b```c')).toBe('````a``b```c````');
    expect(mdCodeSpan('`lead')).toBe('`` `lead ``');
    expect(mdCodeSpan('two\nlines')).toBe('`two lines`');
    for (const s of ['a`**X**`b', '`', 'x`<b>`y', '``']) expect(isSingleCodeSpan(mdCodeSpan(s))).toBe(true);
  });

  it('formatTarget handles plain, shadow, frame, shadow-in-frame and missing targets', () => {
    expect(formatTarget(['html'])).toEqual({ selector: 'html', where: [] });
    expect(formatTarget([['#host', 'img']])).toEqual({ selector: '#host >>> img', where: ['shadow DOM'] });
    expect(formatTarget(['#fr', '#x'])).toEqual({ selector: '#fr >>frame>> #x', where: ['iframe'] });
    expect(formatTarget(['#fr', ['#host', 'img']])).toEqual({ selector: '#fr >>frame>> #host >>> img', where: ['iframe', 'shadow DOM'] });
    expect(formatTarget(undefined)).toEqual({ selector: '(unknown)', where: [] });
    expect(formatTarget([])).toEqual({ selector: '(unknown)', where: [] });
  });

  it('buildMarkdownReport escapes text, caps selectors at 5, and lists unrated violations', () => {
    const nodes = Array.from({ length: 7 }, (_, i) => ({ target: [`li:nth-child(${i + 1})`] }));
    const violations = groupByImpact([
      { id: 'list', impact: 'minor', help: 'Lists *must* be <ul>', description: 'desc [x](y)', helpUrl: 'https://example.test/list', nodes },
      { id: 'odd', impact: null, description: 'no impact', helpUrl: 'javascript:alert(1)', nodes: [{}] },
    ]);
    const md = buildMarkdownReport({
      url: 'https://site.test/`x`',
      finalUrl: 'https://site.test/final',
      timestamp: '2026-01-01T00:00:00.000Z',
      violations,
      axeVersion: '4.13.0',
      incompleteCount: 2,
    });
    expect(md).toContain('- **URL:** `` https://site.test/`x` ``');
    expect(md).toContain('- **Final URL:** `https://site.test/final`');
    expect(md).toContain('- **Needs manual review:** 2 rules');
    expect(md).toContain('- **Rule:** Lists \\*must\\* be \\<ul\\>');
    expect(md).toContain('- **Description:** desc \\[x\\](y)');
    expect(md).toContain('- **Help URL:** <https://example.test/list>');
    expect(md).toContain('- **Help URL:** `javascript:alert(1)`');
    expect(md).toContain('- **Affected elements (7, first 5 shown):**');
    expect(md).toContain('`li:nth-child(5)`');
    expect(md).not.toContain('`li:nth-child(6)`');
    expect(md).toContain('## Unrated Violations (1)');
    expect(md).toContain('  - `(unknown)`');
    expect(md).toContain('**Total violations:** 2 (critical 0, serious 0, moderate 0, minor 1)');
    // incompleteCount alone, as in 1.0: the count and no list.
    expect(md).not.toContain('## Needs manual review');
  });

  const report = (info) => buildMarkdownReport({
    url: 'https://site.test/',
    timestamp: '2026-01-01T00:00:00.000Z',
    violations: groupByImpact([]),
    ...info,
  });
  const oneViolation = groupByImpact([{ id: 'list', impact: 'serious', description: 'd', helpUrl: 'https://example.test/list', nodes: [] }]);

  it('names the WCAG version when the tags are exactly a preset, in any order, and never for another set', () => {
    const standard = (tags) => report({ tags }).match(/^- \*\*Standard:\*\* (.+)$/m)?.[1];
    expect(standard(undefined)).toBe('WCAG 2.1 A and AA');
    expect(standard(['wcag2aa', 'wcag2a'])).toBe('WCAG 2.0 A and AA');
    expect(standard([...DEFAULT_TAGS].reverse())).toBe('WCAG 2.1 A and AA');
    expect(standard(['wcag22aa', ...DEFAULT_TAGS])).toBe('WCAG 2.2 A and AA');
    for (const tags of [['wcag2a'], ['wcag22aa'], ['cat.color'], [...DEFAULT_TAGS, 'best-practice']]) {
      expect(standard(tags), tags.join()).toBeUndefined();
    }
  });

  it('every report says that a clean result is not a conformance claim', () => {
    for (const info of [{}, { tags: ['cat.color'] }, { tags: WCAG_TAGS['2.2'] }, { violations: oneViolation }]) {
      expect(report(info).match(/axe checks only part of WCAG, so a clean result is not a conformance claim/g)).toHaveLength(1);
    }
  });

  it('lists the criteria axe has no rule for when the tags include wcag22aa, with or without violations', () => {
    for (const info of [{}, { violations: oneViolation }]) {
      for (const tags of [WCAG_TAGS['2.2'], ['wcag22aa']]) {
        const manual = section(report({ ...info, tags }), 'Not covered by automated checks');
        const items = manual.split('\n').filter((l) => l.startsWith('- '));
        expect(items.map((l) => l.match(/^- \*\*(\d\.\d\.\d+) [^*]+, (A{1,2}):\*\* \S.+$/)?.slice(1))).toEqual([
          ['2.4.11', 'AA'],
          ['2.5.7', 'AA'],
          ['3.2.6', 'A'],
          ['3.3.7', 'A'],
          ['3.3.8', 'AA'],
        ]);
        // runtime-ux-audit has a probe for the first one.
        expect(items[0]).toContain('`atelier ux <page> --dynamic`');
      }
      expect(report({ ...info, tags: DEFAULT_TAGS })).not.toContain('Not covered by automated checks');
    }
  });

  it('lists each undecided rule with its help URL and its first 5 elements', () => {
    const nodes = Array.from({ length: 7 }, (_, i) => ({ target: [`p:nth-child(${i + 1})`] }));
    const incomplete = [
      { id: 'color-contrast', help: 'Elements *must* contrast', helpUrl: 'https://example.test/contrast', nodes },
      { id: 'bypass', help: 'Skip link', helpUrl: 'javascript:alert(1)', nodes: [{ target: ['#fr', 'html'] }] },
    ];
    const md = report({ incomplete });
    expect(md).toContain('- **Needs manual review:** 2 rules');
    expect(md).toContain('No violations found.');
    // The only iframe selector is in this section; the notation is still explained.
    expect(md).toContain('Selector notation:');
    const review = section(md, 'Needs manual review (2)');
    expect(review.match(/^### .+$/gm)).toEqual(['### color-contrast', '### bypass']);
    expect(review).toContain('- **Rule:** Elements \\*must\\* contrast');
    expect(review).toContain('- **Help URL:** <https://example.test/contrast>');
    expect(review).toContain('- **Help URL:** `javascript:alert(1)`');
    expect(review).toContain('(7, first 5 shown):**');
    expect(selectorLines(review)).toEqual([
      ...[1, 2, 3, 4, 5].map((n) => `\`p:nth-child(${n})\``),
      '`#fr >>frame>> html` (in iframe)',
    ]);
    // With violations, the same section comes after them.
    const both = report({ violations: oneViolation, incomplete });
    expect(both.match(/^## .+$/gm)).toEqual(['## Serious Violations (1)', '## Needs manual review (2)']);
    expect(section(both, 'Needs manual review (2)')).toBe(review);
  });

  it('prints one line per failureSummary group and cuts long messages and HTML', () => {
    const details = (node) => detailLines(report({ incomplete: [{ id: 'r', helpUrl: 'https://example.test/r', nodes: [{ target: ['p'], ...node }] }] }));
    expect(details({
      failureSummary: 'Fix all of the following:\n  No name\n\nFix any of the following:\n  No alt\n  No title',
      html: '<img\n     src="a.png">',
    })).toEqual(['`No name`', '`Fix any of the following: No alt; No title`', '`<img src="a.png">`']);
    // Nothing to say, nothing printed.
    expect(details({})).toEqual([]);
    expect(details({ failureSummary: 'Fix any of the following:\n  ', html: '' })).toEqual([]);

    const [reason, html] = details({ failureSummary: `Fix any of the following:\n  ${'m'.repeat(400)}\n  more`, html: `<p>${'h'.repeat(400)}` }).map(spanText);
    expect(reason).toMatch(/^Fix any of the following: m+\.\.\.$/);
    expect(reason).toHaveLength(300);
    expect(html).toMatch(/^<p>h+\.\.\.$/);
    expect(html).toHaveLength(200);
    const exact = details({ failureSummary: `Fix any of the following:\n  ${'m'.repeat(300)}`, html: 'h'.repeat(200) }).map(spanText);
    expect(exact).toEqual(['m'.repeat(300), 'h'.repeat(200)]);
    // An emoji on the cut is dropped, not halved.
    expect(spanText(details({ html: `${'h'.repeat(196)}\u{1f600}${'h'.repeat(20)}` })[0])).toBe(`${'h'.repeat(196)}...`);
  });
});

// ---------------------------------------------------------------------------
// WCAG versions against the installed axe rules (no browser)
// ---------------------------------------------------------------------------

describe('WCAG versions', () => {
  const axe = createRequire(pluginRequire.resolve('@axe-core/playwright'))('axe-core');
  const rules = axe.getRules();

  it('each version includes the one before, and 2.1 is the default', () => {
    expect(WCAG_TAGS['2.0']).toEqual(['wcag2a', 'wcag2aa']);
    expect(WCAG_TAGS['2.1']).toEqual(DEFAULT_TAGS);
    expect(WCAG_TAGS['2.2']).toEqual([...DEFAULT_TAGS, 'wcag22aa']);
  });

  it('the 2.2 tags are every Level A and AA tag axe has', () => {
    const used = new Set(rules.flatMap((r) => r.tags).filter((t) => /^wcag2\d?a{1,2}$/.test(t)));
    expect([...used].sort()).toEqual([...WCAG_TAGS['2.2']].sort());
  });

  it('each A and AA criterion new in 2.2 has an axe rule or a manual check, never both', () => {
    const added = ['2.4.11', '2.5.7', '2.5.8', '3.2.6', '3.3.7', '3.3.8'];
    const listed = MANUAL_CRITERIA.map((c) => c.id);
    // axe does not run an experimental rule for a version tag.
    const run = rules.filter((r) => r.tags.some((t) => WCAG_TAGS['2.2'].includes(t)) && !r.tags.includes('experimental'));
    for (const id of added) {
      const automated = run.some((r) => r.tags.includes(`wcag${id.replaceAll('.', '')}`));
      expect(listed.includes(id), `${id}: axe ${automated ? 'has a rule, so take it off the list' : 'has no rule, so list it'}`).toBe(!automated);
    }
    expect(listed.filter((id) => !added.includes(id))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// CLI (in process; the spawned contract is in accessibility-design-audit-cli.test.mjs)
// ---------------------------------------------------------------------------

describe('runCli', () => {
  it('--help and -h print usage to stdout and return 0', async () => {
    for (const flag of ['--help', '-h']) {
      const io = captureIo();
      expect(await runCli([flag], io)).toBe(0);
      expect(io.out).toBe(`${USAGE}\n`);
      expect(io.err).toBe('');
    }
  });

  it('SKILL.md and --help document the same flags, and the parser accepts each one', async () => {
    const skillMd = readFileSync(new URL('../plugins/atelier/skills/accessibility-design-audit/SKILL.md', import.meta.url), 'utf8');
    const longFlags = (text) => new Set([...text.matchAll(/(?<![\w-])--([a-z][a-z-]*[a-z])/g)].map((m) => `--${m[1]}`));
    const documented = longFlags(skillMd);
    documented.delete('--input-type'); // node's own flag in the JS API line
    const inHelp = longFlags(USAGE);
    expect([...documented].sort()).toEqual([...inHelp].sort());
    for (const short of ['-o', '-h']) {
      expect(skillMd).toContain(`\`${short}\``);
      expect(USAGE).toMatch(new RegExp(`^ {2}${short}, --`, 'm'));
    }
    for (const flag of inHelp) {
      if (flag === '--help') continue;
      const takesValue = new RegExp(`${flag} <`).test(USAGE);
      const io = captureIo();
      // No <url|file>: a known flag gets as far as the missing-argument check.
      expect(await runCli(takesValue ? [flag, '1'] : [flag], io), flag).toBe(2);
      expect(io.err, flag).toMatch(/^atelier: missing <url\|file>/);
    }
  });

  it('usage errors print usage to stderr and return 2', async () => {
    const cases = [
      [[], /missing <url\|file>/],
      [['--bogus', 'x'], /Unknown option '--bogus'/],
      [['a.html', 'out', 'extra'], /unexpected argument: extra/],
      [['a.html', 'out', '--out', 'other'], /output directory once/],
      [['a.html', '--fail-on', 'high'], /--fail-on must be one of critical, serious, moderate, minor, none, got "high"/],
      [['a.html', '--fail-on='], /--fail-on must be one of .*, got ""/],
      [['a.html', '--timeout', 'soon'], /--timeout must be a positive whole number/],
      [['a.html', '--analyze-timeout', '0'], /--analyze-timeout must be/],
      [['a.html', '--settle-timeout', '1.5'], /--settle-timeout must be/],
      [['a.html', '--tags', ' , '], /--tags needs at least one tag/],
      [['a.html', '--wcag', '2.2', '--tags', 'wcag2a'], /--wcag or --tags, not both/],
      [['a.html', '--wcag', '3.0'], /--wcag must be 2\.0, 2\.1 or 2\.2, got "3\.0"/],
      [['a.html', '--wcag', ''], /--wcag must be 2\.0, 2\.1 or 2\.2, got ""/],
      [['a.html', '--wcag', 'constructor'], /--wcag must be/],
      [['a.html', '--wait-for', ' '], /--wait-for needs a CSS selector/],
      [['a.html', '--baseline', ' '], /--baseline needs a file/],
    ];
    for (const [argv, re] of cases) {
      const io = captureIo();
      expect(await runCli(argv, io), argv.join(' ')).toBe(2);
      expect(io.err).toMatch(re);
      expect(io.err).toContain('Usage: atelier a11y');
      expect(io.out).toBe('');
    }
  });

  it('runtime failures print one "atelier:" line and return 2', async () => {
    const io = captureIo();
    expect(await runCli([join(tmp, 'missing.html')], io)).toBe(2);
    expect(io.err).toMatch(/^atelier: no such file: /);
    expect(io.err).not.toContain('Usage');

    const io2 = captureIo();
    expect(await runCli([writeHtml('cli-tags.html', CLEAN_HTML), outDir('cli'), '--tags', 'nope'], io2)).toBe(2);
    expect(io2.err).toMatch(/^atelier: unknown axe tag: nope/);
  });

  it('returns 1 for critical or serious violations and 0 for a clean page', async () => {
    const bad = captureIo();
    const badOut = outDir('cli-bad');
    expect(await runCli([writeHtml('cli-bad.html', BAD_HTML), '--out', badOut, '--timeout', '20000'], bad)).toBe(1);
    expect(bad.out).toContain(`Report written to: ${join(badOut, 'a11y-report.md')}`);
    expect(bad.out).toMatch(/Violations: critical 1, serious 1, moderate \d+, minor \d+/);

    const clean = captureIo();
    expect(await runCli([writeHtml('cli-clean.html', CLEAN_HTML), outDir('cli-clean'), '--tags', 'wcag2a,wcag2aa'], clean)).toBe(0);
    expect(clean.out).toContain('Violations: critical 0, serious 0');
  });
});
