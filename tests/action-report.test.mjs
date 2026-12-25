/**
 * plugins/atelier/scripts/action-report.mjs, run in-process on report files
 * written here, so nothing needs Chromium. tests/action-yml.test.mjs runs it
 * from the action's own shell.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSummary, main } from '../plugins/atelier/scripts/action-report.mjs';
import { main as uxCli } from '../plugins/atelier/skills/runtime-ux-audit/index.mjs';

const FIXTURES = resolve(fileURLToPath(new URL('./fixtures/runtime-ux', import.meta.url)));
const TABLE_HEAD = '| Audit | Critical | Serious | Moderate | Minor | Result |\n|---|---|---|---|---|---|\n';

let tmp;
let out;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'action-report-'));
  out = join(tmp, 'reports');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const axeRule = (id, impact, elements = 1) => ({
  id,
  impact,
  help: `Help for ${id}`,
  helpUrl: `https://dequeuniversity.com/rules/axe/4.13/${id}`,
  nodes: Array.from({ length: elements }, (_, i) => ({ target: [`#${id}-${i}`] })),
});

/** Write the two files an audit leaves in the report folder. */
function writeReport(audit, raw, markdown) {
  mkdirSync(join(out, audit), { recursive: true });
  writeFileSync(join(out, audit, `${audit}-raw.json`), JSON.stringify(raw));
  writeFileSync(join(out, audit, `${audit}-report.md`), markdown);
}

/** Run the script as action.yml does and read back what it left for GitHub. */
function report(env) {
  const files = { GITHUB_OUTPUT: join(tmp, 'output'), GITHUB_STEP_SUMMARY: join(tmp, 'summary') };
  for (const f of Object.values(files)) writeFileSync(f, '');
  let stdout = '';
  let stderr = '';
  const io = { stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } };
  const code = main({ OUT: out, TARGET: 'page.html', ROOT: '', FAIL_ON: '', A11Y_CODE: '', UX_CODE: '', GITHUB_WORKSPACE: tmp, ...env, ...files }, io);
  const lines = readFileSync(files.GITHUB_OUTPUT, 'utf8').split('\n').filter(Boolean);
  return {
    code,
    stdout,
    stderr,
    outputs: Object.fromEntries(lines.map((l) => l.split('='))),
    summary: readFileSync(files.GITHUB_STEP_SUMMARY, 'utf8'),
  };
}

const uxRaw = (rules) => ({ summary: { rules: { critical: 0, serious: 0, moderate: 0, minor: 0, ...rules } }, violations: [] });

describe('count outputs', () => {
  it('are failed rules, as on the Violations line of the ux CLI', async () => {
    let printed = '';
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((s) => { printed += s; return true; });
    let exit;
    try {
      exit = await uxCli([join(FIXTURES, 'e2e', 'index.html'), '--out', join(out, 'ux'), '--no-brand']);
    } finally {
      write.mockRestore();
    }
    expect(exit).toBe(1);
    const [critical, serious, moderate, minor] = printed.match(/Violations: critical (\d+), serious (\d+), moderate (\d+), minor (\d+)/).slice(1).map(Number);
    expect(Math.min(critical, serious, moderate)).toBeGreaterThan(0);

    const r = report({ UX_CODE: '1' });
    expect(r.code).toBe(0);
    expect(r.outputs).toMatchObject({
      'ux-critical': String(critical),
      'ux-serious': String(serious),
      'violations-total': String(critical + serious + moderate + minor),
    });
    expect(r.summary).toContain(`| Runtime UX | ${critical} | ${serious} | ${moderate} | ${minor} | failed |`);
  });

  it('count rules, not elements, and total every severity of both audits', () => {
    writeReport('a11y', {
      violations: [
        axeRule('image-alt', 'critical', 3), axeRule('label', 'critical'), axeRule('html-has-lang', 'serious'),
        axeRule('region', 'moderate', 40), axeRule('tabindex', 'minor'), axeRule('unrated', null),
      ],
    }, '# Accessibility audit\n');
    writeReport('ux', uxRaw({ moderate: 2, minor: 1 }), '# Runtime UX audit\n');
    const r = report({ A11Y_CODE: '1', UX_CODE: '0' });
    expect(r.outputs).toEqual({ 'a11y-critical': '2', 'a11y-serious': '1', 'ux-critical': '0', 'ux-serious': '0', 'violations-total': '9' });
    expect(r.summary).toBe(`${TABLE_HEAD}| Accessibility | 2 | 1 | 1 | 1 | failed |\n| Runtime UX | 0 | 0 | 2 | 1 | passed |\n\n# Accessibility audit\n\n# Runtime UX audit\n`);
  });
});

