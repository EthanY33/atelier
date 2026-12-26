/**
 * plugins/atelier/scripts/action-targets.mjs, run in-process in a folder of
 * empty files. tests/action-yml.test.mjs runs it from the action's own shell.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../plugins/atelier/scripts/action-targets.mjs';

let cwd;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'action-targets-'));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function touch(...files) {
  for (const file of files) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), '');
  }
}

/** Run the script as action.yml does. `pages` has a [folder, page] pair for each line it printed. */
function run(target, max = '25') {
  let stdout = '';
  let stderr = '';
  const io = { stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } };
  const code = main({ TARGET: target, MAX_TARGETS: max }, { cwd, ...io });
  return { code, stderr, pages: stdout.split('\n').filter(Boolean).map((line) => line.split('\t')) };
}

/** The pages of a target that has to be accepted. */
function pagesOf(target, max) {
  const { code, stderr, pages } = run(target, max);
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  return pages;
}

describe('one plain target', () => {
  it('keeps the report folder itself and goes to the audits as written', () => {
    touch('dist/index.html');
    // What is not there passes too: the audits say what is wrong with it.
    for (const target of ['dist/index.html', './dist/index.html', 'dist', 'gone.html', 'example.com', 'my page.html', 'C:\\site\\page.html', 'file:///srv/page.html', 'https://example.com/']) {
      expect(pagesOf(target), target).toEqual([['.', target]]);
    }
    expect(pagesOf('dist/index.html\n')).toEqual([['.', 'dist/index.html']]);
  });

  it('is a whole URL, also with a comma and the characters of a glob', () => {
    const url = 'https://example.com/a,b?tags=[x]*&range={1,2}';
    expect(pagesOf(url)).toEqual([['.', url]]);
  });

  it('is a file with the characters of a glob when that file exists', () => {
    touch('pages/[slug].html', 'pages/s.html');
    expect(pagesOf('pages/[slug].html')).toEqual([['.', 'pages/[slug].html']]);
    rmSync(join(cwd, 'pages/[slug].html'));
    expect(pagesOf('pages/[slug].html')).toEqual([['pages-s', './pages/s.html']]);
  });
});

describe('a glob', () => {
  it('finds pages of the same name in different folders, sorted, each with a report folder of its own', () => {
    touch('dist/index.html', 'dist/blog/index.html', 'dist/about.htm', 'dist/index.css', 'other.html');
    expect(pagesOf('dist/**/*.html')).toEqual([['dist-blog-index', './dist/blog/index.html'], ['dist-index', './dist/index.html']]);
    expect(pagesOf('dist/*')).toEqual([['dist-about', './dist/about.htm'], ['dist-index', './dist/index.html']]);
  });

  it('gives a single page a folder too, so that the paths stay when a page is added', () => {
    touch('dist/index.html');
    expect(pagesOf('dist/*.html')).toEqual([['dist-index', './dist/index.html']]);
  });

  it('can be absolute', () => {
    touch('dist/index.html');
    const dist = join(cwd, 'dist').split(sep).join('/');
    expect(pagesOf(`${dist}/*.html`).map(([, page]) => page)).toEqual([`${dist}/index.html`]);
  });

  it('puts ./ in front of a name that would read as a flag', () => {
    touch('--out=x.html');
    expect(pagesOf('*.html')).toEqual([['out-x', './--out=x.html']]);
  });

  it('skips node_modules, hidden folders, linked folders and folders with the name of a page', () => {
    touch('dist/index.html', 'dist/node_modules/pkg/a.html', 'node_modules/pkg/b.html', 'dist/.cache/c.html', 'dist/old.html/style.css', 'elsewhere/d.html');
    symlinkSync(join(cwd, 'elsewhere'), join(cwd, 'dist', 'linked'), 'junction');
    for (const target of ['dist/**/*.html', './dist/**/*.html', './/dist/**/*.html', '{dist,node_modules}/**/*.html']) {
      expect(pagesOf(target).map(([, page]) => page), target).toEqual(['./dist/index.html']);
    }
    // Not only under **.
    for (const target of ['*/pkg/*.html', 'dist/*/d.html']) expect(run(target).code, target).toBe(2);
    // A pattern can name a linked folder.
    expect(pagesOf('dist/linked/*.html').map(([, page]) => page)).toEqual(['./dist/linked/d.html']);
  });

  it('keeps a link that leads nowhere, so that its audit fails and it is not left out in silence', () => {
    touch('dist/index.html');
    symlinkSync(join(cwd, 'gone'), join(cwd, 'dist', 'broken.html'), 'junction');
    expect(pagesOf('dist/*.html').map(([, page]) => page)).toEqual(['./dist/broken.html', './dist/index.html']);
  });
});

