import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { baselineLine, baselinedText, fixedSection, openBaseline, pageName, stableSelector } from '../../plugins/atelier/lib/baseline.mjs';
import { PreflightError, formatError } from '../../plugins/atelier/lib/preflight.mjs';
import { makeTmp } from './helpers.mjs';

let tmp;
let cleanup;
let file;
beforeEach(() => {
  ({ dir: tmp, cleanup } = makeTmp('baseline'));
  file = join(tmp, '.atelier', 'audit-baseline.json');
});
afterEach(() => cleanup());

const entry = (page, rule, selector, count = 1) => ({ page, rule, selector, count });
const read = () => JSON.parse(readFileSync(file, 'utf8'));
/** Write the baseline file: these lists over an empty one, or any text as it is. */
function write(content) {
  mkdirSync(join(tmp, '.atelier'), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify({ schemaVersion: '1', a11y: [], ux: [], ...content }));
}
/** Open it as an audit of <tmp>/index.html does, whose name in the file is ../index.html. */
const open = (audit = 'ux', options = {}) => openBaseline(audit, { url: 'index.html', baseline: file, cwd: tmp, ...options });
/** What an update by `audit` finds: [rule, selector] pairs, from rules that all ran. */
function update(audit, findings, options = {}) {
  const baseline = open(audit, { updateBaseline: true, ...options });
  for (const [rule, selector] of findings) {
    baseline.ruleRan(rule);
    baseline.isKnown(rule, selector);
  }
  baseline.save();
}

describe('stableSelector', () => {
  it.each([
    ['main > div.card:nth-of-type(2)', 'main > div.card'],
    ['ul > li:nth-of-type(12) > *:nth-child(3)', 'ul > li > *:nth-child(40)'],
    ['script:inline(1)', 'script:inline(12)'],
    // Vite, whose hash can hold - and _, then webpack, esbuild, and Next.js on Vercel.
    ['script[src="assets/index-BxK3f9aQ.js"]', 'script[src="assets/index-DiwrgTda.js"]'],
    ['import("assets/index-Di-rgT_a.js")', 'import("assets/index-B_x-3f9a.js")'],
    ['js/main.3f2a1b9c4d5e6f7a8b9c.js', 'js/main.0a1b2c3d4e5f60718293.js'],
    ['chunk-ABCDEFGH.mjs', 'chunk-IJKLMNOP.mjs'],
    ['script[src="/_next/static/chunks/page-9f8e7d6c5b4a3210.js?dpl=dpl_1"]', 'script[src="/_next/static/chunks/page-0123456789abcdef.js?dpl=dpl_2"]'],
    ['js/main.8e6b1f0e.chunk.js', 'js/main.1c2d3e4f.chunk.js'],
    ['app.3f2a1b9c4d.min.js', 'app.0a1b2c3d4e.min.js'],
    ['vendor-BxK3f9aQ.bundle.js', 'vendor-DiwrgTda.bundle.js'],
    ['link[href="/assets/index-BxK3f9aQ.css"]', 'link[href="/assets/index-DiwrgTda.css"]'],
    ['link[href="/css/site.css?v=1/2"]', 'link[href="/css/site.css"]'],
    // The limit: 8 characters with a digit or an inner capital can be either.
    ['widget-mainMenu.js', 'widget-section2.js'],
  ])('is the same for %s and %s', (a, b) => {
    expect(stableSelector(a)).toBe(stableSelector(b));
  });

  it.each([
    // Words as long as a hash.
    ['web-settings.js', 'web-checkout.js'],
    ['Web-Settings.js', 'Web-Checkout.js'],
    ['web-components-BxK3f9aQ.js', 'web-animations-DiwrgTda.js'],
    ['assets/index-BxK3f9aQ.js', 'other/index-BxK3f9aQ.js'],
    ['js/app.js?v=1', 'js/cart.js?v=1'],
    // Not the length of a hash, and not hex.
    ['widget-chatSupport.js', 'widget-newsletterForm.js'],
    ['widget-addToCart.js', 'widget-checkout2024.js'],
    ['js/main.8e6b1f0e.chunk.js', 'js/main.8e6b1f0e.min.js'],
    // Without a name next to the hash there is nothing to know the script by.
    ['_nuxt/BxK3f9aQ.js', '_nuxt/DiwrgTda.js'],
    ['.row:nth-child(odd)', '.row:nth-child(even)'],
    ['main > div.card', 'main > div.card > p'],
  ])('tells %s from %s', (a, b) => {
    expect(stableSelector(a)).not.toBe(stableSelector(b));
  });

  it('leaves other text alone and takes a selector of any length', () => {
    for (const s of ['document', '', '.hero, .hero > a:hover', 'body > a[href="/index-BxK3f9aQ.html"]', '.no-js']) expect(stableSelector(s)).toBe(s);
    for (const long of ['-a'.repeat(200_000), `-${'0'.repeat(400_000)}`, '.min'.repeat(100_000)]) expect(stableSelector(`${long}~.js`)).toBe(`${long}~.js`);
  });
});