describe('a baseline', () => {
  const element = (tag, impact) => ({ impact, target: [tag], ancestry: [`html > ${tag}`], html: `<${tag}>` });
  const rule = (id, impact, ...nodes) => ({ ...axeRule(id, impact), nodes });

  it('takes the accessibility findings it accepts out of the counts and annotations, as it did for the exit code', () => {
    writeReport('a11y', {
      violations: [
        rule('image-alt', 'critical', element('img', 'critical'), element('svg', 'serious')),
        rule('html-has-lang', 'serious', element('html', 'serious')),
      ],
    }, '# Accessibility audit\n');
    writeReport('ux', uxRaw({ moderate: 2 }), '# Runtime UX audit\n');
    const baseline = join(tmp, 'known.json');
    const known = (id, tag) => ({ page: 'page.html', rule: id, selector: `html > ${tag}`, count: 1 });
    writeFileSync(baseline, JSON.stringify({ schemaVersion: '1', a11y: [known('html-has-lang', 'html'), known('image-alt', 'img')], ux: [] }));
    const env = { TARGET: join(tmp, 'page.html'), A11Y_CODE: '1', UX_CODE: '0', GITHUB_WORKSPACE: undefined };

    const r = report({ ...env, BASELINE: baseline });
    expect(r.stderr).toBe('');
    expect(r.outputs).toEqual({ 'a11y-critical': '0', 'a11y-serious': '1', 'ux-critical': '0', 'ux-serious': '0', 'violations-total': '3' });
    expect(r.stdout).toBe('::error title=image-alt::Help for image-alt (image-alt, serious, 1 instance). First: svg. Help: https://dequeuniversity.com/rules/axe/4.13/image-alt\n');
    expect(report(env).outputs).toMatchObject({ 'a11y-critical': '1', 'a11y-serious': '1', 'violations-total': '4' });
    // It accepts them on that page only.
    expect(report({ ...env, BASELINE: baseline, TARGET: join(tmp, 'other.html') }).outputs).toMatchObject({ 'violations-total': '4' });
  });
});

describe('an audit without a report of its own', () => {
  it('that could not run gets empty outputs and a row, and its old report is left out', () => {
    writeReport('a11y', { violations: [axeRule('image-alt', 'critical')] }, '# Old report\n');
    writeReport('ux', uxRaw({ serious: 1 }), '# Runtime UX audit\n');
    const r = report({ A11Y_CODE: '2', UX_CODE: '1' });
    expect(r.code).toBe(0);
    expect(r.outputs).toEqual({ 'a11y-critical': '', 'a11y-serious': '', 'ux-critical': '0', 'ux-serious': '1', 'violations-total': '1' });
    expect(r.summary).toContain('| Accessibility | | | | | could not run, see the step log |\n');
    expect(r.summary).not.toContain('Old report');
  });

  it('that was not selected appears nowhere, even with an old report in the folder', () => {
    writeReport('a11y', { violations: [axeRule('image-alt', 'critical')] }, '# Old report\n');
    writeReport('ux', uxRaw(), '# Runtime UX audit\n');
    const r = report({ UX_CODE: '0' });
    expect(r.outputs).toEqual({ 'a11y-critical': '', 'a11y-serious': '', 'ux-critical': '0', 'ux-serious': '0', 'violations-total': '0' });
    expect(r.summary).toBe(`${TABLE_HEAD}| Runtime UX | 0 | 0 | 0 | 0 | passed |\n\n# Runtime UX audit\n`);
  });

  it('leaves the total empty too when no audit finished', () => {
    const r = report({ A11Y_CODE: '2', UX_CODE: '137' });
    expect(new Set(Object.values(r.outputs))).toEqual(new Set(['']));
    expect(r.summary.match(/could not run/g)).toHaveLength(2);
  });

  it('that exited 1 without writing one is an error, not a count of zero', () => {
    const r = report({ A11Y_CODE: '1' });
    expect(r.code).toBe(2);
    expect(r.outputs).toEqual({});
    expect(r.summary).toBe('');
    expect(r.stderr).toMatch(/^atelier: Cannot read .*a11y-raw\.json: file not found\n$/);
  });
});