describe('a list', () => {
  it('has one page or glob per line, in any mix, and keeps its order', () => {
    touch('dist/b.html', 'dist/a.html');
    const pages = [['blog-post-1', 'http://localhost:3000/blog/post-1/?draft=1'], ['dist-a', './dist/a.html'], ['dist-b', './dist/b.html'], ['gone', 'gone.html']];
    for (const newline of ['\n', '\r\n']) {
      expect(pagesOf(['', '  http://localhost:3000/blog/post-1/?draft=1  ', 'dist/*.html', '', 'gone.html', ''].join(newline))).toEqual(pages);
    }
  });

  it('does not split on commas', () => {
    expect(pagesOf('a.html,b.html')).toEqual([['.', 'a.html,b.html']]);
  });

  it('drops a page that is named again in any spelling, and still counts as a list', () => {
    touch('dist/index.html');
    const spellings = ['dist/index.html', './dist/index.html', 'dist/*.html', 'dist/x/../index.html', join(cwd, 'dist', 'index.html'), pathToFileURL(join(cwd, 'dist', 'index.html')).href];
    expect(pagesOf(spellings.join('\n'), '1')).toEqual([['dist-index', 'dist/index.html']]);
    expect(pagesOf('https://example.com\nhttps://example.com/\nhttps://example.com/?p=2')).toEqual([['index', 'https://example.com'], ['index-2', 'https://example.com/?p=2']]);
  });
});

describe('report folders', () => {
  /** The folder names a list gets. */
  const foldersOf = (...pages) => pagesOf(pages.join('\n')).map(([folder]) => folder);

  it('are named after the path, with a hyphen for what is not safe everywhere', () => {
    expect(foldersOf('dist/en us/a+b_c-1.2.html', "x$(id)`;'&|.htm", '../up/page.HTML', 'https://example.com/caf%C3%A9.html#top', 'https://', '\u65e5\u672c.html')).toEqual([
      'dist-en-us-a-b_c-1.2', 'x-id', 'up-page', 'caf-C3-A9', 'https', 'index',
    ]);
  });

  it('differ when two paths come to the same name, also on a disk that ignores case', () => {
    expect(foldersOf('a/b.html', 'a-b.html', 'A/B.html', 'a-b-2.html', 'a b.html')).toEqual(['a-b', 'a-b-2', 'A-B-3', 'a-b-2-2', 'a-b-4']);
  });

  it('keep the last 80 characters of a long path, and never start or end with a dot or a hyphen', () => {
    const long = `${'x'.repeat(200)}-${'y'.repeat(79)}`;
    expect(foldersOf(`${long}.html`, `${'z'.repeat(300)}.html`, '.../-./a.-.html', '..')).toEqual(['y'.repeat(79), 'z'.repeat(80), 'a', 'index']);
  });
});

describe('exit code 2, with one line on stderr and nothing to audit', () => {
  const cases = [
    ['an empty target', '', '25', 'target is empty'],
    ['a target of blank lines', ' \r\n\n', '25', 'target is empty'],
    ['a glob that finds nothing', 'dist/*.htmlx', '25', '"dist/*.htmlx"'],
    ['a glob that finds nothing in a list that has other pages', 'dist/a.html\nnowhere/**/*.html', '25', '"nowhere/**/*.html"'],
    ['more pages than max-targets', 'dist/*.html\nmore.html', '3', '4 pages'],
    ['a tab in a name', 'dist/a\tb.html', '25', '"dist/a\\tb.html"'],
    ...['0', '-1', '2.5', '1e3', 'ten', ''].map((max) => [`max-targets ${JSON.stringify(max)}`, 'dist/a.html', max, `max-targets must be a whole number from 1 up, not ${JSON.stringify(max)}`]),
  ];
  it.each(cases)('%s', (_, target, max, message) => {
    touch('dist/a.html', 'dist/b.html', 'dist/c.html');
    const r = run(target, max);
    expect(r.code).toBe(2);
    expect(r.pages).toEqual([]);
    expect(r.stderr).toMatch(/^atelier: [^\n]+\n$/);
    expect(r.stderr).toContain(message);
  });

  it('but not for as many pages as max-targets', () => {
    touch('dist/a.html', 'dist/b.html', 'dist/c.html');
    expect(pagesOf('dist/*.html', '3')).toHaveLength(3);
  });

  // Windows has no such file names.
  it.skipIf(process.platform === 'win32').each(['a\tb.html', 'a\n::error::b.html', 'a\rb.html'])('a glob that finds the name %j', (name) => {
    touch(`dist/${name}`, 'dist/c.html');
    const r = run('dist/*.html');
    expect(r.code).toBe(2);
    expect(r.pages).toEqual([]);
    expect(r.stderr).toMatch(/^atelier: [^\t\r\n]+\n$/);
    expect(r.stderr).toContain(JSON.stringify(`./dist/${name}`));
  });
});