describe('pageName', () => {
  it('of a local page is its path from the folder of the baseline file, however the page is given', () => {
    const page = join(tmp, 'dist', 'en', 'index.html');
    const name = '../dist/en/index.html';
    for (const target of ['dist/en/index.html', './dist/en/index.html', page, pathToFileURL(page).href]) {
      expect(pageName(target, file, tmp), target).toBe(name);
    }
    expect(pageName('index.html', file, join(tmp, 'dist', 'en'))).toBe(name);
    expect(pageName(`${pathToFileURL(page).href}?menu=open#top`, file, tmp)).toBe(`${name}?menu=open#top`);
    expect(pageName('dist/index.html', file, tmp)).not.toBe(name);
  });

  it('of a served page is its address without the host and the login', () => {
    for (const host of ['http://localhost:4173', 'https://preview-1.example.com', 'https://user:secret@example.com']) {
      expect(pageName(`${host}/pricing?plan=pro#faq`, file)).toBe('/pricing?plan=pro#faq');
      expect(pageName(host, file)).toBe('/');
    }
  });

  it('of anything else is the target itself, so that the audit can refuse it in its own words', () => {
    for (const target of ['data:text/html,<p>hi', 'https://', 'file:///%', 'javascript:alert(1)']) expect(pageName(target, file)).toBe(target);
  });
});

