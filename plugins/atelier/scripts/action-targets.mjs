/**
 * action-targets.mjs: the pages that the GitHub Action audits. action.yml runs
 * it before the audits and loops over what it prints, one line per page: the
 * folder for the reports of the page, a tab, and the page as the CLIs take it.
 * When it cannot tell which pages are meant, or there are too many, it prints
 * one line on stderr and exits 2.
 *
 * Environment:
 *   TARGET        the Action's input: a URL, a path or a glob, or a list with one per line
 *   MAX_TARGETS   the most pages TARGET may add up to
 */
import { existsSync, globSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isMain } from '../lib/cli.mjs';
import { formatError } from '../lib/preflight.mjs';

/** How much of the path of a page the name of its folder keeps, in characters. */
const MAX_NAME = 80;

// A scheme has two characters or more: C:\page.html is a path.
const isUrl = (entry) => /^[a-z][a-z0-9+.-]+:/i.test(entry);

/** True for a pattern. The name of a file that exists, such as [slug].html, is not one. */
const isGlob = (entry, cwd) => /[*?[{]/.test(entry) && !isUrl(entry) && !existsSync(resolve(cwd, entry));

/** The HTML files that a glob finds, sorted. */
function expand(pattern, cwd) {
  // Saves the walk through every package. The filter below decides, because Node 22.0 asks this only about what ** finds.
  const exclude = (path) => /(?:^|[\\/])node_modules$/.test(path);
  // Without ./ in front, because only behind it Node lets ** into a linked folder.
  const files = globSync(pattern.replace(/^(?:\.\/+)+/, ''), { cwd, exclude })
    .map((file) => file.split(sep).join('/'))
    .filter((file) => /\.html?$/i.test(file) && !file.split('/').includes('node_modules'))
    // A link that leads nowhere stays, so that its audit fails and it is not left out in silence.
    .filter((file) => statSync(resolve(cwd, file), { throwIfNoEntry: false })?.isFile() !== false)
    .sort();
  if (files.length === 0) throw new Error(`no .html or .htm file in ${cwd} matches ${JSON.stringify(pattern)}`);
  // Behind ./ no name can be read as a flag or as a URL.
  return files.map((file) => (isAbsolute(file) ? file : `./${file}`));
}

/** The same text for every spelling of one page: dist/a.html, ./dist/a.html and its file: URL. */
function identity(page, cwd) {
  if (!isUrl(page)) return pathToFileURL(resolve(cwd, page)).href;
  return URL.canParse(page) ? new URL(page).href : page;
}

/** What the folder of a page is called: its path without .html, with nothing in it but letters, digits, dots, underscores and hyphens. */
function folderName(page) {
  const path = isUrl(page) && URL.canParse(page) ? new URL(page).pathname : page;
  const trim = (name) => name.replace(/^[.-]+|[.-]+$/g, '');
  const name = trim(path.replace(/\.html?$/i, '').replace(/[^\w.-]+/g, '-'));
  return trim(name.slice(-MAX_NAME)) || 'index';
}

/**
 * @param {string} target - the Action's input
 * @param {string} maxTargets - the Action's input
 * @param {string} cwd - the folder that paths and globs start from
 * @returns {Array<{ folder: string, page: string }>} in the order of the list. The folder is '.' for
 *   one page that is named outright, and a name of its own for each page of a list or a glob.
 * @throws {Error} when target names no page, too many, or one that does not fit on a line of the output
 */
export function listPages(target, maxTargets, cwd) {
  const max = /^\d+$/.test(maxTargets) ? Number(maxTargets) : 0;
  if (max === 0) throw new Error(`max-targets must be a whole number from 1 up, not ${JSON.stringify(maxTargets)}`);
  const entries = target.split(/[\r\n]+/).map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) throw new Error('target is empty; give it a URL, a path to an HTML file or a glob');

  const single = entries.length === 1 && !isGlob(entries[0], cwd);
  const pages = new Map();
  for (const page of entries.flatMap((entry) => (isGlob(entry, cwd) ? expand(entry, cwd) : entry))) {
    if (/[\t\r\n]/.test(page)) throw new Error(`the name of a page cannot have a tab or a line break: ${JSON.stringify(page)}`);
    const id = identity(page, cwd);
    if (!pages.has(id)) pages.set(id, page);
  }
  if (pages.size > max) throw new Error(`target names ${pages.size} pages, but max-targets is ${max}; raise it to audit them all`);
  if (single) return [{ folder: '.', page: entries[0] }];

  const taken = new Set();
  return [...pages.values()].map((page) => {
    const name = folderName(page);
    let folder = name;
    // Without regard to case, because some disks ignore it.
    for (let n = 2; taken.has(folder.toLowerCase()); n++) folder = `${name}-${n}`;
    taken.add(folder.toLowerCase());
    return { folder, page };
  });
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ cwd?: string, stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [io]
 * @returns {number} 0, or 2 when there is nothing to audit.
 */
export function main(env = process.env, { cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const pages = listPages(env.TARGET, env.MAX_TARGETS, cwd);
    stdout.write(pages.map(({ folder, page }) => `${folder}\t${page}\n`).join(''));
    return 0;
  } catch (err) {
    stderr.write(`${formatError(err)}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = main();
