/**
 * design-token-sync: generate design tokens from .atelier/brand.json.
 *
 * API:
 *   import { checkTokens, syncTokens } from '<skill dir>/index.mjs';
 *   const written = await syncTokens({ projectRoot, outDir: 'dist/tokens', targets: ['css', 'dts'] });
 *   const { stale, missing } = await checkTokens({ projectRoot, outDir: 'dist/tokens', targets: ['css', 'dts'] });
 *
 * CLI:
 *   node index.mjs [projectRoot] [--root <dir>] [--out <dir>] [--targets css,tailwind,dts,figma,tailwind4] [--check]
 */
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { isMain } from '../../lib/cli.mjs';
import { readTextFile, resolveOutPath, writeFileAtomic } from '../../lib/io.mjs';
import { PreflightError, formatError } from '../../lib/preflight.mjs';
import { emitCss } from './emitters/css.mjs';
import { emitDts } from './emitters/dts.mjs';
import { emitFigmaVariables } from './emitters/figma.mjs';
import { emitJs } from './emitters/js.mjs';
import { easingEntries } from './emitters/shared.mjs';
import { emitTailwind } from './emitters/tailwind.mjs';
import { emitTailwindTheme } from './emitters/tailwind-theme.mjs';

export { emitCss, emitDts, emitFigmaVariables, emitJs, emitTailwind, emitTailwindTheme };

/** Output groups accepted by `targets` / `--targets`. */
export const TARGETS = Object.freeze(['css', 'tailwind', 'dts', 'figma', 'tailwind4']);

/** The groups written when no targets are given. tailwind4 is opt-in, so such a run keeps its files. */
const DEFAULT_TARGETS = Object.freeze(['css', 'tailwind', 'dts', 'figma']);

/** Every file syncTokens can write, in the order of the returned paths. */
const ARTIFACTS = [
  { target: 'css', name: 'tokens.css', emit: emitCss },
  { target: 'tailwind', name: 'tailwind.config.js', emit: emitTailwind },
  { target: 'dts', name: 'tokens.d.ts', emit: emitDts },
  { target: 'figma', name: 'figma-variables.json', emit: emitFigmaVariables },
  { target: 'dts', name: 'tokens.js', emit: emitJs },
  { target: 'tailwind4', name: 'tailwind-theme.css', emit: emitTailwindTheme },
];

/**
 * Normalize a targets option (array or comma-separated string) to a Set.
 * @param {string|string[]|undefined} targets - undefined means the default groups.
 * @returns {Set<string>}
 */
export function parseTargets(targets) {
  if (targets === undefined) return new Set(DEFAULT_TARGETS);
  const list = (Array.isArray(targets) ? targets : String(targets).split(','))
    .map((t) => String(t).trim())
    .filter(Boolean);
  if (list.length === 0) throw new TypeError(`targets is empty; choose from ${TARGETS.join(', ')}`);
  for (const t of list) {
    if (!TARGETS.includes(t)) throw new TypeError(`unknown target "${t}"; choose from ${TARGETS.join(', ')}`);
  }
  return new Set(list);
}

async function loadBrandMemory() {
  try {
    return await import('../brand-memory/index.mjs');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      throw new PreflightError(`atelier dependencies are missing: ${err.message.split('\n')[0]}`, {
        code: 'DEPS_MISSING',
        fix: 'Reinstall the plugin (/plugin install atelier@atelier), or run `npm ci` in the plugin directory.',
        cause: err,
      });
    }
    throw err;
  }
}

/**
 * Load brand.json and render the requested token files in memory. Takes the
 * syncTokens options of the same names and writes nothing.
 * @returns {Promise<{ cfg: object, root: string, files: { path: string, content: string }[] }>}
 */
async function renderTokens({ projectRoot = process.cwd(), outDir = 'dist/tokens', targets }) {
  const wanted = parseTargets(targets);
  const root = resolve(projectRoot);
  const { loadBrand } = await loadBrandMemory();
  const cfg = await loadBrand(root);

  const outPath = resolve(root, outDir);
  const files = ARTIFACTS
    .filter((a) => wanted.has(a.target))
    .map((a) => ({ path: join(outPath, a.name), content: a.emit(cfg) }));
  return { cfg, root, files };
}

/**
 * Load `<projectRoot>/.atelier/brand.json`, render the requested token files,
 * and write them to outDir. All files are rendered before any is written, so
 * a bad value leaves the previous output untouched.
 *
 * Files by target: css -> tokens.css, tailwind -> tailwind.config.js,
 * dts -> tokens.d.ts + tokens.js, figma -> figma-variables.json,
 * tailwind4 -> tailwind-theme.css.
 *
 * @param {{
 *   projectRoot?: string,
 *   outDir?: string,
 *   targets?: string[]|string,
 *   onWarning?: (message: string) => void,
 * }} [options]
 *   projectRoot: directory holding .atelier/brand.json (default: cwd).
 *   outDir: output directory; absolute, or relative to projectRoot (default 'dist/tokens').
 *   targets: subset of TARGETS, as an array or comma-separated string (default: all but
 *     tailwind4).
 *   onWarning: receives one message per motion.easing value that is left out because
 *     it is not a plain CSS easing (default: printed to stderr).
 * @returns {Promise<string[]>} Absolute paths of the written files.
 */
