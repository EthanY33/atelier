/**
 * runtime-ux-audit with --baseline and --update-baseline: which findings a run
 * leaves out, reports and lists as fixed. tests/lib/baseline.test.mjs covers
 * the file itself.
 */
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RULES, UxAuditError, auditRuntimeUx, main } from '../../plugins/atelier/skills/runtime-ux-audit/index.mjs';
import { toFullRuleId, toShortRuleId } from '../../plugins/atelier/skills/runtime-ux-audit/lib/options.mjs';
import { FIXED_TS, FIXTURES_DIR, readFixtureJson, tempDir, writeFiles } from './helpers.mjs';

let dir;
let cleanup;
beforeEach(() => { ({ dir, cleanup } = tempDir('ux-baseline-')); });
afterEach(() => cleanup());

const BASELINE = 'audit-baseline.json';
const path = (rel) => join(dir, rel);
const copyE2e = () => cpSync(join(FIXTURES_DIR, 'e2e'), dir, { recursive: true });
const entries = () => JSON.parse(readFileSync(path(BASELINE), 'utf8')).ux;

/** Replace text in a file of the site, which must have it. */
function edit(rel, from, to) {
  const text = readFileSync(path(rel), 'utf8');
  expect(text).toContain(from);
  writeFileSync(path(rel), text.replace(from, to));
}

const audit = (options) => auditRuntimeUx({ url: 'index.html', cwd: dir, outDir: 'out', baseline: BASELINE, timestamp: FIXED_TS, ...options });
const record = (options) => audit({ updateBaseline: true, ...options });
const gate = (options) => audit({ write: false, ...options });
/** The violations of a run as { rule: [selectors] }. */
const found = (res) => Object.fromEntries(res.violations.all.map((v) => [toShortRuleId(v.ruleId), v.nodes.map((n) => n.selector)]));
const only = (...ids) => RULES.filter((r) => ids.includes(toShortRuleId(r.id)));
const page = (body, head = '') => `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Page</title>${head}</head><body>${body}</body></html>`;