describe('openBaseline', () => {
  it('is null when no option asks for one, and reads .atelier/audit-baseline.json for an update', () => {
    expect(openBaseline('ux', { url: 'index.html', cwd: tmp })).toBeNull();
    expect(openBaseline('ux', { url: 'index.html', cwd: tmp, updateBaseline: false })).toBeNull();
    update('ux', [['r', 'a']], { baseline: undefined });
    expect(read().ux).toEqual([entry('../index.html', 'r', 'a')]);
  });

  it('knows as many findings of a rule and selector as the file says, in the order they come', () => {
    write({ ux: [entry('../index.html', 'r', 'a', 2), entry('../index.html', 's', 'b')] });
    const baseline = open();
    expect(baseline.page).toBe('../index.html');
    expect([['r', 'a'], ['r', 'a'], ['r', 'a'], ['r', 'b'], ['s', 'a'], ['s', 'b']].map(([rule, selector]) => baseline.isKnown(rule, selector)))
      .toEqual([true, true, false, false, false, true]);
    expect(baseline.leftOut).toBe(3);
  });

  it('knows nothing of another page or of the other audit', () => {
    const others = [entry('../about.html', 'r', 'a'), entry('/index.html', 'r', 'a')];
    write({ ux: others, a11y: [entry('../index.html', 'r', 'a')] });
    const baseline = open();
    expect(baseline.isKnown('r', 'a')).toBe(false);
    baseline.ruleRan('r');
    expect(baseline.fixed()).toEqual([]);
    expect(open('ux', { url: 'about.html' }).isKnown('r', 'a')).toBe(true);
    expect(open('ux', { url: 'https://example.com/index.html' }).isKnown('r', 'a')).toBe(true);
    expect(open('a11y').isKnown('r', 'a')).toBe(true);
  });

  it('counts a finding as fixed when its rule ran and did not report it, not even for review', () => {
    write({ ux: ['gone', 'partly', 'found', 'review', 'notRun'].map((rule) => entry('../index.html', rule, 'a', 3)) });
    const baseline = open();
    for (const rule of ['gone', 'partly', 'found', 'review']) baseline.ruleRan(rule);
    baseline.isKnown('partly', 'a');
    for (let i = 0; i < 3; i++) baseline.isKnown('found', 'a');
    baseline.isKnown('review', 'a');
    for (let i = 0; i < 2; i++) baseline.needsReview('review', 'a');
    expect(baseline.fixed()).toEqual([{ rule: 'gone', selector: 'a', count: 3 }, { rule: 'partly', selector: 'a', count: 2 }]);
    expect(baseline.notChecked).toBe(3);
  });

  it('leaves alone what the rule could not see in this run', () => {
    const known = { read: entry('../index.html', 'r', 'read', 2), unread: entry('../index.html', 'r', 'unread', 3), mixed: { ...entry('../index.html', 'r', 'mixed', 3), dynamic: 1 } };
    write({ ux: Object.values(known) });
    const run = (options) => {
      const baseline = open('ux', options);
      baseline.ruleRan('r', (e) => (e.selector === 'unread' ? e.known : e.dynamic));
      baseline.isKnown('r', 'unread');
      return baseline;
    };
    const gate = run();
    expect(gate.fixed()).toEqual([{ rule: 'r', selector: 'read', count: 2 }, { rule: 'r', selector: 'mixed', count: 2 }]);
    expect(gate.notChecked).toBe(3);
    run({ updateBaseline: true }).save();
    expect(read().ux).toEqual([{ ...known.mixed, count: 1 }, known.unread]);
  });

  it.each([
    ['missing', null, 'file not found', '--update-baseline'],
    ['not JSON', '{ "schemaVersion": "1",', 'is not valid JSON', 'version control'],
    ['a list', [], 'schemaVersion undefined', 'version control'],
    ['newer', { schemaVersion: '2' }, 'schemaVersion "2"', 'Update atelier'],
    ['a number as version', { schemaVersion: 1 }, 'schemaVersion 1', 'Update atelier'],
    ['without a list', { a11y: undefined }, '"a11y" must be a list', 'version control'],
    ['an entry without a page', { ux: [entry('../index.html', 'r', 'a'), { rule: 'r', selector: 'b', count: 1 }] }, 'ux[1] must have', 'version control'],
    ['an entry that is null', { ux: [null] }, 'ux[0] must have', 'version control'],
    ['a count of 0', { a11y: [entry('p', 'r', 'a', 0)] }, 'a11y[0] must have', 'version control'],
    ['a count that is not whole', { ux: [entry('p', 'r', 'a', 1.5)] }, 'ux[0] must have', 'version control'],
    ['a dynamic count above the count', { ux: [{ ...entry('p', 'r', 'a'), dynamic: 2 }] }, 'ux[0] must have dynamic', 'version control'],
    ['a dynamic count of 0', { ux: [{ ...entry('p', 'r', 'a'), dynamic: 0 }] }, 'ux[0] must have dynamic', 'version control'],
    ['an entry twice, as a merge can leave it', { ux: [entry('p', 'r', 'a'), entry('p', 'r', 'a', 2)] }, 'ux[1] repeats', 'version control'],
  ])('refuses a file that is %s', (name, content, message, fix) => {
    if (content) write(Array.isArray(content) ? '[]' : content);
    const before = content && readFileSync(file, 'utf8');
    // An update may start a new file, but it never replaces one it cannot read.
    for (const options of content ? [{}, { updateBaseline: true }] : [{}]) {
      let error;
      try { open('ux', options); } catch (err) { error = err; }
      expect(error).toBeInstanceOf(PreflightError);
      expect(error.code).toBe('BASELINE_INVALID');
      expect(error.message).toContain(message);
      expect(error.message).toContain(file);
      expect(error.fix).toContain(fix);
      expect(formatError(error)).toMatch(/^atelier: [^\n]+\n {2}Fix: [^\n]+$/);
    }
    if (content) expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('reads a file saved by a Windows editor', () => {
    write(`\ufeff${JSON.stringify({ schemaVersion: '1', a11y: [], ux: [entry('../index.html', 'r', 'a')] }, null, 2).replace(/\n/g, '\r\n')}`);
    expect(open().isKnown('r', 'a')).toBe(true);
  });
});

describe('an update', () => {
  it('writes the entries in code-unit order, with nothing that changes from run to run', () => {
    const findings = [['b', 'x'], ['a', 'z'], ['a', 'Z'], ['a', 'z'], ['a', '\u00e9']];
    update('ux', findings);
    const first = readFileSync(file, 'utf8');
    const page = '../index.html';
    expect(first).toBe(`${JSON.stringify({
      schemaVersion: '1', a11y: [], ux: [entry(page, 'a', 'Z'), entry(page, 'a', 'z', 2), entry(page, 'a', '\u00e9'), entry(page, 'b', 'x')],
    }, null, 2)}\n`);
    update('ux', findings.toReversed());
    expect(readFileSync(file, 'utf8')).toBe(first);
  });

  it('leaves everything out of nothing: the audit reports all it finds', () => {
    write({ ux: [entry('../index.html', 'r', 'a', 5)] });
    const baseline = open('ux', { updateBaseline: true });
    expect(baseline.isKnown('r', 'a')).toBe(false);
    expect(baseline.leftOut).toBe(0);
  });

  it('keeps the other pages, the other audit and what a rule that did not run knew', () => {
    const kept = { a11y: [entry('../index.html', 'image-alt', 'img')], other: entry('../about.html', 'r', 'a', 2), notRun: entry('../index.html', 'notRun', 'a') };
    write({ a11y: kept.a11y, ux: [kept.other, kept.notRun, entry('../index.html', 'r', 'a', 3), entry('../index.html', 'r', 'gone')] });
    update('ux', [['r', 'a'], ['r', 'new']]);
    expect(read()).toEqual({
      schemaVersion: '1', a11y: kept.a11y, ux: [kept.other, kept.notRun, entry('../index.html', 'r', 'a'), entry('../index.html', 'r', 'new')],
    });
  });

  it('never adds a finding that needs review, and keeps a known one that now does', () => {
    write({ ux: [entry('../index.html', 'r', 'known', 3)] });
    const baseline = open('ux', { updateBaseline: true });
    baseline.ruleRan('r');
    baseline.isKnown('r', 'known');
    baseline.needsReview('r', 'known');
    baseline.needsReview('r', 'never seen');
    baseline.save();
    expect(read().ux).toEqual([entry('../index.html', 'r', 'known', 2)]);
  });

  it('says how many findings only --dynamic shows, until a run without it finds them', () => {
    const marked = { ...entry('../index.html', 'r', 'a', 2), dynamic: 1 };
    const baseline = open('ux', { updateBaseline: true });
    baseline.ruleRan('r');
    for (let i = 0; i < 2; i++) baseline.isKnown('r', 'a');
    baseline.onlyDynamic('r', 'a');
    baseline.save();
    expect(read().ux).toEqual([marked]);
    update('ux', [['r', 'a']], { url: 'about.html' });
    expect(read().ux).toEqual([entry('../about.html', 'r', 'a'), marked]);
    update('ux', [['r', 'a'], ['r', 'a']]);
    expect(read().ux[1]).toEqual(entry('../index.html', 'r', 'a', 2));
  });

  it('does not lose what the other audit saved in the meantime', () => {
    const ux = open('ux', { updateBaseline: true });
    update('a11y', [['image-alt', 'img']]);
    ux.isKnown('r', 'a');
    ux.save();
    expect(read()).toMatchObject({ a11y: [{ rule: 'image-alt' }], ux: [{ rule: 'r' }] });
  });

  it('writes nothing until it is told to save', () => {
    open('ux', { updateBaseline: true }).isKnown('r', 'a');
    expect(existsSync(file)).toBe(false);
  });
});

describe('what the audits print', () => {
  const code = (s) => `<${s}>`;

  it('lists 20 fixed entries and counts the rest', () => {
    const fixed = Array.from({ length: 23 }, (_, i) => ({ rule: `r${i}`, selector: i === 1 ? '' : 'a', count: i === 2 ? 4 : 1 }));
    const lines = fixedSection(fixed, code).split('\n');
    expect(lines[0]).toBe('## Fixed since baseline');
    const items = lines.filter((l) => l.startsWith('- '));
    expect(items.slice(0, 3)).toEqual(['- <r0>: <a>', '- <r1>', '- <r2>: <a> (4 findings)']);
    expect(items).toHaveLength(21);
    expect(items[19]).toBe('- <r19>: <a>');
    expect(items[20]).toBe('- ... and 3 more');
    expect(fixedSection(fixed.slice(0, 20), code)).not.toContain('more');
    expect(fixedSection([], code)).toBe('');
  });

  it('says what was not checked, and nothing after an update that checked it all', () => {
    expect(baselinedText({ leftOut: 1 })).toBe('1 known finding left out');
    expect(baselinedText({ leftOut: 0, notChecked: 1 })).toBe('0 known findings left out, 1 not checked');
    expect(baselinedText({ update: true, notChecked: 2 })).toBe('2 known findings kept, not checked');
    expect(baselinedText({ update: true })).toBe('');
    expect(baselineLine({ baseline: 'b.json' }, { baselined: 7, fixed: [{ count: 1 }], notChecked: 2 })).toBe('Baseline: 7 known findings left out, 1 fixed, 2 not checked\n');
    expect(baselineLine({ baseline: file, updateBaseline: true }, { notChecked: 1 })).toBe(`Baseline written to: ${file}\nBaseline: 1 known finding kept, not checked\n`);
  });

  it('is one line on stdout, and none without an option', () => {
    expect(baselineLine({}, {})).toBe('');
    expect(baselineLine({ baseline: 'b.json' }, { baselined: 7, fixed: [{ count: 1 }, { count: 2 }] })).toBe('Baseline: 7 known findings left out, 3 fixed\n');
    expect(baselineLine({ baseline: 'b.json' }, { baselined: 1, fixed: [] })).toBe('Baseline: 1 known finding left out, 0 fixed\n');
    const target = relative(process.cwd(), file);
    expect(baselineLine({ baseline: target, updateBaseline: true }, {})).toBe(`Baseline written to: ${file}\n`);
    expect(baselineLine({ updateBaseline: true }, {})).toBe(`Baseline written to: ${join(process.cwd(), '.atelier', 'audit-baseline.json')}\n`);
  });
});