export async function syncTokens({ projectRoot, outDir, targets, onWarning } = {}) {
  if (onWarning != null && typeof onWarning !== 'function') {
    throw new TypeError('onWarning must be a function (message) => void');
  }
  const warn = onWarning ?? ((message) => process.stderr.write(`atelier: warning: ${message}\n`));
  const { cfg, root, files } = await renderTokens({ projectRoot, outDir, targets });
  for (const [key, value] of easingEntries(cfg).skipped) {
    warn(`motion.easing.${key} is left out: ${JSON.stringify(value)} is not a CSS easing keyword such as ease-out, or cubic-bezier(), steps() or linear() with plain arguments.`);
  }

  for (const { path } of files) resolveOutPath(path, root); // all of them first, so a refusal leaves no partial set
  for (const { path, content } of files) writeFileAtomic(path, content, root);
  return files.map((f) => f.path);
}

/**
 * Compare the token files on disk with the ones syncTokens would write now.
 * Read-only: it creates no file and no directory. CRLF line endings and a byte
 * order mark do not count as a difference.
 *
 * @param {{
 *   projectRoot?: string,
 *   outDir?: string,
 *   targets?: string[]|string,
 * }} [options] The values the files were generated with; see syncTokens.
 * @returns {Promise<{ stale: string[], missing: string[] }>} Absolute paths of the files
 *   whose text differs and of the files that do not exist, in the order syncTokens uses.
 */
export async function checkTokens({ projectRoot, outDir, targets } = {}) {
  const { files } = await renderTokens({ projectRoot, outDir, targets });
  const stale = [];
  const missing = [];
  for (const { path, content } of files) {
    let text;
    try {
      text = readTextFile(path);
    } catch (err) {
      // ENOTDIR: a folder in the path is a file, which Windows reports as ENOENT.
      if (!['ENOENT', 'ENOTDIR'].includes(err.cause?.code)) throw err;
      missing.push(path);
      continue;
    }
    if (text.replace(/\r\n/g, '\n') !== content) stale.push(path);
  }
  return { stale, missing };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const USAGE = `Usage: atelier tokens [projectRoot] [options]

Generate design tokens from <projectRoot>/.atelier/brand.json.

Options:
  --root <dir>       project root holding .atelier/brand.json (default: current directory)
  --out <dir>        output directory, absolute or relative to the project root
                     (default: dist/tokens)
  --targets <list>   comma-separated outputs: css,tailwind,dts,figma,tailwind4
                     (default: all but tailwind4)
  --check            write nothing; list the files that do not match brand.json and
                     exit 1 when there are any
  -h, --help         show this help

Targets:
  css        tokens.css               :root custom properties (--color-*, --font-*,
                                      --duration-*, --easing-*, --radius-*)
  tailwind   tailwind.config.js       theme.extend colors, fontFamily, transitionDuration,
                                      transitionTimingFunction and borderRadius
  dts        tokens.js, tokens.d.ts   typed constants (colors, fonts, durations, easings,
                                      radii, one const per color)
  figma      figma-variables.json     body for POST /v1/files/:file_key/variables
  tailwind4  tailwind-theme.css       @theme block for Tailwind 4 (--color-*, --font-*,
                                      --radius-*, --ease-*, --transition-duration-*)

Durations, easings and radii come from motion.duration, motion.easing and
surfaces.radius, and are written only when brand.json has them. An easing must be
a CSS easing keyword, or cubic-bezier(), steps() or linear() with plain arguments;
anything else is left out with a warning on stderr. Wrong arguments, such as three
numbers for cubic-bezier(), are written without a warning.

Prints each written file's absolute path on its own line, or with --check a
"stale: <path>" or "missing: <path>" line for each file that does not match.

Exit codes:
  0  files written; with --check, every file is up to date
  1  --check found a stale or missing file
  2  usage error or failure`;

const CLI_OPTIONS = {
  root: { type: 'string' },
  out: { type: 'string' },
  targets: { type: 'string' },
  check: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

/**
 * Run the CLI.
 * @param {string[]} [argv] - Arguments after the script path.
 * @param {{ stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [io]
 * @returns {Promise<number>} Exit code.
 */
export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const usageError = (message) => {
    stderr.write(`atelier: ${message}\n\n${USAGE}\n`);
    return 2;
  };

  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: CLI_OPTIONS, allowPositionals: true, strict: true }));
  } catch (err) {
    if (argv.includes('--help') || argv.includes('-h')) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    return usageError(err.message);
  }
  if (values.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (positionals.length > 1) return usageError(`expected at most one project root, got ${positionals.length}`);
  if (positionals.length === 1 && values.root !== undefined) {
    return usageError('give the project root as an argument or with --root, not both');
  }
  for (const flag of ['root', 'out', 'targets']) {
    if (values[flag] !== undefined && values[flag].trim() === '') return usageError(`--${flag} needs a value`);
  }
  let targets;
  try {
    targets = values.targets === undefined ? undefined : [...parseTargets(values.targets)];
  } catch (err) {
    return usageError(err.message);
  }

  const options = { projectRoot: values.root ?? positionals[0] ?? process.cwd(), outDir: values.out, targets };
  try {
    if (values.check) {
      const { stale, missing } = await checkTokens(options);
      for (const file of stale) stdout.write(`stale: ${file}\n`);
      for (const file of missing) stdout.write(`missing: ${file}\n`);
      if (stale.length + missing.length > 0) {
        stderr.write('atelier: the token files do not match brand.json; run the same command without --check to regenerate them\n');
        return 1;
      }
      stdout.write('The token files match brand.json.\n');
      return 0;
    }
    const written = await syncTokens({
      ...options,
      onWarning: (message) => stderr.write(`atelier: warning: ${message}\n`),
    });
    for (const file of written) stdout.write(`${file}\n`);
    return 0;
  } catch (err) {
    stderr.write(`${formatError(err)}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await runCli();
}
