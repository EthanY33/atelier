import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILES = [
  'scripts/check-versions.mjs',
  'package.json',
  'plugins/atelier/package.json',
  'plugins/atelier/.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  'README.md',
  'CHANGELOG.md',
  'CLAUDE.md',
  'docs/getting-started.md',
  'action.yml',
  '.github/workflows/audit.yml',
  '.github/workflows/ci.yml',
  '.github/workflows/release.yml',
];
const version = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;

let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'atelier-checkver-'));
  for (const f of FILES) {
    mkdirSync(dirname(join(tmp, f)), { recursive: true });
    cpSync(join(repo, f), join(tmp, f));
  }
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = () => spawnSync(process.execPath, [join(tmp, 'scripts/check-versions.mjs')], { encoding: 'utf8' });
const edit = (file, fn) => writeFileSync(join(tmp, file), fn(readFileSync(join(tmp, file), 'utf8')));

describe('check-versions doc pins', () => {
  it('passes on the repo as committed', () => {
    const r = run();
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('fails when getting-started.md pins another release', () => {
    edit('docs/getting-started.md', (s) => s.replaceAll(version, '0.9.0'));
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('docs/getting-started.md');
    expect(r.stderr).toContain('0.9.0');
  });

  it('allows the floating major tag', () => {
    edit('docs/getting-started.md', (s) => `${s}\nUse EthanY33/atelier@v1 to float.\n`);
    expect(run().status).toBe(0);
  });

  it('fails when CLAUDE.md names another minor version', () => {
    edit('CLAUDE.md', (s) => s.replace(/version \d+\.\d+/, 'version 0.9'));
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('CLAUDE.md');
  });
});

describe('check-versions action pins', () => {
  const COMMIT = '0123456789abcdef0123456789abcdef01234567';
  // GitHub also runs .yaml workflows. The repo has none, so this covers them.
  const extra = '.github/workflows/extra.yaml';
  const runWith = (...lines) => {
    writeFileSync(join(tmp, extra), `${lines.join('\n')}\n`);
    return run();
  };

  it('fails in action.yml and every workflow when a pin goes back to a tag', () => {
    const files = FILES.filter((f) => f.endsWith('.yml'));
    for (const f of files) edit(f, (s) => s.replace(/@[0-9a-f]{40} # (v\d+).*/, '@$1'));
    const r = run();
    expect(r.status).toBe(1);
    for (const f of files) expect(r.stderr).toMatch(new RegExp(`${f}:\\d+ uses actions/[a-z-]+@v\\d+,`));
  });

  it('names the file and line of anything but a full commit with its release', () => {
    const bad = [
      'actions/checkout@v7',
      'actions/checkout@main # v7.0.1',
      `actions/checkout@${COMMIT}`,
      `actions/checkout@${COMMIT} # v7`,
      `actions/checkout@${COMMIT.slice(0, 7)} # v7.0.1`,
      'owner/repo/.github/workflows/build.yml@v1',
    ];
    const r = runWith(...bad.map((uses) => `      - uses: ${uses}`));
    expect(r.status).toBe(1);
    bad.forEach((uses, i) => expect(r.stderr).toContain(`${extra}:${i + 1} uses ${uses}, expected`));
  });

  it('finds the key in braces, in quotes, with a space before its colon or after a local action', () => {
    const lines = [
      '      - { uses: actions/checkout@v7 }',
      '      - {uses: actions/checkout@v7, with: {fetch-depth: 0}}',
      '      - { name: "Build #1", uses: actions/checkout@v7 }',
      '      - {"uses":"actions/checkout@v7"}',
      '      - "uses": actions/checkout@v7',
      "        'uses': actions/checkout@v7",
      '      - uses : actions/checkout@v7',
      '    steps: [{ uses: ./ }, { uses: actions/checkout@v7 }]',
      '    steps: [uses: actions/checkout@v7, uses: ./]',
    ];
    const r = runWith(...lines);
    expect(r.status).toBe(1);
    lines.forEach((_, i) => expect(r.stderr).toMatch(new RegExp(`${extra}:${i + 1} uses "?actions/checkout@v7`)));
  });

  it('passes a pinned action, a local one and a comment', () => {
    const r = runWith(
      `      - uses: actions/checkout@${COMMIT} # v7.0.1`,
      `        uses: owner/repo/sub/path@${COMMIT} # v1.2.3`,
      '      - uses: ./',
      '        uses: ./.github/actions/build',
      '      - { uses: ./, with: { target: page.html } }',
      '      # `uses: EthanY33/atelier@v1` resolves through a floating major tag.',
      '      # uses: actions/checkout@v7',
      '      # - { uses: actions/checkout@v7 }',
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
