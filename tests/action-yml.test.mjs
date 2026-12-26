/**
 * Guards on the composite action's shell and its pins: the Chromium install
 * must not resolve tools from the caller's workspace, setup-node must be
 * pinned by commit SHA, and an audits input that selects nothing must fail.
 * The Run audits step runs here with a stub CLI and the real scripts around it.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const action = readFileSync(join(ROOT, 'action.yml'), 'utf8').replace(/\r\n/g, '\n');

/** The `run: |` block of the step with the given name, dedented. */
function runBlock(stepName) {
  const lines = action.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  if (at === -1) throw new Error(`no step named ${stepName}`);
  const run = lines.findIndex((l, i) => i > at && l.trim() === 'run: |');
  const out = [];
  for (let i = run + 1; i < lines.length && (lines[i] === '' || lines[i].startsWith('        ')); i++) {
    out.push(lines[i].slice(8));
  }
  return out.join('\n');
}

/** The entries under `inputs:` or `outputs:`, name to its lines. */
function declared(key) {
  const block = action.split(`\n${key}:\n`)[1].split(/^(?=\S)/m)[0];
  return new Map(block.split(/^ {2}(?=\S)/m).slice(1).map((entry) => [entry.slice(0, entry.indexOf(':')), entry]));
}

describe('action.yml Install atelier step', () => {
  const install = runBlock('Install atelier');

  it('does not run the Playwright CLI through npm exec from the workspace', () => {
    expect(install).not.toMatch(/npm exec/);
    expect(install).toMatch(/cd "\$GITHUB_ACTION_PATH\/plugins\/atelier" && node node_modules\/playwright\/cli\.js install --with-deps chromium/);
  });

  it('installs dependencies with --ignore-scripts', () => {
    expect(install).toMatch(/npm ci [^\n]*--ignore-scripts/);
  });
});

