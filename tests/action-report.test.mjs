/**
 * plugins/atelier/scripts/action-report.mjs, run in-process on report files
 * written here, so nothing needs Chromium. tests/action-yml.test.mjs runs it
 * from the action's own shell.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  let stderr = '';
  const code = main({ OUT: out, A11Y_CODE: '', UX_CODE: '', ...env, ...files }, { stderr: { write: (s) => { stderr += s; } } });
  const lines = readFileSync(files.GITHUB_OUTPUT, 'utf8').split('\n').filter(Boolean);
  return {
    code,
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
