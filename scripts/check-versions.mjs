#!/usr/bin/env node
/**
 * check-versions.mjs: fail when version strings drift apart, or when an action
 * is not pinned to a commit.
 *
 * Checks, in one pass:
 *   - package.json, plugins/atelier/package.json and
 *     plugins/atelier/.claude-plugin/plugin.json carry the same version
 *   - the marketplace entry does not also set a version (plugin.json wins
 *     silently, so a second copy only goes stale)
 *   - the README version badge matches
 *   - CHANGELOG.md has a section for the version
 *   - root devDependencies that mirror plugin dependencies (for tests) use
 *     the exact same pins
 *   - docs/getting-started.md pins no other release (`atelier X doctor`,
 *     `--branch vX`, `atelier@vX`; the floating `@v1` tag is fine) and
 *     CLAUDE.md names the current major.minor
 *   - every third-party action in .github/workflows and action.yml is pinned to
 *     a full commit, with its release in a comment (`@<commit> # vX.Y.Z`)
 *   - with --tag vX.Y.Z, the tag matches too
 *
 * Usage: node scripts/check-versions.mjs [--tag v1.0.0]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const json = (p) => JSON.parse(read(p));

const problems = [];
const rootPkg = json('package.json');
const pluginPkg = json('plugins/atelier/package.json');
const manifest = json('plugins/atelier/.claude-plugin/plugin.json');
const marketplace = json('.claude-plugin/marketplace.json');
const version = rootPkg.version;

if (pluginPkg.version !== version) problems.push(`plugins/atelier/package.json is ${pluginPkg.version}, expected ${version}`);
if (manifest.version !== version) problems.push(`plugin.json is ${manifest.version}, expected ${version}`);
for (const p of marketplace.plugins ?? []) {
  if ('version' in p) problems.push(`marketplace.json entry "${p.name}" sets version; keep it only in plugin.json`);
}

const badge = read('README.md').match(/badge\/version-([0-9A-Za-z.\-]+?)-[0-9a-f]{6}/);
if (!badge) problems.push('README.md has no version badge');
else if (badge[1].replace(/--/g, '-') !== version) problems.push(`README badge is ${badge[1]}, expected ${version}`);

if (!new RegExp(`^## \\[${version.replace(/\./g, '\\.')}\\]`, 'm').test(read('CHANGELOG.md'))) {
  problems.push(`CHANGELOG.md has no "## [${version}]" section`);
}

for (const [name, pin] of Object.entries(rootPkg.devDependencies ?? {})) {
  const pluginPin = pluginPkg.dependencies?.[name];
  if (pluginPin && pluginPin !== pin) problems.push(`${name}: root pins ${pin}, plugin pins ${pluginPin}`);
}

// Exact release pins in the install docs. The floating `@v1` tag has no
// full semver, so it never matches.
const SEMVER = '(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.]+)?)';
const gettingStarted = read('docs/getting-started.md');
for (const src of [`atelier ${SEMVER} doctor`, `For atelier ${SEMVER} it is`, `--branch v${SEMVER}`, `atelier@v${SEMVER}`]) {
  for (const m of gettingStarted.matchAll(new RegExp(src, 'g'))) {
    if (m[1] !== version) problems.push(`docs/getting-started.md pins ${m[1]}, expected ${version}`);
  }
}
const claudeVersion = read('CLAUDE.md').match(/version (\d+\.\d+)\b/);
const minor = version.split('.').slice(0, 2).join('.');
if (!claudeVersion) problems.push('CLAUDE.md has no "version X.Y" line');
else if (claudeVersion[1] !== minor) problems.push(`CLAUDE.md says version ${claudeVersion[1]}, expected ${minor}`);

// A tag can be moved to other code, a commit cannot. USES finds the first
// third-party `uses` on a line, also written `{ uses: x }`, `"uses": x` or
// `uses : x`. Comment lines do not count: one in release.yml has a `uses:` too.
const USES = /^(?!\s*#).*?\buses["']?\s*:(?!\s*\.\/)(.*)/;
const PINNED = new RegExp(`^[^\\s@]+@[0-9a-f]{40} # v${SEMVER}$`);
const workflows = readdirSync(join(root, '.github/workflows')).filter((f) => /\.ya?ml$/.test(f));
for (const file of ['action.yml', ...workflows.map((f) => `.github/workflows/${f}`)]) {
  for (const [i, line] of read(file).split(/\r?\n/).entries()) {
    const uses = line.match(USES)?.[1].trim();
    if (uses === undefined || PINNED.test(uses)) continue;
    problems.push(`${file}:${i + 1} uses ${uses}, expected owner/repo@<40-character commit> # vX.Y.Z`);
  }
}

const tagIdx = process.argv.indexOf('--tag');
if (tagIdx !== -1) {
  const tag = process.argv[tagIdx + 1] ?? '';
  if (tag.replace(/^v/, '') !== version) problems.push(`tag ${tag} does not match version ${version}`);
}

if (problems.length) {
  console.error(`Version check failed:\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
console.log(`All version strings agree on ${version}.`);