/** Run the CLI in this process on <dir>/index.html. */
async function cli(...argv) {
  const io = { stdout: '', stderr: '' };
  const spies = Object.keys(io).map((name) => vi.spyOn(process[name], 'write').mockImplementation((s) => { io[name] += s; return true; }));
  try {
    const code = await main([path('index.html'), '--out', path('out'), '--no-brand', ...argv]);
    return { code, ...io };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}
const rawFile = () => JSON.parse(readFileSync(path('out/ux-raw.json'), 'utf8'));
const reportFile = () => readFileSync(path('out/ux-report.md'), 'utf8');

describe('the CLI on an existing site', () => {
  it('records what is there and exits 0, then fails only on what is new', async () => {
    copyE2e();
    const report = `Report written to: ${path('out/ux-report.md')}\n`;
    // The run that records shows everything, and what it shows would fail the gate.
    expect(await cli('--baseline', path(BASELINE), '--update-baseline')).toEqual({
      code: 0, stdout: `${report}Violations: critical 1, serious 3, moderate 3, minor 0\nBaseline written to: ${path(BASELINE)}\n`, stderr: '',
    });
    expect(rawFile().summary).toMatchObject({ pass: false, rules: { critical: 1, serious: 3 } });
    expect(rawFile().summary).not.toHaveProperty('baselined');
    expect(reportFile()).toContain('Pass: no (1 critical, 3 serious)');

    const clean = { code: 0, stdout: `${report}Violations: critical 0, serious 0, moderate 0, minor 0\nBaseline: 7 known findings left out, 0 fixed\n`, stderr: '' };
    expect(await cli('--baseline', path(BASELINE))).toEqual(clean);
    expect(rawFile()).toMatchObject({ summary: { pass: true, baselined: 7 }, violations: [] });
    expect(reportFile()).toContain('\nBaselined: 7 known findings left out (page index.html)\nPass: yes\n');
    expect(reportFile()).toContain('No new violations.');
    expect(reportFile()).not.toContain('Fixed since baseline');

    // More of the page above the findings moves their lines and positions, not what they are.
    edit('index.html', '<body>', '<body>\n\n\n<div class="promo">Free shipping</div>\n');
    edit('css/site.css', 'body {', '\n\n.promo { padding: 8px; }\n\nbody {');
    expect(await cli('--baseline', path(BASELINE))).toEqual(clean);

    edit('css/site.css', '.promo { padding: 8px; }', '.promo { padding: 8px; height: 100vh; }');
    expect(await cli('--baseline', path(BASELINE))).toEqual({
      code: 1, stdout: `${report}Violations: critical 0, serious 1, moderate 0, minor 0\nBaseline: 7 known findings left out, 0 fixed\n`, stderr: '',
    });
    const raw = rawFile();
    expect(raw.summary).toMatchObject({ pass: false, baselined: 7, instances: { serious: 1 } });
    expect(raw.violations.map((v) => [toShortRuleId(v.ruleId), v.nodes.map((n) => n.selector)])).toEqual([['uses-vh-without-dvh', ['.promo']]]);
    const status = (id) => raw.rules.find((r) => r.id === toFullRuleId(id));
    expect(status('uses-vh-without-dvh')).toMatchObject({ status: 'failed', baselined: 1 });
    expect(status('no-unload-handler')).toMatchObject({ status: 'passed', baselined: 1 });
    expect(status('viewport-meta-missing')).not.toHaveProperty('baselined');
  });

  it('exits 2 with a Fix line and writes nothing when the baseline cannot be used', async () => {
    copyE2e();
    for (const [content, message] of [
      [null, 'file not found'],
      ['{ "schemaVersion": "1", "ux": [', 'is not valid JSON'],
      ['{ "schemaVersion": "2", "a11y": [], "ux": [] }', 'schemaVersion "2"'],
    ]) {
      if (content) writeFileSync(path(BASELINE), content);
      const { code, stdout, stderr } = await cli('--baseline', path(BASELINE));
      expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
      expect(stderr).toMatch(/^atelier: [^\n]+\n {2}Fix: [^\n]+\n$/);
      expect(stderr).toContain(message);
      expect(existsSync(path('out'))).toBe(false);
    }
    const blank = await cli('--baseline', ' ');
    expect(blank.code).toBe(2);
    expect(blank.stderr).toMatch(/^atelier: baseline must be .*\n[^]*Usage: atelier ux/);
  });
});

describe('what counts as the same finding', () => {
  it('a script that the bundler renamed and minified again', async () => {
    writeFiles(dir, {
      'index.html': page('<main></main><script type="module" src="assets/index-BxK3f9aQ.js"></script>'),
      'assets/index-BxK3f9aQ.js': "// v1\nwindow.addEventListener('unload', function () { navigator.sendBeacon('/exit'); });\n",
    });
    expect(found(await record())).toEqual({ 'no-unload-handler': ['script[src="assets/index-BxK3f9aQ.js"]'] });
    rmSync(path('assets'), { recursive: true });
    writeFiles(dir, {
      'index.html': page('<main></main><script type="module" src="assets/index-DiwrgTda.js"></script>'),
      'assets/index-DiwrgTda.js': 'const a=1;window.addEventListener("unload",()=>{navigator.sendBeacon("/exit",a)});',
    });
    const res = await gate();
    expect(found(res)).toEqual({});
    expect(res).toMatchObject({ pass: true, summary: { baselined: 1 }, fixed: [] });
  });

  it('the interactions of two Chromium runs, whose times never agree', async () => {
    const run = (options, change) => audit({
      url: join(FIXTURES_DIR, 'inp', 'index.html'), areas: ['inp'], dynamic: true, ...options,
      dynamicImpl: async () => {
        const facts = readFixtureJson('inp/facts/slow.json');
        change?.(facts.interactions);
        return facts;
      },
    });
    const first = await run({ updateBaseline: true });
    expect(found(first)).toMatchObject({ 'inp-estimate-over-budget': [expect.any(String)], 'loaf-long-script': ['js/app.js', 'https://cdn.example.com/ads.js'] });
    const slower = (interactions) => {
      Object.assign(interactions.inp, { estimateMs: 640, p75InteractionMs: 640, maxMs: 640, worst: { ...interactions.inp.worst, target: 'body > button.buy', processingMs: 600 } });
      interactions.loaf.reverse();
      for (const script of interactions.loaf.flatMap((frame) => frame.scripts)) if (script.durationMs > 100) script.durationMs += 77;
    };
    const second = await run({}, slower);
    expect(found(second)).toEqual({});
    expect(second.summary.baselined).toBe(Object.values(first.summary.instances).reduce((a, b) => a + b));
    const third = await run({}, (interactions) => {
      slower(interactions);
      interactions.loaf[0].scripts.push({ ...interactions.loaf[0].scripts[0], sourceURL: 'js/new.js' });
    });
    expect(found(third)).toEqual({ 'loaf-long-script': ['js/new.js'] });
  });

  it('every finding of a rule, past the 50 that a report lists', async () => {
    const rules = [{
      id: toFullRuleId('each-i'), area: 'panels', severity: 'serious', confidence: 'high', methods: ['html'], phase: 'static',
      description: 'Finds every i element.', helpUrl: 'https://example.com/help',
      check: (ctx) => ctx.html.byTag('i').map((el) => ({ node: ctx.ref.html(el) })),
    }];
    writeFiles(dir, { 'index.html': page('<i></i>'.repeat(60)) });
    await record({ rules });
    expect(entries()).toEqual([{ page: 'index.html', rule: toFullRuleId('each-i'), selector: 'body > i', count: 60 }]);
    expect(await gate({ rules })).toMatchObject({ pass: true, summary: { baselined: 60 } });
    writeFiles(dir, { 'index.html': page('<i></i>'.repeat(61)) });
    const res = await gate({ rules });
    expect(found(res)).toEqual({ 'each-i': ['body > i:nth-of-type(61)'] });
    expect(res.violations.all[0]).not.toHaveProperty('nodesTruncated');
    expect(res.summary).toMatchObject({ pass: false, baselined: 60, instances: { serious: 1 } });
  });

  it('one that a rule returns twice, which is a single finding', async () => {
    const rules = [{
      id: toFullRuleId('each-i-twice'), area: 'panels', severity: 'serious', confidence: 'high', methods: ['html'], phase: 'static',
      description: 'Finds every i element, two times.', helpUrl: 'https://example.com/help',
      check: (ctx) => ctx.html.byTag('i').flatMap((el) => [{ node: ctx.ref.html(el) }, { node: ctx.ref.html(el) }]),
    }];
    writeFiles(dir, { 'index.html': page('<i></i>') });
    await record({ rules });
    expect(entries()).toMatchObject([{ selector: 'body > i', count: 1 }]);
    writeFiles(dir, { 'index.html': page('<i></i><i></i>') });
    expect(found(await gate({ rules }))).toEqual({ 'each-i-twice': ['body > i:nth-of-type(2)'] });
  });

  it('but never one that a comment suppressed, once the comment is gone', async () => {
    const unload = "window.addEventListener('unload', send);";
    writeFiles(dir, { 'index.html': page('<main></main><script src="app.js"></script>'), 'app.js': `${unload} // atelier-ignore no-unload-handler\n` });
    await record();
    expect(entries()).toEqual([]);
    writeFiles(dir, { 'app.js': `${unload}\n` });
    const res = await gate();
    expect(found(res)).toEqual({ 'no-unload-handler': ['script[src="app.js"]'] });
    expect(res.pass).toBe(false);
  });

  it('a new one in the spot of a fixed one: the count is equal, so it passes', async () => {
    const boxes = (first, second) => page(`<main><div class="box"${first}>One</div><div class="box"${second}>Two</div></main>`);
    const dialog = ' role="dialog" aria-modal="true" aria-label="Offer"';
    const failOn = 'moderate';
    writeFiles(dir, { 'index.html': boxes(dialog, '') });
    const first = await record({ failOn });
    expect(found(first)).toEqual({ 'div-role-dialog': ['body > main > div.box:nth-of-type(1)'] });
    expect(first.pass).toBe(false);
    writeFiles(dir, { 'index.html': boxes('', dialog) });
    expect(await gate({ failOn })).toMatchObject({ pass: true, summary: { baselined: 1 }, fixed: [] });
    writeFiles(dir, { 'index.html': boxes(dialog, dialog) });
    const both = await gate({ failOn });
    expect(found(both)).toEqual({ 'div-role-dialog': ['body > main > div.box:nth-of-type(2)'] });
    expect(both.pass).toBe(false);
  });

  it('but never one on another page', async () => {
    const html = page('<main></main><script src="app.js"></script>');
    writeFiles(dir, { 'index.html': html, 'about.html': html, 'app.js': "window.addEventListener('unload', send);\n" });
    await record();
    const about = await gate({ url: 'about.html' });
    expect(found(about)).toEqual({ 'no-unload-handler': ['script[src="app.js"]'] });
    expect(about).toMatchObject({ pass: false, summary: { baselined: 0 }, fixed: [] });
    await record({ url: 'about.html' });
    expect(entries().map((e) => e.page)).toEqual(['about.html', 'index.html']);
    for (const url of ['index.html', 'about.html']) expect(await gate({ url })).toMatchObject({ pass: true, summary: { baselined: 1 } });
  });
});

describe('fixed findings', () => {
  it('are listed in the report, and count again once an update has dropped them', async () => {
    copyE2e();
    await record();
    // One rule then finds nothing. The other has no role="dialog" left to look at.
    const unload = readFileSync(path('js/analytics.js'), 'utf8');
    writeFileSync(path('js/analytics.js'), '');
    edit('index.html', ' role="dialog"', '');
    const res = await gate();
    expect(res).toMatchObject({ pass: true, summary: { baselined: 5 } });
    expect(res.fixed).toEqual([
      { rule: toFullRuleId('div-role-dialog'), selector: '#menu-sheet', count: 1 },
      { rule: toFullRuleId('no-unload-handler'), selector: 'script[src="js/analytics.js"]', count: 1 },
    ]);
    expect(res.markdown.split('## Fixed since baseline\n')[1].split('\n## ')[0]).toContain([
      '- `atelier/runtime-ux/div-role-dialog`: `#menu-sheet`',
      '- `atelier/runtime-ux/no-unload-handler`: `script[src="js/analytics.js"]`',
      '',
    ].join('\n'));

    await record();
    expect(entries()).toHaveLength(5);
    writeFileSync(path('js/analytics.js'), unload);
    expect(found(await gate())).toEqual({ 'no-unload-handler': ['script[src="js/analytics.js"]'] });
  });

  it('do not include what a run did not check, and an update keeps those entries', async () => {
    copyE2e();
    await record();
    const all = entries();
    expect(all).toHaveLength(7);
    for (const [options, notChecked] of [[{ areas: ['mobile'] }, 5], [{ ignore: ['no-unload-handler', 'div-role-dialog'] }, 2]]) {
      expect(await gate(options)).toMatchObject({ fixed: [], notChecked, summary: { baselined: 7 - notChecked } });
      await record(options);
      expect(entries()).toEqual(all);
    }
    // Two findings are in a script that this run cannot read, so nobody knows whether they are gone.
    rmSync(path('js/app.js'));
    expect((await cli('--baseline', path(BASELINE))).stdout).toMatch(/\nBaseline: 5 known findings left out, 0 fixed, 2 not checked\n$/);
    expect(reportFile()).toContain('\nBaselined: 5 known findings left out, 2 not checked (page index.html)\n');
    expect(reportFile()).toContain('No new violations.');
    expect((await cli('--baseline', path(BASELINE), '--update-baseline')).stdout).toMatch(/\nBaseline written to: .+\nBaseline: 2 known findings kept, not checked\n$/);
    expect(reportFile()).toContain('\nBaselined: 2 known findings kept, not checked (page index.html)\n');
    expect(reportFile()).not.toContain('No new violations.');
    expect(entries()).toEqual(all);
  });

  it('include one whose script was read, also next to a script that never can be', async () => {
    const files = { 'app.js': "window.addEventListener('unload', send);\n", 'index.html': page('<main></main><script>onunload = send;</script><script src="app.js"></script><script src="/_vercel/insights/script.js"></script>') };
    writeFiles(dir, files);
    await record();
    expect(entries().map((e) => e.selector)).toEqual(['script:inline', 'script[src="app.js"]']);
    writeFiles(dir, { 'app.js': '', 'index.html': files['index.html'].replace('onunload = send;', '') });
    expect(await gate()).toMatchObject({ fixed: [{ selector: 'script:inline' }, { selector: 'script[src="app.js"]' }], notChecked: 0 });
    await record();
    expect(entries()).toEqual([]);
    writeFiles(dir, files);
    expect(await gate()).toMatchObject({ pass: false, summary: { baselined: 0, rules: { critical: 1 } } });
  });

  // widget.js is a module that only main.js imports.
  it.each([
    ['nothing', { 'app.js': '', 'main.js': '', 'site.css': '' }, []],
    ['a script that does not parse', { 'app.js': 'let = ;', 'widget.js': '', 'site.css': '' }, ['script[src="app.js"]']],
    ['a script nested too deep to be read to its end', { 'app.js': `x${' + x'.repeat(2500)};`, 'widget.js': '', 'site.css': '' }, ['script[src="app.js"]']],
    ['a module that may hang below a missing script', { 'main.js': null, 'app.js': '', 'site.css': '' }, ['import("widget.js")']],
    ['a stylesheet finding, which may be in another sheet than the missing one', { 'other.css': null, 'site.css': '', 'app.js': '', 'widget.js': '' }, ['.hero']],
  ])('are told apart from what could not be read: %s', async (name, change, notChecked) => {
    const unload = "window.addEventListener('unload', send);\n";
    writeFiles(dir, {
      'index.html': page('<main class="hero">Welcome</main><script src="app.js"></script><script type="module" src="main.js"></script>', '<link rel="stylesheet" href="site.css"><link rel="stylesheet" href="other.css">'),
      'site.css': '.hero { height: 100vh }\n', 'other.css': '', 'app.js': unload, 'main.js': "import './widget.js';\n", 'widget.js': unload,
    });
    await record();
    const all = entries().map((e) => e.selector);
    expect(all).toEqual(['import("widget.js")', 'script[src="app.js"]', '.hero']);
    for (const [rel, content] of Object.entries(change)) {
      if (content === null) rmSync(path(rel));
      else writeFiles(dir, { [rel]: content });
    }
    const res = await gate();
    expect(res.fixed.map((e) => e.selector)).toEqual(all.filter((s) => !notChecked.includes(s)));
    expect(res.notChecked).toBe(notChecked.length);
    await record();
    expect(entries().map((e) => e.selector)).toEqual(notChecked);
  });

  it('do not include one in a script of another origin that this run was not allowed to read', async () => {
    writeFiles(dir, { 'index.html': page('<main></main><script src="https://cdn.example.com/app.js"></script>') });
    const fetchImpl = async () => new Response("window.addEventListener('unload', send);\n");
    await record({ fetchImpl, allowOrigins: ['https://cdn.example.com'] });
    expect(entries()).toMatchObject([{ selector: 'script[src="https://cdn.example.com/app.js"]' }]);
    expect(await gate()).toMatchObject({ fixed: [], notChecked: 1 });
  });

  it.each([
    ['vta-root-transformed', '', 'document.startViewTransition?.(go);'],
    ['focus-trap-library-near-dialog', "import('focus-trap');", 'panel.showModal();'],
    ['custom-escape-on-dialog-popover', "addEventListener('keydown', (e) => { if (e.key === 'Escape') panel.close(); });", 'panel.showModal();'],
    ['missing-webvitals-oninp', "import('web-vitals');", 'webVitals.getLCP(send);'],
  ])('do not include %s while the script it also rests on cannot be read', async (id, a, b) => {
    const rules = only(id);
    writeFiles(dir, { 'index.html': page('<main></main><script src="a.js"></script><script src="b.js"></script>', '<style>html { filter: blur(1px) }</style>'), 'a.js': a, 'b.js': b });
    await record({ rules });
    const all = entries();
    expect(all).toHaveLength(1);
    rmSync(path('b.js'));
    expect(await gate({ rules })).toMatchObject({ fixed: [], notChecked: 1 });
    await record({ rules });
    expect(entries()).toEqual(all);
    writeFiles(dir, { 'b.js': '' });
    expect(await gate({ rules })).toMatchObject({ fixed: [{ count: 1 }], notChecked: 0 });
  });

  it('do not include what only --dynamic shows in a run without it', async () => {
    const rules = only('div-role-dialog', 'fixed-bottom-no-safe-area', 'vta-duplicate-names');
    const dialog = (name) => `<div role="dialog" aria-modal="true" aria-label="${name}"></div>`;
    const html = (viewport, ...dialogs) => `<!doctype html><html lang="en"><head>${viewport}<style>.bar { position: fixed; bottom: 0 }</style></head><body><main>${dialogs.join('')}</main><div class="bar"></div></body></html>`;
    /** A Chromium run of a page whose scripts add a viewport meta, a dialog and two boxes with one transition name. */
    const chromium = (rendered, sweep = { viewTransitionNames: [{ name: 'card', selectors: ['#a', '#b'] }] }) => ({
      rules, dynamic: true, dynamicImpl: async () => ({ errors: [], sweep, rendered: { html: rendered } }),
    });
    const viewport = '<meta name="viewport" content="width=device-width, viewport-fit=cover">';
    writeFiles(dir, { 'index.html': html('', dialog('One')) });
    await record(chromium(html(viewport, dialog('One'), dialog('Two'))));
    const [dialogs, bar, names] = entries();
    expect([dialogs, bar, names]).toMatchObject([
      { selector: 'body > main > div', count: 2, dynamic: 1 }, { selector: '.bar', count: 1, dynamic: 1 }, { selector: '#a', count: 1, dynamic: 1 },
    ]);

    expect(await gate({ rules })).toMatchObject({ pass: true, fixed: [], notChecked: 3, summary: { baselined: 1 } });
    // The dialog in the HTML goes. That much a run without --dynamic can tell.
    writeFiles(dir, { 'index.html': html('') });
    expect(await gate({ rules })).toMatchObject({ fixed: [{ rule: dialogs.rule, selector: dialogs.selector, count: 1 }], notChecked: 3 });
    await record({ rules });
    const left = [{ ...dialogs, count: 1 }, bar, names];
    expect(entries()).toEqual(left);
    expect(await gate(chromium(html(viewport, dialog('Two'))))).toMatchObject({ pass: true, fixed: [], notChecked: 0, summary: { baselined: 3 } });

    // Chromium ran, but its page is nested too deep to parse, or the sweep failed.
    for (const [run, notChecked] of [[chromium('<div>'.repeat(600)), 2], [chromium(html(''), null), 3]]) {
      expect(await gate(run)).toMatchObject({ fixed: [], notChecked });
      await record(run);
      expect(entries()).toEqual(left);
    }
    const none = chromium(html(''), { viewTransitionNames: [] });
    expect((await gate(none)).fixed).toHaveLength(3);
    await record(none);
    expect(entries()).toEqual([]);
  });

  it.each([
    ['motion', 'scrolling took longer than 5000 ms, so motion further down the page was not looked for', ['#footer']],
    ['motion', 'not every animation could be looked at: no box', ['#footer']],
    ['interactions', 'navigated-away: tapping #more left the page; tapping stopped', ['', 'app.js']],
    ['dialogs', 'the page navigated while the dialog probe ran', ['#open']],
  ])('keep unseen findings of a partial %s probe, but only of that probe (%s)', async (probe, message, unchecked) => {
    writeFiles(dir, { 'index.html': page('<main></main>') });
    const motion = 'motion-persists-under-reduced-motion';
    const rules = only(motion, 'inp-estimate-over-budget', 'loaf-long-script', 'focus-lost-after-close');
    const run = (first, errors = []) => ({
      rules, dynamic: true, dynamicImpl: async () => ({
        errors,
        motion: { animations: ['#hero', first ? '#footer' : '#new'].map((selector) => ({ selector, kind: 'animation', name: 'float', durationMs: 1500, infinite: true })) },
        interactions: {
          inp: { estimateMs: first ? 500 : 30 },
          loaf: first ? [{ scripts: [{ sourceURL: 'app.js', durationMs: 200 }] }] : [],
        },
        dialogs: [{ trigger: first ? '#open' : '#other', opened: true, closed: true, activeAfterClose: first ? 'body' : '#other' }],
      }),
    });
    await record(run(true));
    const missing = entries().filter((e) => e.selector !== '#hero');
    expect(missing).toHaveLength(4);
    const partial = run(false, [{ probe, message }]);
    const res = await gate(partial);
    expect(found(res)).toEqual({ [motion]: ['#new'] });
    expect(res.summary.baselined).toBe(1);
    expect(res.notChecked).toBe(unchecked.length);
    expect(res.fixed.map((e) => e.selector)).toEqual(missing.map((e) => e.selector).filter((s) => !unchecked.includes(s)));
    expect((await record(partial)).notChecked).toBe(unchecked.length);
    expect(entries().map((e) => e.selector).sort()).toEqual(['#hero', '#new', ...unchecked].sort());
    // A complete run can retire the remaining entries.
    expect((await gate(run(false))).fixed.map((e) => e.selector)).toEqual(unchecked);
    await record(run(false));
    expect(entries().map((e) => e.selector)).toEqual(['#hero', '#new']);
  });

  it('do not include a rule that failed to run, or one that needs data this run does not have', async () => {
    const base = { area: 'inp', severity: 'serious', confidence: 'high', methods: ['html'], phase: 'static', description: 'Test rule.', helpUrl: 'https://example.com/help' };
    const rule = (id, check, extra) => ({ ...base, id: toFullRuleId(id), check, ...extra });
    const finding = (ctx) => [{ node: ctx.ref.page('document', 'x') }];
    const none = () => ({ notApplicable: 'nothing to check' });
    const boom = () => { throw new Error('boom'); };
    const rules = (check, extra) => [
      rule('a-static', check),
      rule('b-brand', check, { brand: true }),
      rule('c-dynamic', check, { phase: 'dynamic' }),
      rule('d-rendered', check, { rendered: true }),
      ...(extra ?? []),
    ];
    writeFiles(dir, { 'index.html': page('') });
    const dynamic = { dynamic: true, dynamicImpl: async () => ({ errors: [], rendered: { html: page('') } }) };
    await record({ rules: rules(finding), ...dynamic });
    expect(entries()).toHaveLength(4);
    const fixed = async (options) => (await gate(options)).fixed.map((e) => toShortRuleId(e.rule));
    expect(await fixed({ rules: rules(() => []), ...dynamic })).toEqual(['a-static', 'b-brand', 'c-dynamic', 'd-rendered']);
    expect(await fixed({ rules: rules(none), ...dynamic })).toEqual(['a-static', 'd-rendered']);
    // Nobody knows about the other two, and the count says so.
    expect((await gate({ rules: rules(none), ...dynamic })).notChecked).toBe(2);
    expect(await fixed({ rules: rules(boom), ...dynamic })).toEqual([]);
    expect(await fixed({ rules: rules((ctx) => (ctx.html.source === 'rendered' ? boom() : [])), ...dynamic })).toEqual(['a-static', 'b-brand', 'c-dynamic']);
    // Without --dynamic the Chromium rule does not run.
    expect(await fixed({ rules: rules(() => []) })).toEqual(['a-static', 'b-brand', 'd-rendered']);
    // It is still there, but now it needs review.
    expect(await fixed({ rules: rules((ctx) => [{ ...finding(ctx)[0], incomplete: true }]), ...dynamic })).toEqual([]);
  });

  it('cannot add Markdown to the report', async () => {
    writeFiles(dir, {
      'index.html': page(''),
      [BASELINE]: JSON.stringify({ schemaVersion: '1', a11y: [], ux: [{ page: 'index.html', rule: toFullRuleId('no-unload-handler'), selector: 'a`\n\n# Owned\n<img src=x>', count: 1 }] }),
    });
    const { markdown } = await gate();
    expect(markdown).toContain('\n- `atelier/runtime-ux/no-unload-handler`: ``a` # Owned <img src=x>``\n');
    expect(markdown).not.toMatch(/^# Owned/m);
  });
});

describe('the options', () => {
  it('change nothing in the result or the file unless they are used', async () => {
    copyE2e();
    const plain = await gate({ baseline: undefined });
    expect(plain).not.toHaveProperty('fixed');
    expect(plain.raw.summary).not.toHaveProperty('baselined');
    const recorded = await record();
    expect(recorded.raw).toEqual(plain.raw);
    expect(recorded.markdown).toBe(plain.markdown);
    expect(recorded.pass).toBe(false);
    expect(Object.keys(recorded).sort()).toEqual([...Object.keys(plain), 'notChecked'].sort());
    const text = readFileSync(path(BASELINE), 'utf8');
    await record();
    expect(readFileSync(path(BASELINE), 'utf8')).toBe(text);
  });

  it('are checked before the page is read, and an audit that cannot run leaves the file alone', async () => {
    await expect(gate({ url: 'gone.html' })).rejects.toMatchObject({ name: 'UxAuditError', code: 'BASELINE_INVALID', hint: expect.stringContaining('--update-baseline') });
    for (const options of [{ baseline: '' }, { baseline: 5 }, { updateBaseline: true, write: false }]) {
      const err = await audit(options).catch((e) => e);
      expect(err, JSON.stringify(options)).toBeInstanceOf(UxAuditError);
      expect(err.code).toBe('USAGE');
    }
    await expect(record({ url: 'gone.html' })).rejects.toMatchObject({ code: 'INPUT_NOT_FOUND' });
    expect(existsSync(path(BASELINE))).toBe(false);
  });
});