describe('summary size', () => {
  const counts = { critical: 1, serious: 0, moderate: 0, minor: 0, total: 1 };
  const LINE = '- `#pr\u00e9nom` \u2192 \u00e9l\u00e9ment'; // more bytes than characters
  const long = (title, bytes) => `# ${title}\n\n${`${LINE}\n`.repeat(Math.ceil(bytes / Buffer.byteLength(`${LINE}\n`)))}`;
  const a11y = (text) => ({ id: 'a11y', name: 'Accessibility', reportPath: 'reports/a11y/a11y-report.md', failed: true, counts, report: text });
  const ux = (text) => ({ id: 'ux', name: 'Runtime UX', reportPath: 'reports/ux/ux-report.md', failed: true, counts, report: text });

  it('cuts two 3 MB reports at a line end and names both files', () => {
    const summary = buildSummary([a11y(long('First', 3e6)), ux(long('Second', 3e6))]);
    const size = Buffer.byteLength(summary);
    expect(size).toBeLessThanOrEqual(900_000);
    expect(size).toBeGreaterThan(890_000);
    expect(summary.startsWith(TABLE_HEAD)).toBe(true);
    for (const text of ['# First\n', '# Second\n', '`reports/a11y/a11y-report.md`', '`reports/ux/ux-report.md`']) expect(summary).toContain(text);
    // Whole lines only: every line is one the reports or the script wrote.
    const others = summary.split('\n').filter((l) => l !== LINE);
    expect(others.length).toBeLessThan(20);
    expect(others.join('\n')).not.toMatch(/[^\x00-\x7f]/);
  });

  it('gives the room a short report leaves to the long one', () => {
    const short = long('Short', 100_000);
    for (const pair of [[a11y(short), ux(long('Long', 3e6))], [a11y(long('Long', 3e6)), ux(short)]]) {
      const summary = buildSummary(pair);
      expect(summary).toContain(`\n${short}`);
      expect(Buffer.byteLength(summary)).toBeGreaterThan(890_000);
      expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(900_000);
      expect(summary.match(/The full report is/g)).toHaveLength(1);
    }
  });

  it('keeps both reports whole when they fit together', () => {
    const texts = [long('First', 600_000), `# Second\n\n${'x'.repeat(250_000)}\n`];
    const summary = buildSummary([a11y(texts[0]), ux(texts[1])]);
    expect(summary.endsWith(`\n${texts[0]}\n${texts[1]}`)).toBe(true);
  });

  it('drops a single line too long to fit rather than part of it', () => {
    const summary = buildSummary([ux(`# Only\n\n${'x'.repeat(2e6)}\n`)]);
    expect(summary).toMatch(/\n# Only\n\n\nThe report was cut here[^\n]*`reports\/ux\/ux-report\.md`\.\n$/);
  });
});

/**
 * Read a workflow command the way the Actions runner does. The patterns allow
 * no raw colon in the properties and no raw comma in a value.
 */
function decode(line) {
  const [, level, properties, message] = /^::(error|warning|notice) ([^:]*)::(.*)$/.exec(line) ?? [];
  if (!level) throw new Error(`not a workflow command: ${line}`);
  const unescape = (text) => text.replace(/%(0D|0A|3A|2C|25)/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  const pairs = properties.split(',').map((pair) => /^(file|line|title)=(.+)$/.exec(pair).slice(1));
  return { level, message: unescape(message), ...Object.fromEntries(pairs.map(([key, value]) => [key, unescape(value)])) };
}

describe('annotations', () => {
  const uxRule = (name, severity, node = {}, extra = {}) => ({
    ruleId: `atelier/runtime-ux/${name}`,
    severity,
    description: `About ${name}.`,
    helpUrl: `https://web.dev/${name}`,
    nodes: [{ selector: `#${name}`, snippet: '', location: 'page.html:1:1', ...node }],
    ...extra,
  });
  /** Write a report for each audit that has violations and return the decoded annotations. */
  function annotate({ a11y, ux }, env = {}) {
    if (a11y) writeReport('a11y', { violations: a11y, incomplete: [axeRule('needs-review', 'critical')] }, '# a11y\n');
    if (ux) writeReport('ux', { ...uxRaw(), violations: ux, incomplete: [uxRule('needs-review', 'critical')] }, '# ux\n');
    const r = report({ A11Y_CODE: a11y ? '1' : '', UX_CODE: ux ? '1' : '', ...env });
    expect(r.stderr).toBe('');
    expect(r.stdout === '' || r.stdout.endsWith('\n')).toBe(true);
    return r.stdout.split(/[\r\n]+/).filter(Boolean).map(decode);
  }

  it('name the rule, its help, severity, number of instances, first selector and help page', () => {
    const [axe, ux] = annotate({
      a11y: [{ ...axeRule('image-alt', 'critical', 3), nodes: [{ target: ['iframe', ['#host', 'img']] }, { target: ['a'] }, { target: ['b'] }] }],
      ux: [uxRule('no-unload-handler', 'serious', {}, { nodesTruncated: 4 })],
    });
    expect(axe).toEqual({
      level: 'error',
      title: 'image-alt',
      message: 'Help for image-alt (image-alt, critical, 3 instances). First: iframe >>frame>> #host >>> img. Help: https://dequeuniversity.com/rules/axe/4.13/image-alt',
    });
    expect(ux).toEqual({
      level: 'error',
      title: 'atelier/runtime-ux/no-unload-handler',
      message: 'About no-unload-handler (atelier/runtime-ux/no-unload-handler, serious, 5 instances). First: #no-unload-handler. Help: https://web.dev/no-unload-handler',
    });
  });

  it('come one per rule, worst first and accessibility before runtime UX, without minor rules', () => {
    const list = annotate({
      a11y: [axeRule('a-minor', 'minor'), axeRule('a-unrated', null), axeRule('a-moderate', 'moderate', 40), axeRule('a-serious', 'serious', 40), axeRule('a-critical', 'critical')],
      ux: [uxRule('u-minor', 'minor'), uxRule('u-moderate', 'moderate'), uxRule('u-serious', 'serious'), uxRule('u-critical', 'critical')],
    });
    expect(list.map((a) => `${a.level} ${a.title.split('/').pop()}`)).toEqual([
      'error a-critical', 'error u-critical', 'error a-serious', 'error u-serious', 'warning a-moderate', 'warning u-moderate', 'warning a-unrated',
    ]);
    expect(list.at(-1).message).toContain('(a-unrated, unrated, 1 instance)');
  });

  it.each([
    ['critical', ['critical'], ['serious', 'moderate', 'unrated']],
    ['serious', ['critical', 'serious'], ['moderate', 'unrated']],
    ['moderate', ['critical', 'serious', 'moderate'], ['unrated']],
    ['minor', ['critical', 'serious', 'moderate', 'minor'], ['unrated']],
    ['none', [], ['critical', 'serious', 'moderate', 'unrated']],
  ])('at fail-on %s are errors for the rules that fail the audit: %j', (failOn, errors, warnings) => {
    const rules = [axeRule('unrated', null), ...['minor', 'moderate', 'serious', 'critical'].map((s) => axeRule(s, s))];
    const list = annotate({ a11y: rules }, { FAIL_ON: failOn });
    expect(list.map((a) => `${a.level} ${a.title}`)).toEqual([...errors.map((s) => `error ${s}`), ...warnings.map((s) => `warning ${s}`)]);
  });

  it('need no valid fail-on when both audits refused it', () => {
    expect(report({ A11Y_CODE: '2', UX_CODE: '2', FAIL_ON: 'high' })).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });

  it('stop at 10 errors and 10 warnings, and one notice counts the rules left out', () => {
    const rules = (make, severity, n) => Array.from({ length: n }, (_, i) => make(`${severity}-${i}`, severity));
    const list = annotate({
      a11y: [...rules(axeRule, 'serious', 12), ...rules(axeRule, 'moderate', 9)],
      ux: [...rules(uxRule, 'serious', 3), ...rules(uxRule, 'moderate', 6)],
    });
    expect(list.map((a) => a.level)).toEqual([...Array(10).fill('error'), ...Array(10).fill('warning'), 'notice']);
    expect(list.at(-1).message).toMatch(/^10 failed rules were left out/);
    for (const audit of ['a11y', 'ux']) expect(list.at(-1).message).toContain(join(out, audit, `${audit}-report.md`));

    const full = annotate({ a11y: [...rules(axeRule, 'serious', 10), ...rules(axeRule, 'moderate', 10)] });
    expect(full.map((a) => a.level)).toEqual([...Array(10).fill('error'), ...Array(10).fill('warning')]);
  });

  it('keep text from the page inside its own command', () => {
    const hostile = ['a\n::error::b', 'a\r\nb', '%0A::warning::b', 'a:hover, b::before', '::stop-commands::x', '##[error]x', '100%25'];
    const list = annotate({
      // As the rule id too, which goes in a property.
      a11y: hostile.map((text) => ({ ...axeRule(text, 'serious'), nodes: [{ target: [text] }] })),
      ux: hostile.slice(0, 3).map((text) => uxRule('x', 'serious', { selector: text, location: `${text}:1:1` })),
    });
    expect(list.map((a) => a.title)).toEqual([...hostile, ...Array(3).fill('atelier/runtime-ux/x')]);
    list.forEach((a, i) => expect(a.message).toContain(`First: ${hostile[i % 7].replace(/\s+/g, ' ')}. Help: `));

    const [long] = annotate({ ux: [uxRule('long', 'serious', { selector: 'x'.repeat(5000) })] });
    expect(long.message).toContain(`First: ${'x'.repeat(197)}.... Help: `);
  });

  describe('file and line', () => {
    let workspace;
    beforeEach(() => {
      workspace = join(tmp, 'repo');
      for (const f of ['repo/dist/index.html', 'repo/dist/en/index.html', 'repo/dist/js/app.js', 'repo/dist/js/a,b%0A.js', 'outside.html']) {
        mkdirSync(dirname(join(tmp, f)), { recursive: true });
        writeFileSync(join(tmp, f), '');
      }
    });
    const place = (location, env) => {
      const [{ file, line }] = annotate({ ux: [uxRule('x', 'serious', { location })] }, { GITHUB_WORKSPACE: workspace, TARGET: 'dist/index.html', ...env });
      return { file, line };
    };

    it('follow a runtime UX location from the root of the page to the workspace', () => {
      const app = { file: 'dist/js/app.js', line: '23' };
      expect(place('js/app.js:23:3')).toEqual(app);
      expect(place('js/app.js:23:3', { TARGET: 'dist/en/index.html', ROOT: 'dist' })).toEqual(app);
      expect(place('js/app.js:23:3', { TARGET: pathToFileURL(join(workspace, 'dist', 'index.html')).href })).toEqual(app);
      expect(place('js/app.js:23:3', { TARGET: join(workspace, 'dist', 'index.html') })).toEqual(app);
      expect(place('js/a,b%0A.js:1:9')).toEqual({ file: 'dist/js/a,b%0A.js', line: '1' });
    });

    it('fall back to the page, without a line, for any other location', () => {
      for (const location of ['(rendered DOM)', '(runtime)', '(response headers)', 'index.html', 'js/missing.js:4:1', 'js:4:1', '../../outside.html:4:1', 'https://cdn.example.com/x.js:1:2']) {
        expect(place(location), location).toEqual({ file: 'dist/index.html', line: undefined });
      }
      const [axe] = annotate({ a11y: [axeRule('image-alt', 'critical')] }, { GITHUB_WORKSPACE: workspace, TARGET: 'dist/index.html' });
      expect(axe).toMatchObject({ file: 'dist/index.html' });
      expect(axe).not.toHaveProperty('line');
    });

    it('stay empty for a page that is not a file in the workspace', () => {
      const none = { file: undefined, line: undefined };
      for (const env of [{ TARGET: 'https://example.com/' }, { TARGET: '../outside.html' }, { TARGET: 'gone.html' }, { TARGET: 'file:///%' }, { GITHUB_WORKSPACE: undefined }]) {
        expect(place('js/app.js:23:3', env), JSON.stringify(env)).toEqual(none);
      }
    });
  });

  it('print nothing when the input is false', () => {
    const findings = { a11y: [axeRule('image-alt', 'critical')] };
    expect(annotate(findings, { ANNOTATIONS: 'false' })).toEqual([]);
    for (const value of ['true', '', 'no']) expect(annotate(findings, { ANNOTATIONS: value })).toHaveLength(1);
  });
});