describe('action.yml pins', () => {
  it('pins every third-party uses: to a 40-character commit SHA', () => {
    const uses = [...action.matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });
});

describe('action.yml inputs and outputs', () => {
  it.each(['docs/getting-started.md', 'docs/api.md'])('all have a row in %s', (doc) => {
    const text = readFileSync(join(ROOT, doc), 'utf8').replace(/\r\n/g, '\n');
    // The Action's section only: other tables have rows named root and out too.
    const section = text.split(/^## /m).find((s) => /^(?:Use the )?GitHub Action\n/.test(s)) ?? '';
    const names = [...declared('inputs').keys(), ...declared('outputs').keys()];
    expect(names).toEqual(expect.arrayContaining(['target', 'out', 'report-dir', 'exit-code']));
    expect(names.filter((n) => !section.includes(`\n| \`${n}\` |`))).toEqual([]);
  });

  it('every output but report-dir comes from the Run audits step, under the same name', () => {
    expect(action).toContain('- name: Run audits\n      id: audits\n');
    for (const [name, entry] of declared('outputs')) {
      if (name !== 'report-dir') expect(entry).toContain(`value: \${{ steps.audits.outputs.${name} }}\n`);
    }
  });

  it('every input is in the environment of the Run audits step, under its own name in capitals', () => {
    const step = action.split('- name: Run audits\n')[1];
    const lines = [...declared('inputs').keys()].map((name) => `        ${name.toUpperCase().replaceAll('-', '_')}: \${{ inputs.${name} }}\n`);
    expect(lines.filter((line) => !step.includes(line))).toEqual([]);
  });
});

describe('action.yml wcag input', () => {
  it('is optional, empty by default, and reaches the audits step', () => {
    expect(action).toMatch(/^ {2}wcag:\n {4}description: .+\n {4}default: ''$/m);
    expect(action).toMatch(/^ {8}WCAG: \$\{\{ inputs\.wcag \}\}$/m);
  });
});

// Prove the resolved bash inherits the environment and can run node. The WSL
// launcher on Windows answers --version but sees neither env nor Windows paths.
const probe = spawnSync(
  'bash',
  ['--noprofile', '--norc', '-c', 'test "$ATELIER_BASH_PROBE" = ok && node -e ""'],
  { env: { ...process.env, ATELIER_BASH_PROBE: 'ok' } },
);
const hasBash = probe.status === 0;

// Stub CLI: say which audit it was asked for and exit with the code in
// STUB_A11Y or STUB_UX (default 0), or with N for a page called exit-N. Below 2
// it writes both report files first, like the real one. It reads its input to
// the end, so that a list of pages in there would lose the rest of them. On
// stderr it says what is in STUB_MESSAGE.
const STUB_CLI = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const [audit, page, , out] = process.argv.slice(2);
const code = Number(/exit-(\\d)/.exec(page)?.[1] ?? process.env[audit === 'a11y' ? 'STUB_A11Y' : 'STUB_UX'] ?? 0);
readFileSync(0);
const raw = {
  a11y: { violations: code ? [{ id: 'image-alt', impact: 'critical', help: 'Images need text', helpUrl: 'https://example.com', nodes: [{ target: ['img'] }] }] : [] },
  ux: { summary: { rules: { critical: 0, serious: code, moderate: 1, minor: 0 } }, violations: [] },
};
console.log('ran ' + process.argv.slice(2).join(process.env.STUB_SEPARATOR ?? ' '));
if (process.env.STUB_MESSAGE) console.error(process.env.STUB_MESSAGE);
if (code < 2) {
  mkdirSync(out, { recursive: true });
  writeFileSync(out + '/' + audit + '-raw.json', JSON.stringify(raw[audit]));
  writeFileSync(out + '/' + audit + '-report.md', '# ' + audit + ' report\\n');
}
process.exitCode = code;
`;

describe.skipIf(!hasBash)('action.yml Run audits step', () => {
  const script = runBlock('Run audits');
  const tmp = mkdtempSync(join(tmpdir(), 'action-yml-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const posix = (p) => p.split(sep).join('/');

  /** An action folder with the stub CLI and these parts of the real plugin. */
  const checkout = (name, parts) => {
    const plugin = join(tmp, name, 'plugins', 'atelier');
    for (const part of ['package.json', ...parts]) {
      cpSync(join(ROOT, 'plugins', 'atelier', part), join(plugin, part), { recursive: true });
    }
    mkdirSync(join(plugin, 'bin'));
    writeFileSync(join(plugin, 'bin', 'atelier'), STUB_CLI);
    return posix(join(tmp, name));
  };
  const actionPath = checkout('action', ['scripts', 'lib', 'skills']);

  let seq = 0;
  /** Run the step in a new workspace with these files in it. `env` adds to its environment. */
  const run = (audits, env = {}, files = []) => {
    const cwd = join(tmp, `run-${seq++}`);
    const output = join(cwd, 'output');
    const summary = join(cwd, 'summary');
    for (const file of ['output', 'summary', ...files]) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), '');
    }
    const r = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_ACTION_PATH: actionPath,
        GITHUB_OUTPUT: posix(output),
        GITHUB_STEP_SUMMARY: posix(summary),
        TARGET: 'page.html',
        MAX_TARGETS: '25',
        AUDITS: audits,
        DYNAMIC: 'false',
        BRAND: '',
        WCAG: '',
        ROOT: '',
        OUT: 'out',
        FAIL_ON: '',
        BASELINE: '',
        A11Y_IGNORE: '',
        A11Y_EXCLUDE: '',
        UX_IGNORE: '',
        ANNOTATIONS: 'true',
        GITHUB_WORKSPACE: cwd,
        ...env,
      },
    });
    const lines = readFileSync(output, 'utf8').split('\n').filter(Boolean);
    return { ...r, cwd, outputs: Object.fromEntries(lines.map((l) => l.split('='))), summary: readFileSync(summary, 'utf8') };
  };

  /** What a run printed while workflow commands were off, and what after it turned them on again. */
  const parts = ({ stdout }) => {
    const token = /^::stop-commands::(\d{4,})\n/.exec(stdout)?.[1];
    const [off, on, ...more] = stdout.split(`::${token}::\n`);
    expect(more).toEqual([]);
    return { token, off, on };
  };

  it('lets no text that an audit quotes act as a workflow command', () => {
    const quoted = 'x\n::error::hello\n##[error]hello\n';
    const r = run('a11y,ux', { STUB_A11Y: '1', STUB_MESSAGE: quoted });
    const { token, off, on } = parts(r);
    expect(off.split(quoted)).toHaveLength(3);
    expect(on).toMatch(/^::error title=image-alt::.*\n$/);
    // The runner reads stderr first, so nothing may go there.
    expect(r.stderr).toBe('');
    expect(parts(run('a11y')).token).not.toBe(token);
  });

  it('turns workflow commands on again whichever way it ends', () => {
    for (const [audits, env, status] of [['a11y', {}, 0], ['', {}, 2], ['bogus', {}, 2], ['a11y', { TARGET: '' }, 2]]) {
      const r = run(audits, env);
      expect(r.status).toBe(status);
      expect(parts(r).on).toBe('');
    }
  });

  it('exits 2 when the audits input is empty', () => {
    const r = run('');
    expect(r.status).toBe(2);
    expect(r.stdout).toContain('No audits selected');
    expect(r.outputs).toEqual({ 'exit-code': '2' });
  });

  it('exits 2 when the audits input holds only separators', () => {
    for (const input of [',', ' , ']) {
      const r = run(input);
      expect(r.status).toBe(2);
      expect(r.stdout).toContain('No audits selected');
    }
  });

  it('still exits 2 for an unknown audit name', () => {
    const r = run('bogus');
    expect(r.status).toBe(2);
    expect(r.stdout).toContain('Unknown audit: bogus');
    expect(r.outputs).toEqual({ 'exit-code': '2' });
  });

  it('exits 0 when a named audit runs and passes', () => {
    const one = run('a11y');
    expect(one.status, one.stdout).toBe(0);
    expect(one.outputs).toEqual({
      'exit-code': '0', 'a11y-critical': '0', 'a11y-serious': '0', 'ux-critical': '', 'ux-serious': '', 'violations-total': '0',
    });
    expect(run('a11y, ux').status).toBe(0);
  });

  it('exits with the highest audit code and reports the codes and counts', () => {
    const found = run('ux,a11y', { STUB_A11Y: '1' });
    expect(found.status, found.stdout).toBe(1);
    expect(found.outputs).toEqual({
      'exit-code': '1', 'a11y-critical': '1', 'a11y-serious': '0', 'ux-critical': '0', 'ux-serious': '0', 'violations-total': '2',
    });
    expect(found.summary).toMatch(/^\| Audit \|.*\n.*\n\| Accessibility \| 1 .* failed \|\n\| Runtime UX \| 0 .* passed \|\n\n# a11y report\n\n# ux report\n$/);

    const broke = run('a11y,ux', { STUB_A11Y: '2', STUB_UX: '1' });
    expect(broke.status).toBe(2);
    expect(broke.outputs).toEqual({
      'exit-code': '2', 'a11y-critical': '', 'a11y-serious': '', 'ux-critical': '0', 'ux-serious': '1', 'violations-total': '2',
    });
    expect(broke.summary).toContain('| Accessibility | | | | | could not run, see the step log |');
    expect(found.stdout + broke.stdout).not.toContain('::warning::');
  });

  it('prints annotations unless the input is false, with the same exit code', () => {
    for (const [value, lines] of [['true', 1], ['false', 0]]) {
      const r = run('a11y', { STUB_A11Y: '1', ANNOTATIONS: value });
      expect(r.status).toBe(1);
      expect(r.stdout.match(/^::error title=image-alt::.*$/gm) ?? []).toHaveLength(lines);
    }
    // The level follows fail-on.
    expect(run('a11y', { STUB_A11Y: '1', FAIL_ON: 'none' }).stdout).toMatch(/^::warning title=image-alt::/m);
  });

  it('keeps the exit code of the audits when the report script crashes', () => {
    const crashing = checkout('crashing-action', ['scripts', 'lib']);
    writeFileSync(join(crashing, 'plugins', 'atelier', 'scripts', 'action-report.mjs'), "throw new Error('boom');\n");
    for (const code of [0, 1]) {
      const r = run('a11y', { STUB_A11Y: String(code), GITHUB_ACTION_PATH: crashing });
      expect(r.stdout).toContain('boom');
      expect(r.status).toBe(code);
      expect(r.outputs).toEqual({ 'exit-code': String(code) });
      expect(parts(r).on).toMatch(/^::warning::.+$/m);
    }
  });

  it('runs every audit when the input is separated by newlines', () => {
    for (const input of ['a11y\nux\n', 'a11y\r\nux\r\n']) {
      const r = run(input);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('ran a11y');
      expect(r.stdout).toContain('ran ux');
    }
  });

  it('passes --root to both audits only when ROOT is set', () => {
    const withRoot = run('a11y,ux', { ROOT: 'dist' });
    expect(withRoot.status).toBe(0);
    expect(withRoot.stdout).toContain('ran a11y page.html --out out/a11y --root dist');
    expect(withRoot.stdout).toMatch(/ran ux page\.html --out out\/ux .*--root dist/);
    const without = run('a11y,ux');
    expect(without.status).toBe(0);
    expect(without.stdout).not.toContain('--root');
  });

  it('passes fail-on to both audits, and each ignore list to its own', () => {
    const r = run('a11y,ux', {
      FAIL_ON: 'moderate', A11Y_IGNORE: 'image-alt, region\r\nhtml-has-lang,\n', UX_IGNORE: 'no-unload-handler\nz-index-literal-smell',
    });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('ran a11y page.html --out out/a11y --fail-on=moderate --ignore=image-alt --ignore=region --ignore=html-has-lang\n');
    expect(r.stdout).toContain('ran ux page.html --out out/ux --fail-on=moderate --ignore=no-unload-handler --ignore=z-index-literal-smell\n');
  });

  it('passes the baseline to both audits, also when its name starts with a dash', () => {
    const known = join(tmp, '-known.json');
    writeFileSync(known, '{ "schemaVersion": "1", "a11y": [], "ux": [] }');
    for (const path of ['../-known.json', '-known.json']) {
      const r = run('a11y,ux', { BASELINE: path, STUB_A11Y: '1' });
      expect(r.status, r.stdout).toBe(1);
      expect(r.stdout).toContain(`ran a11y page.html --out out/a11y --baseline=${path}\n`);
      expect(r.stdout).toContain(`ran ux page.html --out out/ux --baseline=${path}\n`);
      // The report script reads the file too. A CLI that is not a stub would have refused the missing one.
      expect(r.stdout.includes('::warning::atelier could not write')).toBe(path === '-known.json');
    }
  });

  it('passes each line of a11y-exclude as one argument, unread by the shell', () => {
    const r = run('a11y,ux', { A11Y_EXCLUDE: '#cookie-banner\r\n  .ad, .promo > a  \n\n[title="$HOME `id` *"]\n--help', STUB_SEPARATOR: '|' });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('ran a11y|page.html|--out|out/a11y|--exclude=#cookie-banner|--exclude=.ad, .promo > a|--exclude=[title="$HOME `id` *"]|--exclude=--help\n');
    expect(r.stdout).toContain('ran ux|page.html|--out|out/ux\n');
  });

  it('adds no flag for an input that is empty or blank', () => {
    for (const env of [{}, { A11Y_IGNORE: ' , \n', A11Y_EXCLUDE: ' \r\n', UX_IGNORE: ',' }]) {
      const r = run('a11y,ux', env);
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toContain('ran a11y page.html --out out/a11y\n');
      expect(r.stdout).toContain('ran ux page.html --out out/ux\n');
    }
  });

  it('passes --wcag to the a11y audit only, and only when WCAG is set', () => {
    const r = run('a11y,ux', { WCAG: '2.2' });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('ran a11y page.html --out out/a11y --wcag 2.2\n');
    expect(r.stdout).toContain('ran ux page.html --out out/ux\n');
  });

  it('still exits 2 when the input is only newlines', () => {
    expect(run('\n\n').status).toBe(2);
  });

  it('audits every page of a glob, also after one that failed or could not run', () => {
    const files = ['site/exit-1.html', 'site/exit-2.html', 'site/ok/index.html', 'site/style.css'];
    const r = run('a11y,ux', { TARGET: 'site/**/*.html', ROOT: 'site' }, files);
    expect(r.status, r.stdout).toBe(2);
    expect(r.stdout.match(/^ran .*$/gm)).toEqual(['exit-1', 'exit-2', 'ok/index'].flatMap((page) => ['a11y', 'ux'].map(
      (audit) => `ran ${audit} ./site/${page}.html --out out/site-${page.replace('/', '-')}/${audit} --root site`,
    )));
    expect(r.outputs).toEqual({
      'exit-code': '2', 'a11y-critical': '1', 'a11y-serious': '0', 'ux-critical': '0', 'ux-serious': '1', 'violations-total': '4',
    });
    const rows = r.summary.split('\n').filter((line) => line.startsWith('| `')).map((line) => line.split(' | ')).map((cells) => [cells[0], cells[1], cells.at(-1)]);
    expect(rows).toEqual([
      ['| `site-exit-1`', 'Accessibility', 'failed |'],
      ['| `site-exit-1`', 'Runtime UX', 'failed |'],
      ['| `site-exit-2`', 'Accessibility', 'could not run, see the step log |'],
      ['| `site-exit-2`', 'Runtime UX', 'could not run, see the step log |'],
      ['| `site-ok-index`', 'Accessibility', 'passed |'],
      ['| `site-ok-index`', 'Runtime UX', 'passed |'],
    ]);
    expect(r.stdout).toMatch(/^::error file=site\/exit-1\.html,title=image-alt::.* Page: \.\/site\/exit-1\.html\. /m);
    expect(r.stdout).not.toContain('::warning::');
  });

  it('exits 1 when a page of a list has findings and the last one has none', () => {
    const r = run('ux', { TARGET: 'https://example.com/exit-1\r\nhttps://example.com/?a=1,2\n' });
    expect(r.status, r.stdout).toBe(1);
    expect(r.outputs['exit-code']).toBe('1');
    expect(r.stdout).toContain('ran ux https://example.com/?a=1,2 --out out/index/ux\n');
  });

  it('runs no audit when the target cannot be used', () => {
    const files = ['a.html', 'b.html', 'c.html'];
    for (const [env, message] of [
      [{ TARGET: 'dist/**/*.html' }, 'matches "dist/**/*.html"'],
      [{ TARGET: 'a.html\nb.html\nc.html', MAX_TARGETS: '2' }, 'target names 3 pages, but max-targets is 2'],
      [{ TARGET: 'a.html', MAX_TARGETS: 'all' }, 'max-targets must be a whole number'],
      [{ TARGET: '' }, 'target is empty'],
    ]) {
      const r = run('a11y,ux', env, files);
      expect(r.status).toBe(2);
      expect(r.outputs).toEqual({ 'exit-code': '2' });
      expect(r.stdout).toContain(message);
      expect(r.stdout).not.toContain('ran ');
      expect(r.summary).toBe('');
    }
  });

  it('exits 2 when the script that lists the pages crashes', () => {
    const crashing = checkout('no-list-action', ['scripts', 'lib']);
    writeFileSync(join(crashing, 'plugins', 'atelier', 'scripts', 'action-targets.mjs'), "console.log('.\\tpage.html');\nthrow new Error('boom');\n");
    const r = run('a11y', { GITHUB_ACTION_PATH: crashing });
    expect(r.stdout).toContain('boom');
    expect(r.status).toBe(2);
    expect(r.outputs).toEqual({ 'exit-code': '2' });
    expect(parts(r)).toMatchObject({ off: expect.not.stringContaining('ran '), on: '' });
  });

  it('passes the name of a page as one argument, unread by the shell', () => {
    // Only characters that Windows allows too. Without ./ in front, the first name would be a flag.
    const files = ["--out=x $(touch hacked) `touch hacked` 'a'; b & c #%0A.html", ' d.html'];
    const r = run('a11y', { TARGET: '*.html', STUB_SEPARATOR: '|' }, files);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout.match(/^ran .*$/gm)).toEqual([
      'ran a11y|./ d.html|--out|out/d/a11y',
      `ran a11y|./${files[0]}|--out|out/out-x-touch-hacked-touch-hacked-a-b-c-0A/a11y`,
    ]);
    expect(readdirSync(r.cwd)).not.toContain('hacked');
  });
});
