import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { checkWebpEncoder, findOnPath as legacyFindOnPath, recordHtml, runCli, videoCodecArgs } from '../plugins/atelier/skills/html-to-video/index.mjs';
import { localFileScope, localFileVerdict, restrictLocalFiles } from '../plugins/atelier/skills/html-to-video/local-files.mjs';
import { findOnPath, launchChromium, PreflightError } from '../plugins/atelier/lib/preflight.mjs';
import { sharp } from './helpers/plugin-deps.mjs';
import { isWin, touch } from './lib/helpers.mjs';

// ---------------------------------------------------------------------------
// Feature detection: resolve ffmpeg the same way recordHtml does, so the skip
// decision matches what the skill will actually be able to spawn.
// ---------------------------------------------------------------------------

const FFMPEG = findOnPath('ffmpeg');
const FFPROBE = findOnPath('ffprobe');
const hasFfmpeg = FFMPEG !== null;
const hasProbe = hasFfmpeg && FFPROBE !== null;
// Some builds have no WebP encoder, Homebrew's plain ffmpeg among them.
const hasWebp = hasFfmpeg && /\blibwebp_anim\b/.test(spawnSync(FFMPEG, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout);

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_DIR = join(REPO, 'plugins', 'atelier', 'skills', 'html-to-video');
const BIN = join(REPO, 'plugins', 'atelier', 'bin', 'atelier');
const TEMP_PREFIX = 'atelier-h2v-frames-';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmp;
let browser;

beforeAll(async () => {
  if (hasFfmpeg) browser = await launchChromium();
});

afterAll(async () => {
  if (browser) await browser.close();
});

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'h2v-test-'));
});

afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  tmp = null;
});

function writeHtml(name, content) {
  const p = join(tmp, name);
  writeFileSync(p, content, 'utf8');
  return p;
}

/** Point os.tmpdir() at a private dir for the duration of fn, then list what is left in it. */
async function withPrivateTemp(fn) {
  const dir = join(tmp, 'private-temp');
  mkdirSync(dir, { recursive: true });
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  process.env.TEMP = dir;
  process.env.TMP = dir;
  process.env.TMPDIR = dir;
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return readdirSync(dir).filter((n) => n.startsWith(TEMP_PREFIX));
}

/** Writes a 48kHz 16-bit PCM mono silence WAV of the given duration. */
function writeSilenceWav(outPath, seconds) {
  const sampleRate = 48000;
  const dataSize = Math.round(sampleRate * seconds) * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  writeFileSync(outPath, buf);
}

function probe(file) {
  const r = spawnSync(FFPROBE, [
    '-v', 'error',
    '-count_frames',
    '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate,nb_read_frames:format=format_name,duration',
    '-of', 'json',
    file,
  ], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  const json = JSON.parse(r.stdout);
  const video = json.streams.find((s) => s.codec_type === 'video');
  const audio = json.streams.find((s) => s.codec_type === 'audio');
  return { format: json.format, video, audio };
}

/** Decode every frame of a video to raw RGB and return a pixel reader. */
function decodeFrames(file, width, height) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 256 * 1024 * 1024 });
  expect(r.status, String(r.stderr)).toBe(0);
  const frameSize = width * height * 3;
  return {
    count: r.stdout.length / frameSize,
    px(frame, x, y) {
      const o = frame * frameSize + (y * width + x) * 3;
      return [r.stdout[o], r.stdout[o + 1], r.stdout[o + 2]];
    },
  };
}

/** Open an image from memory: sharp keeps a file it opened locked on Windows, so afterEach could not remove it. */
const readImage = (file, options) => sharp(readFileSync(file), options);

/** Read an animated GIF or WebP with sharp: many ffprobe builds cannot read an animated WebP. */
async function decodeAnimation(file) {
  const image = readImage(file, { animated: true });
  const { format, width, pageHeight: height, pages: count, loop, delay } = await image.metadata();
  const rgb = await image.removeAlpha().raw().toBuffer();
  return {
    format, width, height, count, loop, delay,
    px(frame, x, y) {
      const o = ((frame * height + y) * width + x) * 3;
      return [rgb[o], rgb[o + 1], rgb[o + 2]];
    },
  };
}

const isRed = ([r, g, b]) => r > 200 && g < 60 && b < 60;
const isBlue = ([r, g, b]) => b > 200 && r < 60 && g < 60;

/** Right edge (px) of a white bar on black in row y of frame f: 0 when the row is all black. */
function edgeX(frames, f, y, width) {
  for (let x = width - 1; x >= 0; x--) {
    const [r, g, b] = frames.px(f, x, y);
    if ((r + g + b) / 3 > 128) return x + 1;
  }
  return 0;
}

/** Start a loopback HTTP server; resolves with its base URL and a close function. */
async function serve(handler) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}

// Three white bars on black, each growing from scaleX(0) to scaleX(1).
const BAR_STYLE = `html, body { margin: 0; background: #000; }
.bar { position: absolute; left: 0; width: 100%; height: 20px; background: #fff; transform-origin: 0 0; transform: scaleX(0); }
#a { top: 0; } #b { top: 20px; } #c { top: 40px; }
@keyframes grow { from { transform: scaleX(0); } to { transform: scaleX(1); } }`;

// Bar a: CSS animation over 1 s. Bar b: requestAnimationFrame timestamp - t0
// over 1 s. Bar c: 1 px per requestAnimationFrame callback.
const RAF_HTML = `<!DOCTYPE html><html><head><style>${BAR_STYLE}
#a { animation: grow 1000ms linear forwards; }</style></head><body>
<div class="bar" id="a"></div><div class="bar" id="b"></div><div class="bar" id="c"></div>
<script>
const t0 = performance.now();
const b = document.getElementById('b');
const c = document.getElementById('c');
let calls = 0;
requestAnimationFrame(function loop(ts) {
  calls++;
  b.style.transform = 'scaleX(' + Math.min(1, (ts - t0) / 1000) + ')';
  c.style.transform = 'scaleX(' + Math.min(1, calls / innerWidth) + ')';
  requestAnimationFrame(loop);
});
</script></body></html>`;

// At page time 240 ms (between 10 fps frames) a timer starts a 1 s CSS
// animation (a), a Web Animation (b) and a CSS transition (c). Bar d starts
// the same CSS animation from the first requestAnimationFrame callback at or
// after 240 ms.
const LATE_START_HTML = `<!DOCTYPE html><html><head><style>${BAR_STYLE}
#d { top: 60px; }
.go { animation: grow 1000ms linear forwards; }</style></head><body>
<div class="bar" id="a"></div><div class="bar" id="b"></div><div class="bar" id="c"></div><div class="bar" id="d"></div>
<script>
const t0 = performance.now();
setTimeout(() => {
  document.getElementById('a').classList.add('go');
  document.getElementById('b').animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { duration: 1000, easing: 'linear', fill: 'forwards' });
  const c = document.getElementById('c');
  c.style.transition = 'transform 1000ms linear';
  c.style.transform = 'scaleX(1)';
}, 240);
requestAnimationFrame(function wait(ts) {
  if (ts - t0 >= 240) {
    document.getElementById('d').classList.add('go');
    document.getElementById('d').dataset.start = ts - t0;
  } else {
    requestAnimationFrame(wait);
  }
});
</script></body></html>`;

const SIMPLE_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Test Page</title>
<style>body { background: #110f1b; color: #f2cc8f; font-family: sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; } h1 { font-size: 3rem; }</style>
</head><body><h1>TideWane</h1></body></html>`;

// Red while it loads, blue once #ready is in the DOM. The script decides when to call ready().
const appHtml = (script) => `<!DOCTYPE html><html><head><style>
body { margin: 0; background: rgb(255,0,0); }
body:has(#ready) { background: rgb(0,0,255); }</style></head><body><script>
const ready = () => document.body.insertAdjacentHTML('beforeend', '<i id="ready"></i>');
${script}
</script></body></html>`;

// At 500 ms #ready appears, a bar that grows over 1 s (CSS), and bar b starts to do the same
// (requestAnimationFrame). Bar c has grown over 2 s since the page loaded.
const READY_BARS_HTML = `<!DOCTYPE html><html><head><style>${BAR_STYLE}
#ready { top: 0; animation: grow 1000ms linear forwards; }
#c { animation: grow 2000ms linear forwards; }</style></head><body><div class="bar" id="b"></div><div class="bar" id="c"></div><script>
setTimeout(() => {
  const t0 = performance.now();
  document.body.insertAdjacentHTML('beforeend', '<div class="bar" id="ready"></div>');
  requestAnimationFrame(function loop(ts) {
    document.getElementById('b').style.transform = 'scaleX(' + Math.min(1, (ts - t0) / 1000) + ')';
    requestAnimationFrame(loop);
  });
}, 500);
</script></body></html>`;

const RED_HTML = '<!DOCTYPE html><html><body style="margin:0;background:rgb(255,0,0)"></body></html>';
const BLUE_HTML = '<!DOCTYPE html><html><body style="margin:0;background:rgb(0,0,255)"></body></html>';

// Five 32px stripes that each switch from red to blue at t = 1s, driven by a
// different timing mechanism.
const TIMING_HTML = `<!DOCTYPE html><html><head><style>
html, body { margin: 0; height: 100%; }
.s { position: absolute; top: 0; width: 32px; height: 100%; background: rgb(255,0,0); }
#css { left: 0; animation: flip 1ms linear 1s forwards; }
#tmo { left: 32px; }
#raf { left: 64px; }
#trn { left: 96px; transition: background-color 500ms steps(1, end); }
#trn.on { background: rgb(0,0,255); }
#svg { left: 128px; }
@keyframes flip { from { background: rgb(255,0,0); } to { background: rgb(0,0,255); } }
</style></head><body>
<div class="s" id="css"></div><div class="s" id="tmo"></div><div class="s" id="raf"></div><div class="s" id="trn"></div>
<svg class="s" id="svg" viewBox="0 0 10 10" preserveAspectRatio="none"><rect width="10" height="10" fill="rgb(255,0,0)"><set attributeName="fill" to="rgb(0,0,255)" begin="1s" fill="freeze"/></rect></svg>
<script>
const start = performance.now();
setTimeout(() => { document.getElementById('tmo').style.background = 'rgb(0,0,255)'; }, 1000);
setTimeout(() => { document.getElementById('trn').classList.add('on'); }, 500);
(function loop() {
  document.getElementById('raf').style.background = performance.now() - start >= 1000 ? 'rgb(0,0,255)' : 'rgb(255,0,0)';
  requestAnimationFrame(loop);
})();
</script></body></html>`;

// ---------------------------------------------------------------------------
// Option validation: runs everywhere, needs neither ffmpeg nor a browser
// ---------------------------------------------------------------------------

describe('recordHtml option validation', () => {
  const bad = [
    [{ duration: 0 }, /duration must be a positive number/],
    [{ duration: -1 }, /duration must be a positive number/],
    [{ duration: Number.NaN }, /duration must be a positive number, got NaN/],
    [{ duration: '5' }, /duration must be a positive number/],
    [{ fps: 0 }, /fps must be a positive number/],
    [{ fps: Number.POSITIVE_INFINITY }, /fps must be a positive number/],
    [{ fps: 500 }, /fps must be at most 240/],
    [{ duration: 0.01, fps: 30 }, /at least one frame/],
    [{ width: 0 }, /width must be an integer/],
    [{ width: 1.5 }, /width must be an integer/],
    [{ height: -5 }, /height must be an integer/],
    [{ height: 100000 }, /height must be an integer/],
    [{ format: 'avi' }, /format must be "mp4", "webm", "gif" or "webp", got "avi"/],
    [{ format: 'gif' }, /format "gif" does not match the output extension "\.mp4"/],
    [{ format: 'webp', outPath: 'clip.webm' }, /does not match the output extension/],
    [{ format: 'webp', outPath: 'clip.gif' }, /does not match the output extension/],
    [{ format: 'gif', outPath: 'clip.WEBP' }, /does not match the output extension/],
    [{ fps: 51, outPath: 'clip.gif' }, /fps must be at most 50 for GIF, got 51/],
    [{ fps: 91, outPath: 'clip.webp' }, /fps must be at most 90 for WebP, got 91/],
    [{ audioSource: () => {}, outPath: 'clip.gif' }, /GIF and WebP have no sound/],
    [{ audioSource: () => {}, outPath: 'clip.webp' }, /GIF and WebP have no sound/],
    [{ outWidth: 80 }, /outWidth is for GIF and WebP/],
    [{ outWidth: 80, outPath: 'clip.gif', format: 'webm' }, /outWidth is for GIF and WebP/],
    [{ outWidth: 1281, outPath: 'clip.gif' }, /outWidth must be an integer from 1 to 1280, the captured width, got 1281/],
    [{ outWidth: 161, width: 160, outPath: 'clip.webp' }, /outWidth must be an integer from 1 to 160/],
    [{ outWidth: 0, outPath: 'clip.webp' }, /outWidth must be an integer/],
    [{ outWidth: '80', outPath: 'clip.gif' }, /outWidth must be an integer .*, got "80"/],
    [{ outWidth: 321, width: 160, scale: 2, outPath: 'clip.gif' }, /outWidth must be an integer from 1 to 320, the captured width/],
    [{ scale: 0.5 }, /scale must be a number from 1 to 4, got 0\.5/],
    [{ scale: 8 }, /scale must be a number from 1 to 4, got 8/],
    [{ scale: Number.NaN }, /scale must be a number from 1 to 4, got NaN/],
    [{ scale: '2' }, /scale must be a number from 1 to 4, got "2"/],
    [{ width: 161, scale: 1.5, outPath: 'clip.webm' }, /width 161 x scale 1\.5 is 241\.5 px, but it must be a whole number of at most 8192/],
    [{ height: 722, scale: 1.5 }, /height 722 x scale 1\.5 is 1083 px, but it must be a whole number of at most 8192, and even for MP4/],
    [{ width: 4097, scale: 2, outPath: 'clip.webm' }, /width 4097 x scale 2 is 8194 px/],
    [{ colorScheme: 'blue' }, /colorScheme must be "light" or "dark", got "blue"/],
    [{ crf: 52 }, /crf must be a whole number from 0 to 51 for MP4, got 52/],
    [{ crf: 64, outPath: 'clip.webm' }, /crf must be a whole number from 0 to 63 for WebM, got 64/],
    [{ crf: 20.5 }, /crf must be a whole number/],
    [{ crf: '20' }, /crf must be a whole number .*, got "20"/],
    [{ crf: 20, outPath: 'clip.gif' }, /crf is for MP4 and WebM only/],
    [{ crf: 20, outPath: 'clip.webp' }, /crf is for MP4 and WebM only/],
    [{ waitFor: ' ' }, /waitFor must be a CSS selector, got " "/],
    [{ waitFor: 5 }, /waitFor must be a CSS selector, got 5/],
    [{ format: 'mp4', outPath: 'clip.webm' }, /does not match the output extension/],
    [{ format: 'webm', outPath: 'clip.MP4' }, /does not match the output extension/],
    [{ audioSource: 'track.wav' }, /audioSource must be a function/],
    [{ signal: 'stop' }, /signal must be an AbortSignal/],
    [{ root: 5 }, /root must be a directory path, got 5/],
    [{ root: ' ' }, /root must be a directory path/],
    [{ onWarning: 'loud' }, /onWarning must be a function/],
    [{ outPath: '' }, /outPath is required/],
    [{ url: '' }, /url is required/],
    [{ url: 'localhost:5173/trailer.html' }, /has no scheme; did you mean http:\/\/localhost:5173/],
  ];

  it.each(bad)('rejects %o before doing any work', async (override, message) => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const outPath = join(tmp, 'out', override.outPath ?? 'clip.mp4');
    const opts = { url: page, outPath, ...override };
    if (override.outPath !== undefined) opts.outPath = override.outPath === '' ? '' : join(tmp, 'out', override.outPath);
    const err = await recordHtml(opts).catch((e) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toMatch(message);
    expect(existsSync(join(tmp, 'out'))).toBe(false);
  });

  it('rejects an outPath that is a directory', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    await expect(recordHtml({ url: page, outPath: tmp })).rejects.toThrow(/outPath must be a file path, not a directory/);
    await expect(recordHtml({ url: page, outPath: 'dist/' })).rejects.toThrow(/not a directory/);
  });

  it('rejects a missing option object', async () => {
    await expect(recordHtml()).rejects.toThrow(/outPath is required/);
  });

  it('names a missing local HTML file (path or file:// URL)', async () => {
    const missing = join(tmp, 'nope.html');
    await expect(recordHtml({ url: missing, outPath: join(tmp, 'o.mp4') })).rejects.toThrow(`HTML file not found: ${missing}`);
    await expect(recordHtml({ url: pathToFileURL(missing).href, outPath: join(tmp, 'o.mp4') })).rejects.toThrow('HTML file not found');
  });

  it('rejects a root that does not exist or does not hold the page', async () => {
    mkdirSync(join(tmp, 'site'));
    mkdirSync(join(tmp, 'elsewhere'));
    const page = join(tmp, 'site', 'page.html');
    writeFileSync(page, SIMPLE_HTML, 'utf8');
    const outPath = join(tmp, 'out', 'clip.mp4');
    await expect(recordHtml({ url: page, outPath, root: join(tmp, 'missing') })).rejects.toThrow(`root directory not found: ${join(tmp, 'missing')}`);
    await expect(recordHtml({ url: page, outPath, root: join(tmp, 'elsewhere') })).rejects.toThrow(/is outside the root directory .*; pass --root <dir>/);
    expect(existsSync(join(tmp, 'out'))).toBe(false);
  });

  it('checks for ffmpeg before launching a browser or creating anything', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const outPath = join(tmp, 'out', 'clip.mp4');
    let contexts = 0;
    const fakeBrowser = { newContext: async () => { contexts++; throw new Error('browser used'); } };
    const savedPath = process.env.PATH;
    let err;
    const leaked = await withPrivateTemp(async () => {
      process.env.PATH = '';
      try {
        err = await recordHtml({ url: page, outPath, browser: fakeBrowser }).catch((e) => e);
      } finally {
        process.env.PATH = savedPath;
      }
    });
    expect(err).toBeInstanceOf(PreflightError);
    expect(err.code).toBe('FFMPEG_MISSING');
    expect(err.fix).toBeTruthy();
    expect(contexts).toBe(0);
    expect(leaked).toEqual([]);
    expect(existsSync(join(tmp, 'out'))).toBe(false);
  });

  it('without crf the encoder arguments are the ones 1.1 used', () => {
    expect(videoCodecArgs('mp4')).toEqual(['-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p']);
    expect(videoCodecArgs('webm')).toEqual(['-c:v', 'libvpx-vp9', '-b:v', '2M', '-pix_fmt', 'yuv420p']);
    expect(videoCodecArgs('mp4', 0)).toEqual(['-c:v', 'libx264', '-preset', 'medium', '-crf', '0', '-pix_fmt', 'yuv420p']);
    expect(videoCodecArgs('webm', 40)).toEqual(['-c:v', 'libvpx-vp9', '-crf', '40', '-b:v', '0', '-pix_fmt', 'yuv420p']);
  });

  it('the encoder check rejects an ffmpeg that lists no libwebp_anim', () => {
    const list = (...rows) => ['Encoders:', ' V..... = Video', ' ------', ...rows, ''].join('\n');
    const gif = ' V....D gif                  GIF (Graphics Interchange Format)';
    const still = ' V....D libwebp              libwebp WebP image (codec webp)';
    const anim = ' V....D libwebp_anim         libwebp WebP image (codec webp)';
    expect(() => checkWebpEncoder(list(gif, anim, still))).not.toThrow();
    expect(() => checkWebpEncoder(list(gif, anim, still).replaceAll('\n', '\r\n'))).not.toThrow();
    for (const without of [list(gif, still), list(' V....D other                not libwebp_anim'), '']) {
      let err;
      try {
        checkWebpEncoder(without);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(PreflightError);
      expect(err.code).toBe('WEBP_ENCODER_MISSING');
      expect(err.message).toMatch(/libwebp_anim/);
      expect(err.fix).toMatch(/\.gif/);
    }
  });

  it('checks for the WebP encoder before launching a browser or creating anything', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    // An ffmpeg without libwebp_anim. Windows only starts real programs, so there it fails to run.
    const fake = touch(join(tmp, 'bin', isWin ? 'ffmpeg.exe' : 'ffmpeg'), '#!/bin/sh\necho " V....D libwebp              libwebp WebP image (codec webp)"\n');
    let contexts = 0;
    const fakeBrowser = { newContext: async () => { contexts++; throw new Error('browser used'); } };
    const savedPath = process.env.PATH;
    let err;
    const leaked = await withPrivateTemp(async () => {
      process.env.PATH = dirname(fake);
      try {
        err = await recordHtml({ url: page, outPath: join(tmp, 'out', 'clip.webp'), browser: fakeBrowser }).catch((e) => e);
      } finally {
        process.env.PATH = savedPath;
      }
    });
    expect(err).toBeInstanceOf(Error);
    if (!isWin) expect(err.code).toBe('WEBP_ENCODER_MISSING');
    expect(contexts).toBe(0);
    expect(leaked).toEqual([]);
    expect(existsSync(join(tmp, 'out'))).toBe(false);
  });

  it('an already aborted signal rejects before any work', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const reason = new Error('stop now');
    const err = await recordHtml({ url: page, outPath: join(tmp, 'out', 'clip.mp4'), signal: AbortSignal.abort(reason) }).catch((e) => e);
    expect(err).toBe(reason);
    expect(existsSync(join(tmp, 'out'))).toBe(false);
  });

  it('still exports findOnPath for older callers', () => {
    expect(legacyFindOnPath).toBe(findOnPath);
  });
});

// ---------------------------------------------------------------------------
// Local file gate (shared with accessibility-design-audit): no browser needed
// ---------------------------------------------------------------------------

describe('local file gate', () => {
  /** <tmp>/site/index.html plus the files the verdicts below ask for. */
  function makeTree() {
    const site = join(tmp, 'site');
    for (const dir of ['site/css', 'site/.well-known', 'site/.git', 'site/css/.cache', 'elsewhere']) mkdirSync(join(tmp, dir), { recursive: true });
    const files = ['site/index.html', 'site/inner.html', 'site/css/a.css', 'site/.env', 'site/.git/config', 'site/css/.cache/b.css', 'site/.well-known/security.txt', 'elsewhere/secret.html'];
    for (const file of files) writeFileSync(join(tmp, file), 'x', 'utf8');
    return { site, page: join(site, 'index.html'), url: (rel) => new URL(rel, pathToFileURL(join(site, 'index.html'))).href };
  }

  it('applies to file: pages only, and scopes one to its own folder or to root', () => {
    const { site, page } = makeTree();
    for (const url of ['https://example.com/', 'http://localhost:5173/x', 'data:text/html,<p>x</p>', 'about:blank']) {
      expect(localFileScope(url)).toBeNull();
    }
    const own = localFileScope(pathToFileURL(page).href);
    expect(own).toEqual({ root: realpathSync.native(site), lexicalRoot: site, doc: realpathSync.native(page) });
    const wide = localFileScope(pathToFileURL(page).href, tmp);
    expect(wide.root).toBe(realpathSync.native(tmp));

    const scopeError = (url, root) => {
      try {
        localFileScope(url, root);
      } catch (err) {
        return err;
      }
      return null;
    };
    expect(scopeError(pathToFileURL(page).href, join(tmp, 'elsewhere'))).toMatchObject({ code: 'OUTSIDE_ROOT' });
    expect(scopeError(pathToFileURL(page).href, join(tmp, 'missing'))).toMatchObject({ code: 'ROOT_NOT_FOUND' });
    expect(scopeError(pathToFileURL(page).href, page)).toMatchObject({ code: 'ROOT_NOT_FOUND' });
    expect(scopeError(pathToFileURL(join(site, 'nope.html')).href)).toMatchObject({ code: 'PAGE_NOT_FOUND' });
    expect(scopeError(`${pathToFileURL(site).href}/`)).toMatchObject({ code: 'PAGE_IS_DIRECTORY' });
    expect(scopeError('file:///has%2Fencoded%2Fslash.html')).toMatchObject({ code: 'PAGE_NOT_FOUND' });
  });

  it('allows regular files under the root and refuses everything else', () => {
    const { page, url } = makeTree();
    const scope = localFileScope(pathToFileURL(page).href);
    const verdicts = Object.fromEntries([
      'index.html', 'inner.html', 'inner.html?v=2#top', 'css/a.css', '.well-known/security.txt',
      'missing.png', '../elsewhere/missing.png', '../elsewhere/secret.html.',
      '../elsewhere/secret.html', '%2e%2e/elsewhere/secret.html', '.env', '.git/config', 'css/.cache/b.css', 'css/', './',
    ].map((rel) => [rel, localFileVerdict(scope, url(rel))]));
    expect(verdicts).toEqual({
      'index.html': 'allow',
      'inner.html': 'allow',
      'inner.html?v=2#top': 'allow',
      'css/a.css': 'allow',
      '.well-known/security.txt': 'allow',
      'missing.png': 'missing',
      '../elsewhere/missing.png': 'missing',
      // Windows would open this as secret.html; a path Node cannot resolve is never loaded.
      '../elsewhere/secret.html.': 'missing',
      '../elsewhere/secret.html': 'refuse',
      '%2e%2e/elsewhere/secret.html': 'refuse',
      '.env': 'refuse',
      '.git/config': 'refuse',
      'css/.cache/b.css': 'refuse',
      'css/': 'refuse',
      './': 'refuse',
    });
    expect(localFileVerdict(scope, 'file:///has%2Fencoded%2Fslash.html')).toBe('refuse');
    expect(localFileVerdict(scope, 'https://example.com/x.css')).toBe('refuse');
  });

  it('refuses a file: URL on another host without contacting it', () => {
    const { page } = makeTree();
    const scope = localFileScope(pathToFileURL(page).href);
    // 192.0.2.1 is TEST-NET-1: opening it over SMB would wait for a network timeout.
    const started = Date.now();
    expect(localFileVerdict(scope, 'file://192.0.2.1/share/secret.txt')).toBe('refuse');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('follows links: one that leads out of the root is refused like its destination', (ctx) => {
    const { site, page, url } = makeTree();
    try {
      symlinkSync(join(tmp, 'elsewhere'), join(site, 'shared'), process.platform === 'win32' ? 'junction' : 'dir');
      symlinkSync(join(site, '.git'), join(site, 'vcs'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      ctx.skip();
    }
    const scope = localFileScope(pathToFileURL(page).href);
    expect(localFileVerdict(scope, url('shared/secret.html'))).toBe('refuse');
    expect(localFileVerdict(scope, url('vcs/config'))).toBe('refuse');
    // The same folders are fine once the root holds them.
    expect(localFileVerdict(localFileScope(pathToFileURL(page).href, tmp), url('shared/secret.html'))).toBe('allow');
  });

  it('a page that is itself a link is judged by where it leads', (ctx) => {
    const { site, page, url } = makeTree();
    try {
      symlinkSync(join(tmp, 'elsewhere', 'secret.html'), join(site, 'out.html'), 'file');
      symlinkSync(join(site, '.env'), join(site, 'env.html'), 'file');
      symlinkSync(join(site, 'inner.html'), join(site, 'alias.html'), 'file');
    } catch {
      ctx.skip(); // file links need a privilege on Windows
    }
    const pageUrl = (name) => pathToFileURL(join(site, name)).href;
    expect(() => localFileScope(pageUrl('out.html'))).toThrow(/is outside the root directory/);
    expect(() => localFileScope(pageUrl('env.html'))).toThrow(/is a link to .*\.env, a dot-named file or folder/);
    expect(localFileScope(pageUrl('alias.html')).doc).toBe(realpathSync.native(join(site, 'inner.html')));
    // The same links, asked for by a page.
    const scope = localFileScope(pathToFileURL(page).href);
    expect(localFileVerdict(scope, url('out.html'))).toBe('refuse');
    expect(localFileVerdict(scope, url('env.html'))).toBe('refuse');
    expect(localFileVerdict(scope, url('alias.html'))).toBe('allow');
  });

  it('always allows the page itself, even in a dot-named folder under a wider root', () => {
    mkdirSync(join(tmp, '.preview'));
    const page = join(tmp, '.preview', 'index.html');
    writeFileSync(page, 'x', 'utf8');
    writeFileSync(join(tmp, '.preview', 'other.html'), 'x', 'utf8');
    const scope = localFileScope(pathToFileURL(page).href, tmp);
    expect(localFileVerdict(scope, pathToFileURL(page).href)).toBe('allow');
    expect(localFileVerdict(scope, pathToFileURL(join(tmp, '.preview', 'other.html')).href)).toBe('refuse');
    // With the default root (the page's own folder) the neighbour loads.
    expect(localFileVerdict(localFileScope(pathToFileURL(page).href), pathToFileURL(join(tmp, '.preview', 'other.html')).href)).toBe('allow');
  });

  it('reports each blocked file once, stops after five, and survives a throwing warning sink', async () => {
    const { page, url } = makeTree();
    const scope = localFileScope(pathToFileURL(page).href);
    // A context stand-in: route() hands back the handler so requests can be replayed.
    const routed = async (warn) => {
      let handler;
      await restrictLocalFiles({ route: async (pattern, fn) => { handler = fn; expect(pattern.test('file:///x')).toBe(true); expect(pattern.test('https://x/')).toBe(false); } }, scope, warn);
      return async (requestUrl) => {
        let outcome;
        await handler({
          request: () => ({ url: () => requestUrl }),
          continue: async () => { outcome = 'continue'; },
          abort: async (reason) => { outcome = `abort:${reason}`; },
        });
        return outcome;
      };
    };

    const warnings = [];
    const request = await routed((m) => warnings.push(m));
    expect(await request(url('inner.html'))).toBe('continue');
    expect(await request(url('missing.png'))).toBe('abort:blockedbyclient');
    expect(warnings).toEqual([]);
    expect(await request(url('.env?a=1'))).toBe('abort:blockedbyclient');
    expect(await request(url('.env?a=2#frag'))).toBe('abort:blockedbyclient');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBe(`blocked local file ${url('.env')}: a local page only loads files under ${scope.root}, dot-named ones excluded (pass --root <dir>, or the root option, to allow another folder)`);
    expect(await request(url('../elsewhere/secret.html'))).toBe('abort:blockedbyclient');
    expect(warnings).toHaveLength(2);
    for (let i = 0; i < 8; i++) {
      writeFileSync(join(tmp, 'elsewhere', `f${i}.txt`), 'x', 'utf8');
      await request(url(`../elsewhere/f${i}.txt`));
    }
    expect(warnings).toHaveLength(6);
    expect(warnings[5]).toBe('more local files were blocked; they are not listed');

    // The page chooses the URL, so a very long one is cut in the message.
    const long = [];
    const longRequest = await routed((m) => long.push(m));
    expect(await longRequest(`file://192.0.2.1/share/${'a'.repeat(2000)}`)).toBe('abort:blockedbyclient');
    expect(long).toHaveLength(1);
    expect(long[0]).toContain('aaa...: a local page only loads files under');
    expect(long[0].length).toBeLessThan(400 + scope.root.length + 200);

    const quiet = await routed(() => { throw new Error('sink failed'); });
    expect(await quiet(url('.env'))).toBe('abort:blockedbyclient');
  });
});

// ---------------------------------------------------------------------------
// Recording (needs ffmpeg + Chromium)
// ---------------------------------------------------------------------------

describe.skipIf(!hasFfmpeg)('recordHtml', () => {
  it.skipIf(!hasProbe)('writes an H.264 MP4 with exactly duration x fps frames and leaves no temp files', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const outPath = join(tmp, 'output.mp4');
    let result;
    // No `browser` option: exercises the launch-and-close path.
    const leaked = await withPrivateTemp(async () => {
      result = await recordHtml({ url: pathToFileURL(page).href, duration: 1, width: 320, height: 180, fps: 10, outPath });
    });
    expect(result).toBe(outPath);
    expect(leaked).toEqual([]);
    const { format, video, audio } = probe(outPath);
    expect(format.format_name).toMatch(/mp4/);
    expect(video.codec_name).toBe('h264');
    expect([video.width, video.height]).toEqual([320, 180]);
    expect(video.r_frame_rate).toBe('10/1');
    expect(Number(video.nb_read_frames)).toBe(10);
    expect(Number(format.duration)).toBeCloseTo(1, 1);
    expect(audio).toBeUndefined();
  });

  it('leaves the old video as it was when ffmpeg fails', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const outPath = join(tmp, 'clip.mp4');
    writeFileSync(outPath, 'old video');
    // Windows only starts real programs, so there it fails to run.
    const fake = touch(join(tmp, 'bin', isWin ? 'ffmpeg.exe' : 'ffmpeg'), '#!/bin/sh\nexit 1\n');
    const savedPath = process.env.PATH;
    let err;
    const leaked = await withPrivateTemp(async () => {
      process.env.PATH = dirname(fake);
      try {
        err = await recordHtml({ url: page, duration: 0.2, width: 64, height: 64, fps: 10, outPath, browser }).catch((e) => e);
      } finally {
        process.env.PATH = savedPath;
      }
    });
    expect(err).toBeInstanceOf(Error);
    expect(leaked).toEqual([]);
    expect(readFileSync(outPath, 'utf8')).toBe('old video');
    expect(readdirSync(tmp).sort()).toEqual(['bin', 'clip.mp4', 'page.html', 'private-temp']);
  });

  it('frame N shows the page at N / fps seconds (CSS, timers, rAF, transitions, SMIL)', async () => {
    const page = writeHtml('timing.html', TIMING_HTML);
    const outPath = join(tmp, 'timing.mp4');
    await recordHtml({ url: page, duration: 2, width: 160, height: 90, fps: 10, outPath, browser });
    const frames = decodeFrames(outPath, 160, 90);
    expect(frames.count).toBe(20);
    const stripes = { css: 16, timeout: 48, raf: 80, transition: 112, smil: 144 };
    for (const [name, x] of Object.entries(stripes)) {
      for (const f of [0, 5, 9]) expect(isRed(frames.px(f, x, 45)), `${name} at ${f / 10}s should be red: ${frames.px(f, x, 45)}`).toBe(true);
      for (const f of [11, 15, 19]) expect(isBlue(frames.px(f, x, 45)), `${name} at ${f / 10}s should be blue: ${frames.px(f, x, 45)}`).toBe(true);
    }
  });

  it('requestAnimationFrame gets the exact frame time and still runs at 60 Hz or more', async () => {
    const width = 320;
    const outPath = join(tmp, 'raf.mp4');
    await recordHtml({ url: writeHtml('raf.html', RAF_HTML), duration: 1, width, height: 60, fps: 30, outPath, browser });
    const frames = decodeFrames(outPath, width, 60);
    expect(frames.count).toBe(30);
    for (let f = 0; f < 30; f++) {
      const t = Math.round((f * 1000) / 30);
      const css = edgeX(frames, f, 10, width);
      const raf = edgeX(frames, f, 30, width);
      // Playwright's own rAF runs on a 16 ms grid: up to 5 px behind here.
      expect(Math.abs(raf - css), `frame ${f}: rAF edge ${raf}, CSS edge ${css}`).toBeLessThanOrEqual(1);
      expect(Math.abs(raf - (width * t) / 1000), `frame ${f}: rAF edge ${raf} at ${t} ms`).toBeLessThanOrEqual(2);
      // One callback per captured frame would give 30 Hz; pages that step a
      // fixed amount per callback need about 60 Hz.
      const calls = edgeX(frames, f, 50, width);
      expect(calls, `frame ${f}: ${calls} rAF callbacks by ${t} ms`).toBeGreaterThanOrEqual(Math.floor((60 * t) / 1000));
      expect(calls, `frame ${f}: ${calls} rAF callbacks by ${t} ms`).toBeLessThanOrEqual(Math.ceil((120 * t) / 1000) + 2);
    }
  });

  it('an animation started between frames begins within 1/60 s, not at the next frame', async () => {
    const width = 600;
    const outPath = join(tmp, 'late.mp4');
    await recordHtml({ url: writeHtml('late.html', LATE_START_HTML), duration: 1.4, width, height: 80, fps: 10, outPath, browser });
    const frames = decodeFrames(outPath, width, 80);
    expect(frames.count).toBe(14);
    const slack = (width * 17) / 1000 + 2;
    const progress = (t, start) => width * Math.min(1, Math.max(0, (t - start) / 1000));
    for (let f = 0; f < 14; f++) {
      const expected = progress(f * 100, 240);
      for (const [name, y] of [['css', 10], ['waapi', 30], ['transition', 50]]) {
        const edge = edgeX(frames, f, y, width);
        // Starting at the next captured frame (300 ms) puts every bar 36 px behind.
        expect(expected - edge, `${name} at ${f * 100} ms: edge ${edge}, expected ${expected}`).toBeLessThanOrEqual(slack);
        expect(edge - expected, `${name} at ${f * 100} ms: edge ${edge}, expected ${expected}`).toBeLessThanOrEqual(2);
      }
      // At 10 fps the sub-steps are 100/6 ms apart (..., 233, 250 ms), so the
      // first rAF at or after 240 ms runs at 250 ms and bar d starts exactly there.
      const d = edgeX(frames, f, 70, width);
      expect(Math.abs(d - progress(f * 100, 250)), `rAF-started at ${f * 100} ms: edge ${d}`).toBeLessThanOrEqual(2);
    }
  });

  /** The color in the middle of the first frame of a 64x48 clip, and nothing left behind. */
  async function firstColor(url, options = {}) {
    const outPath = join(tmp, 'first.mp4');
    const leaked = await withPrivateTemp(async () => {
      await recordHtml({ url, duration: 0.1, width: 64, height: 48, fps: 10, outPath, browser, ...options });
    });
    expect(leaked).toEqual([]);
    return decodeFrames(outPath, 64, 48).px(0, 32, 24);
  }

  it.skipIf(!hasProbe)('scale records more pixels and leaves the page layout alone', async () => {
    // Blue only when the page is 160 px wide on a screen with more pixels.
    const page = writeHtml('scale.html', '<!DOCTYPE html><html><head><style>body { margin: 0; background: rgb(255,0,0); } @media (width: 160px) and (min-resolution: 1.05dppx) { body { background: rgb(0,0,255); } }</style></head><body></body></html>');
    // 85 x 2.8 is 237.99999999999997 in floating point, and still a whole number. The page stays
    // 85 px high, because MP4 only needs the frame to be even.
    for (const [height, scale, size] of [[90, 2, [320, 180]], [120, 1.5, [240, 180]], [85, 2.8, [448, 238]]]) {
      const outPath = join(tmp, `scale-${scale}.mp4`);
      await recordHtml({ url: page, duration: 0.1, width: 160, height, fps: 10, scale, outPath, browser });
      const { video } = probe(outPath);
      expect([video.width, video.height]).toEqual(size);
      const [w, h] = size;
      const corner = decodeFrames(outPath, w, h).px(0, w - 1, h - 1);
      expect(isBlue(corner), `last pixel at scale ${scale}: ${corner}`).toBe(true);
    }
    // A GIF is as wide as the captured frame, or as outWidth says, up to that.
    for (const [outWidth, size] of [[undefined, { width: 320, height: 180 }], [240, { width: 240, height: 135 }]]) {
      const gif = join(tmp, 'scale.gif');
      await recordHtml({ url: page, duration: 0.1, width: 160, height: 90, scale: 2, outWidth, outPath: gif, browser });
      expect(await readImage(gif).metadata()).toMatchObject(size);
    }
  });

  it('colorScheme sets what prefers-color-scheme matches, light without it', async () => {
    const page = writeHtml('scheme.html', '<!DOCTYPE html><html><head><style>body { margin: 0; background: rgb(255,0,0); } @media (prefers-color-scheme: dark) { body { background: rgb(0,0,255); } }</style></head><body></body></html>');
    expect(isBlue(await firstColor(page, { colorScheme: 'dark' }))).toBe(true);
    expect(isRed(await firstColor(page, { colorScheme: 'light' }))).toBe(true);
    expect(isRed(await firstColor(page))).toBe(true);
  });

  it('a higher crf gives a smaller MP4 and WebM', async () => {
    // Noise in every frame, the same in every recording.
    const page = writeHtml('noise.html', `<!DOCTYPE html><html><body style="margin:0"><canvas id="c" width="160" height="90"></canvas><script>
      const g = document.getElementById('c').getContext('2d');
      let seed = 1;
      requestAnimationFrame(function loop() {
        const image = g.createImageData(160, 90);
        for (let i = 0; i < image.data.length; i++) image.data[i] = i % 4 === 3 ? 255 : (seed = (seed * 48271) % 2147483647) & 255;
        g.putImageData(image, 0, 0);
        requestAnimationFrame(loop);
      });
    </script></body></html>`);
    for (const ext of ['mp4', 'webm']) {
      const bytes = [];
      for (const crf of [10, 40]) {
        const outPath = join(tmp, `crf-${crf}.${ext}`);
        await recordHtml({ url: page, duration: 0.5, width: 160, height: 90, fps: 10, crf, outPath, browser });
        bytes.push(statSync(outPath).size);
      }
      expect(bytes[1], `.${ext} at crf 10 and 40: ${bytes}`).toBeLessThan(bytes[0]);
    }
  });

  it('waitFor takes the first frame once the selector is in the DOM', async () => {
    expect(isRed(await firstColor(writeHtml('app.html', appHtml('setTimeout(ready, 500);'))))).toBe(true);
    const scripts = {
      'a timer': 'setTimeout(ready, 500);',
      // Turns red again if two callbacks ever get the same time.
      requestAnimationFrame: `let n = 0, last = -1;
        requestAnimationFrame(function loop(ts) {
          if (++n === 30) ready();
          if (ts <= last) document.getElementById('ready')?.remove();
          last = ts;
          requestAnimationFrame(loop);
        });`,
      'the page as it loads': 'ready();',
      'a timer, after an error in another one': "setTimeout(() => { throw new Error('page bug'); }, 50); setTimeout(ready, 100);",
    };
    for (const [by, script] of Object.entries(scripts)) {
      const color = await firstColor(writeHtml('app.html', appHtml(script)), { waitFor: '#ready' });
      expect(isBlue(color), `#ready added by ${by}: ${color}`).toBe(true);
    }
  });

  it('waitFor waits for a slow request and follows a navigation', async () => {
    const pages = {
      // Page time that ran faster than real time would reach the 1.5 s limit before the answer arrives.
      '/': appHtml("const limit = new AbortController(); setTimeout(() => limit.abort(), 1500); fetch('/data', { signal: limit.signal }).then((r) => r.text()).then(ready);"),
      '/moves': appHtml("setTimeout(() => { location.href = '/app'; }, 100);"),
      '/app': appHtml('setTimeout(ready, 100);'),
    };
    const server = await serve((req, res) => {
      res.setHeader('content-type', 'text/html');
      setTimeout(() => res.end(pages[req.url] ?? 'data'), req.url === '/data' ? 700 : 0);
    });
    try {
      for (const path of ['/', '/moves']) {
        const color = await firstColor(server.base + path, { waitFor: '#ready' });
        expect(isBlue(color), `${path}: ${color}`).toBe(true);
      }
    } finally {
      await server.close();
    }
  });

  it('after waitFor, frame N still shows the page N / fps seconds after the first frame', async () => {
    const width = 320;
    const outPath = join(tmp, 'ready.mp4');
    await recordHtml({ url: writeHtml('ready.html', READY_BARS_HTML), duration: 1, width, height: 60, fps: 10, outPath, waitFor: '#ready', browser });
    const frames = decodeFrames(outPath, width, 60);
    expect(frames.count).toBe(10);
    // Page time runs in steps of 16 ms, so #ready (500 ms) is found at 512 ms.
    const bars = [
      ['#ready (CSS), first drawn in frame 0', 10, (ms) => ms / 1000],
      ['b (requestAnimationFrame), started at 500 ms', 30, (ms) => (ms + 12) / 1000],
      ['c (CSS), started at 0 ms', 50, (ms) => (ms + 512) / 2000],
    ];
    for (const [name, y, grown] of bars) {
      for (let f = 0; f < 10; f++) {
        const edge = edgeX(frames, f, y, width);
        const expected = width * grown(f * 100);
        expect(Math.abs(edge - expected), `bar ${name}, frame ${f}: edge ${edge}, expected ${expected}`).toBeLessThanOrEqual(2);
      }
    }
  });

  it('waitFor gives up after timeoutMs, names a bad selector, and stops when aborted', async () => {
    const page = writeHtml('page.html', RED_HTML);
    // The only file with #never is outside the folder of this page, so it cannot get there.
    mkdirSync(join(tmp, 'site'));
    mkdirSync(join(tmp, 'elsewhere'));
    writeFileSync(join(tmp, 'elsewhere', 'secret.html'), '<i id="never"></i>', 'utf8');
    const leaves = join(tmp, 'site', 'index.html');
    writeFileSync(leaves, appHtml("setTimeout(() => { location.href = '../elsewhere/secret.html'; }, 100);"), 'utf8');
    const outPath = join(tmp, 'never.mp4');
    const small = { url: page, duration: 0.1, width: 64, height: 48, fps: 10, outPath, browser };
    const warnings = [];
    const controller = new AbortController();
    const reason = new Error('Recording cancelled');
    const errors = [];
    const leaked = await withPrivateTemp(async () => {
      errors.push(await recordHtml({ ...small, url: leaves, waitFor: '#never', timeoutMs: 3000, onWarning: (m) => warnings.push(m) }).catch((e) => e));
      errors.push(await recordHtml({ ...small, waitFor: 'main[[[' }).catch((e) => e));
      const timer = setTimeout(() => controller.abort(reason), 400);
      errors.push(await recordHtml({ ...small, waitFor: '#never', signal: controller.signal }).catch((e) => e));
      clearTimeout(timer);
    });
    expect(errors[0].message).toBe('wait-for selector "#never" did not appear within 3000 ms (raise --timeout or timeoutMs for slow pages)');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^blocked local file .*secret\.html/);
    expect(errors[1].message).toMatch(/^wait-for selector "main\[\[\[" failed: .*main\[\[\[/);
    expect(errors[1].message).not.toMatch(/[\n\x1b]/);
    expect(errors[2]).toBe(reason);
    expect(leaked).toEqual([]);
    expect(existsSync(outPath)).toBe(false);
  });

  it('refuses a page that answers HTTP 4xx or 5xx unless allowHttpError is set', async () => {
    const server = await serve((req, res) => {
      res.statusCode = req.url === '/500' ? 500 : 404;
      res.setHeader('content-type', 'text/html');
      res.end('<title>Not found</title><body style="margin:0;background:rgb(255,0,0)"></body>');
    });
    try {
      const outPath = join(tmp, 'err.mp4');
      const errors = [];
      const leaked = await withPrivateTemp(async () => {
        for (const path of ['/trailer.html', '/500']) {
          errors.push(await recordHtml({ url: server.base + path, outPath, duration: 0.1, width: 64, height: 48, fps: 10, poster: true, browser }).catch((e) => e));
        }
      });
      expect(errors[0].message).toBe(`${server.base}/trailer.html answered HTTP 404 Not Found; refusing to record an error page (use --allow-http-error to record it anyway)`);
      expect(errors[1].message).toMatch(/answered HTTP 500 Internal Server Error; refusing to record/);
      expect(leaked).toEqual([]);
      expect(existsSync(outPath)).toBe(false);
      expect(existsSync(join(tmp, 'err-poster.jpg'))).toBe(false);

      await recordHtml({ url: `${server.base}/x`, outPath, duration: 0.1, width: 64, height: 48, fps: 10, allowHttpError: true, browser });
      expect(isRed(decodeFrames(outPath, 64, 48).px(0, 32, 24))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('a page that cannot be opened fails with one clean line; the load wait honors timeoutMs', async () => {
    const outPath = join(tmp, 'nav.mp4');
    const unsafe = await recordHtml({ url: 'http://127.0.0.1:1/x', outPath, duration: 0.1, width: 64, height: 48, fps: 10, browser }).catch((e) => e);
    expect(unsafe.message).toMatch(/^could not open http:\/\/127\.0\.0\.1:1\/x: page\.goto: net::ERR_UNSAFE_PORT/);
    expect(unsafe.message).not.toMatch(/[\n\x1b]/);
    expect(unsafe.cause).toBeInstanceOf(Error);

    // The image response never ends, so the load event never fires.
    const server = await serve((req, res) => {
      res.setHeader('content-type', req.url === '/' ? 'text/html' : 'image/png');
      if (req.url === '/') res.end('<img src="/hang.png">');
      else res.write('');
    });
    try {
      const started = Date.now();
      const err = await recordHtml({ url: `${server.base}/`, outPath, duration: 0.1, width: 64, height: 48, fps: 10, timeoutMs: 1000, browser }).catch((e) => e);
      expect(err.message).toBe(`${server.base}/ did not fire its load event within 1000 ms (raise --timeout or timeoutMs for slow pages)`);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(existsSync(outPath)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it.skipIf(!hasProbe)('the SKILL.md JS API example runs as written (argv form, working audioSource)', () => {
    const doc = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const block = doc.match(/```bash\n(node --input-type=module -e "[\s\S]*?)\n```/);
    expect(block, 'SKILL.md has a node --input-type=module -e block').not.toBeNull();
    const prefix = 'node --input-type=module -e "const { pathToFileURL } = await import(\'node:url\'); const m = await import(pathToFileURL(process.argv[1]).href);';
    const suffix = '" "${CLAUDE_SKILL_DIR}/index.mjs"';
    const cmd = block[1];
    expect(cmd.startsWith(prefix)).toBe(true);
    expect(cmd.endsWith(suffix)).toBe(true);
    let js = cmd.slice('node --input-type=module -e "'.length, -suffix.length);
    // Inside bash double quotes these would be expanded or end the string.
    expect(js).not.toMatch(/["$`\\!]/);
    // Same script, shorter clip.
    expect(js).toMatch(/const seconds = 12;/);
    js = js.replace('const seconds = 12;', 'const seconds = 0.3;');
    mkdirSync(join(tmp, 'demo'));
    writeFileSync(join(tmp, 'demo', 'page.html'), SIMPLE_HTML);
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', js, join(SKILL_DIR, 'index.mjs')], { cwd: tmp, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    // Importing index.mjs this way must not also start its CLI.
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe('Video written to: dist/trailer.mp4\n');
    const { video, audio } = probe(join(tmp, 'dist', 'trailer.mp4'));
    expect(Number(video.nb_read_frames)).toBe(18);
    expect(audio.codec_name).toBe('aac');
    expect(existsSync(join(tmp, 'dist', 'trailer-poster.jpg'))).toBe(true);
  });

  it.skipIf(!hasProbe)('writes VP9 WebM for a .webm output and keeps odd sizes', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const outPath = join(tmp, 'output.webm');
    await recordHtml({ url: page, duration: 0.3, width: 321, height: 181, fps: 10, outPath, browser });
    const { format, video } = probe(outPath);
    expect(format.format_name).toMatch(/webm/);
    expect(video.codec_name).toBe('vp9');
    expect([video.width, video.height]).toEqual([321, 181]);
  });

  it.skipIf(!hasProbe)('rounds odd MP4 dimensions up to even instead of failing in libx264', async () => {
    const page = writeHtml('page.html', RED_HTML);
    const outPath = join(tmp, 'odd.mp4');
    await recordHtml({ url: page, duration: 0.1, width: 641, height: 361, fps: 10, outPath, browser });
    const { video } = probe(outPath);
    expect(video.codec_name).toBe('h264');
    expect([video.width, video.height]).toEqual([642, 362]);
    // The page is laid out at the rounded size: no padding bar on the edge.
    const frames = decodeFrames(outPath, 642, 362);
    expect(isRed(frames.px(0, 641, 361))).toBe(true);
  });

  // The CSS bar of RAF_HTML covers t / 1000 of the width at t ms, so no two frames are the same.
  for (const [ext, magic, maxFps, test] of [['gif', /^GIF89a/, 50, it], ['webp', /^RIFF[\s\S]{4}WEBP/, 90, it.skipIf(!hasWebp)]]) {
    test(`writes an animated .${ext} that loops, with frame N at N / fps seconds`, async () => {
      const page = writeHtml('raf.html', RAF_HTML);
      const outPath = join(tmp, `out.${ext}`);
      const leaked = await withPrivateTemp(async () => {
        await recordHtml({ url: page, duration: 1, width: 160, height: 90, fps: 10, outPath, browser });
      });
      expect(leaked).toEqual([]);
      expect(readFileSync(outPath).toString('latin1', 0, 12)).toMatch(magic);
      const anim = await decodeAnimation(outPath);
      expect(anim).toMatchObject({ format: ext, width: 160, height: 90, count: 10, loop: 0 });
      const total = anim.delay.reduce((sum, ms) => sum + ms, 0);
      expect(Math.abs(total - 1000), `delays ${anim.delay}`).toBeLessThanOrEqual(100);
      for (let f = 0; f < 10; f++) {
        const edge = edgeX(anim, f, 10, 160);
        expect(Math.abs(edge - 16 * f), `frame ${f}: bar edge ${edge}`).toBeLessThanOrEqual(2);
      }
    });

    test(`at ${maxFps} fps no frame of a .${ext} is as short as 10 ms, which browsers slow down`, async () => {
      const outPath = join(tmp, `fast.${ext}`);
      await recordHtml({ url: writeHtml('raf.html', RAF_HTML), duration: 0.2, width: 160, height: 90, fps: maxFps, outPath, browser });
      const { delay } = await decodeAnimation(outPath);
      expect(Math.min(...delay), `delays ${delay}`).toBeGreaterThan(10);
    });

    test(`outWidth scales a .${ext} down and leaves the page layout alone`, async () => {
      // Blue only while the page is 160 px wide.
      const page = writeHtml('layout.html', '<!DOCTYPE html><html><head><style>body { margin: 0; background: rgb(255,0,0); } @media (width: 160px) { body { background: rgb(0,0,255); } }</style></head><body></body></html>');
      const outPath = join(tmp, `small.${ext}`);
      await recordHtml({ url: page, duration: 0.2, width: 160, height: 90, fps: 10, outWidth: 80, outPath, poster: true, browser });
      const { data, info } = await readImage(outPath).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      expect([info.width, info.height]).toEqual([80, 45]);
      expect(isBlue(data.subarray(0, 3)), `first pixel ${data.subarray(0, 3)}`).toBe(true);
      // The poster is the captured frame.
      expect(await readImage(join(tmp, 'small-poster.jpg')).metadata()).toMatchObject({ width: 160, height: 90 });
    });
  }

  it.runIf(process.env.GITHUB_ACTIONS === 'true' && process.platform === 'linux')('the Ubuntu CI job has the WebP encoder, so the WebP cases run there', () => {
    expect(hasWebp).toBe(true);
  });

  it('a GIF keeps the colors of the whole clip, not only those of its first frame', async () => {
    const colors = [[17, 15, 27], [242, 204, 143]];
    const page = writeHtml('colors.html', `<!DOCTYPE html><html><body style="margin:0;background:rgb(${colors[0]})"><script>
setTimeout(() => { document.body.style.background = 'rgb(${colors[1]})'; }, 50);
</script></body></html>`);
    const outPath = join(tmp, 'colors.gif');
    await recordHtml({ url: page, duration: 0.2, width: 64, height: 48, fps: 10, outPath, browser });
    const anim = await decodeAnimation(outPath);
    for (const [f, color] of colors.entries()) {
      const px = anim.px(f, 32, 24);
      const off = Math.max(...px.map((v, i) => Math.abs(v - color[i])));
      expect(off, `frame ${f} is ${px}, the page was ${color}`).toBeLessThanOrEqual(10);
    }
  });

  it('a GIF gets 15 fps unless --fps says otherwise', async () => {
    const outPath = join(tmp, 'default.gif');
    await recordHtml({ url: writeHtml('raf.html', RAF_HTML), duration: 1, width: 160, height: 90, outPath, browser });
    const anim = await decodeAnimation(outPath);
    expect(anim.count).toBe(15);
    expect(Math.abs(anim.delay.reduce((sum, ms) => sum + ms, 0) - 1000), `delays ${anim.delay}`).toBeLessThanOrEqual(70);
  });

  it('every format but GIF gets 30 fps unless --fps says otherwise', async () => {
    const page = writeHtml('raf.html', RAF_HTML);
    for (const ext of hasWebp ? ['mp4', 'webm', 'webp'] : ['mp4', 'webm']) {
      const outPath = join(tmp, `default.${ext}`);
      await recordHtml({ url: page, duration: 0.2, width: 160, height: 90, outPath, browser });
      const { count } = ext === 'webp' ? await decodeAnimation(outPath) : decodeFrames(outPath, 160, 90);
      expect(count, ext).toBe(6);
    }
  });

  it('an explicit mp4 format still wins over a .gif name', async () => {
    const outPath = join(tmp, 'out.gif');
    await recordHtml({ url: writeHtml('page.html', RED_HTML), duration: 0.1, width: 64, height: 48, fps: 10, outPath, format: 'mp4', browser });
    expect(readFileSync(outPath).toString('latin1', 4, 8)).toBe('ftyp');
  });

  it.skipIf(!hasProbe)('picks the container from format when the extension does not decide it', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const noExt = join(tmp, 'clip');
    await recordHtml({ url: page, duration: 0.2, width: 160, height: 90, fps: 10, outPath: noExt, browser });
    expect(probe(noExt).format.format_name).toMatch(/mp4/);

    const other = join(tmp, 'clip.video');
    await recordHtml({ url: page, duration: 0.2, width: 160, height: 90, fps: 10, outPath: other, format: 'webm', browser });
    expect(probe(other).format.format_name).toMatch(/webm/);

    const withAudio = join(tmp, 'clip-audio');
    await recordHtml({
      url: page, duration: 0.5, width: 160, height: 90, fps: 10, outPath: withAudio, browser,
      audioSource: (wav) => writeSilenceWav(wav, 0.5),
    });
    const probed = probe(withAudio);
    expect(probed.format.format_name).toMatch(/mp4/);
    expect(probed.audio.codec_name).toBe('aac');
  });

  it('accepts a relative or absolute local file path as url', async () => {
    const page = writeHtml('page.html', RED_HTML);
    const rel = relative(process.cwd(), page);
    const a = join(tmp, 'rel.mp4');
    const b = join(tmp, 'abs.mp4');
    await recordHtml({ url: rel, duration: 0.1, width: 64, height: 48, fps: 10, outPath: a, browser });
    await recordHtml({ url: page, duration: 0.1, width: 64, height: 48, fps: 10, outPath: b, browser });
    expect(isRed(decodeFrames(a, 64, 48).px(0, 32, 24))).toBe(true);
    expect(isRed(decodeFrames(b, 64, 48).px(0, 32, 24))).toBe(true);
  });

  it.skipIf(!hasProbe)('muxes audio from audioSource (AAC in MP4, Opus in WebM)', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    for (const [ext, codec] of [['mp4', 'aac'], ['webm', 'opus']]) {
      const outPath = join(tmp, `output.${ext}`);
      let received;
      await recordHtml({
        url: page, duration: 0.5, width: 160, height: 90, fps: 10, outPath, browser,
        audioSource: (wavPath) => { received = wavPath; writeSilenceWav(wavPath, 0.5); },
      });
      const { video, audio } = probe(outPath);
      expect(Number(video.nb_read_frames)).toBe(5);
      expect(audio.codec_name).toBe(codec);
      expect(received.endsWith('.wav')).toBe(true);
      expect(existsSync(received)).toBe(false);
    }
  });

  it.skipIf(!hasProbe)('keeps every MP4 frame up to the end of the shorter stream', async () => {
    const url = writeHtml('still.html', RED_HTML);
    for (const [seconds, count] of [[0.2, 2], [0.5, 5], [1, 5]]) {
      const outPath = join(tmp, `audio-${seconds}.mp4`);
      await recordHtml({
        url, duration: 0.5, width: 162, height: 90, fps: 10, outPath, browser,
        audioSource: (wav) => writeSilenceWav(wav, seconds),
      });
      const { video, audio } = probe(outPath);
      expect(audio.codec_name).toBe('aac');
      expect(Number(video.nb_read_frames), `${seconds}s of audio`).toBe(count);
    }
  });

  it('rejects an empty audioSource without leaking frames or clobbering the output', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const outPath = join(tmp, 'output.mp4');
    writeFileSync(outPath, 'previous render');
    let err;
    const leaked = await withPrivateTemp(async () => {
      err = await recordHtml({
        url: page, duration: 1, width: 160, height: 90, fps: 10, outPath, browser,
        audioSource: async () => { /* intentionally writes nothing */ },
      }).catch((e) => e);
    });
    expect(err.message).toMatch(/audioSource wrote an empty or missing file/);
    expect(leaked).toEqual([]);
    expect(readFileSync(outPath, 'utf8')).toBe('previous render');
  });

  it('cleans up when audioSource throws or the page cannot load', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const outPath = join(tmp, 'output.mp4');
    const errors = [];
    const leaked = await withPrivateTemp(async () => {
      errors.push(await recordHtml({
        url: page, duration: 0.2, width: 160, height: 90, fps: 10, outPath, browser,
        audioSource: () => { throw new Error('synth exploded'); },
      }).catch((e) => e));
      errors.push(await recordHtml({
        url: 'http://127.0.0.1:9/', duration: 0.2, width: 160, height: 90, fps: 10, outPath, browser,
      }).catch((e) => e));
    });
    expect(errors[0].message).toBe('synth exploded');
    expect(errors[1]).toBeInstanceOf(Error);
    expect(leaked).toEqual([]);
    expect(existsSync(outPath)).toBe(false);
  });

  it('aborting mid-capture stops, removes the temp frames and writes nothing', async () => {
    const page = writeHtml('timing.html', TIMING_HTML);
    const outPath = join(tmp, 'aborted.mp4');
    const controller = new AbortController();
    const reason = new Error('Recording cancelled');
    let err;
    const started = Date.now();
    const leaked = await withPrivateTemp(async () => {
      const timer = setTimeout(() => controller.abort(reason), 400);
      err = await recordHtml({ url: page, duration: 60, width: 160, height: 90, fps: 30, outPath, browser, signal: controller.signal }).catch((e) => e);
      clearTimeout(timer);
    });
    expect(err).toBe(reason);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(leaked).toEqual([]);
    expect(existsSync(outPath)).toBe(false);
  });

  it('poster writes the first frame as a JPEG next to the video', async () => {
    const page = writeHtml('page.html', `<!DOCTYPE html><html><head><style>
      body { margin: 0; height: 100vh; background: rgb(255,0,0); animation: f 1ms linear 0.2s forwards; }
      @keyframes f { to { background: rgb(0,0,255); } }</style></head><body></body></html>`);
    const outPath = join(tmp, 'output.mp4');
    await recordHtml({ url: page, duration: 0.5, width: 160, height: 90, fps: 10, outPath, poster: true, browser });
    const posterPath = join(tmp, 'output-poster.jpg');
    expect(existsSync(outPath)).toBe(true);
    const jpg = readFileSync(posterPath);
    expect([jpg[0], jpg[1]]).toEqual([0xff, 0xd8]);
    expect(isRed(decodeFrames(posterPath, 160, 90).px(0, 80, 45))).toBe(true);
    expect(isBlue(decodeFrames(outPath, 160, 90).px(4, 80, 45))).toBe(true);
  });

  it('passes shell metacharacters in outPath through literally (PR #11 regression)', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const dir = join(tmp, 'a & b');
    // Characters cmd.exe would act on, all legal in Windows file names.
    const name = 'x & echo pwned ^ 50% (1)';
    const outPath = join(dir, `${name}.mp4`);
    await recordHtml({ url: page, duration: 0.1, width: 64, height: 48, fps: 10, outPath, poster: true, browser });
    expect(statSync(outPath).size).toBeGreaterThan(0);
    expect(readdirSync(dir).sort()).toEqual([`${name}-poster.jpg`, `${name}.mp4`]);
    expect(readdirSync(tmp).sort()).toEqual(['a & b', 'page.html']);
  });

  // A red 64x48 page with two frames: the left half shows a blue page from
  // outside the page folder, the right half a blue page from inside it.
  function writeFramingSite(outsideSrc) {
    const site = join(tmp, 'site');
    mkdirSync(site);
    mkdirSync(join(tmp, 'elsewhere'));
    writeFileSync(join(tmp, 'elsewhere', 'secret.html'), BLUE_HTML, 'utf8');
    writeFileSync(join(site, 'inner.html'), BLUE_HTML, 'utf8');
    const frame = (src, left) => `<iframe src="${src}" style="position:absolute;left:${left}px;top:0;width:32px;height:48px;border:0"></iframe>`;
    const page = join(site, 'index.html');
    writeFileSync(page, `<!DOCTYPE html><html><body style="margin:0;background:rgb(255,0,0)">${frame(outsideSrc, 0)}${frame('inner.html', 32)}</body></html>`, 'utf8');
    return page;
  }
  const small = { duration: 0.1, width: 64, height: 48, fps: 10 };

  it('a local page cannot show a file from outside its folder; one inside still renders', async () => {
    const page = writeFramingSite(pathToFileURL(join(tmp, 'elsewhere', 'secret.html')).href);
    const outPath = join(tmp, 'gated.mp4');
    const warnings = [];
    await recordHtml({ url: page, ...small, outPath, poster: true, browser, onWarning: (m) => warnings.push(m) });
    for (const file of [outPath, join(tmp, 'gated-poster.jpg')]) {
      const frames = decodeFrames(file, 64, 48);
      expect(isBlue(frames.px(0, 16, 24)), `outside frame in ${file}: ${frames.px(0, 16, 24)}`).toBe(false);
      expect(isBlue(frames.px(0, 48, 24)), `inside frame in ${file}: ${frames.px(0, 48, 24)}`).toBe(true);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^blocked local file file:\/\/\/\S+\/elsewhere\/secret\.html: /);
    expect(warnings[0]).toContain('--root');
  });

  it('root widens the folder a local page may load from', async () => {
    const page = writeFramingSite('../elsewhere/secret.html');
    const outPath = join(tmp, 'widened.mp4');
    const warnings = [];
    await recordHtml({ url: page, ...small, outPath, root: tmp, browser, onWarning: (m) => warnings.push(m) });
    const frames = decodeFrames(outPath, 64, 48);
    expect(isBlue(frames.px(0, 16, 24))).toBe(true);
    expect(isBlue(frames.px(0, 48, 24))).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('a local page that navigates itself to a file outside its folder is stopped', async () => {
    mkdirSync(join(tmp, 'site'));
    mkdirSync(join(tmp, 'elsewhere'));
    writeFileSync(join(tmp, 'elsewhere', 'secret.html'), BLUE_HTML, 'utf8');
    const page = join(tmp, 'site', 'index.html');
    writeFileSync(page, `<!DOCTYPE html><html><body style="margin:0;background:rgb(255,0,0)"><script>setTimeout(() => { location.href = '../elsewhere/secret.html'; }, 100);</script></body></html>`, 'utf8');
    const outPath = join(tmp, 'self-nav.mp4');
    const warnings = [];
    await recordHtml({ url: page, duration: 0.5, width: 64, height: 48, fps: 10, outPath, browser, onWarning: (m) => warnings.push(m) });
    const frames = decodeFrames(outPath, 64, 48);
    expect(frames.count).toBe(5);
    expect(isRed(frames.px(0, 32, 24))).toBe(true);
    for (let f = 0; f < 5; f++) expect(isBlue(frames.px(f, 32, 24)), `frame ${f}: ${frames.px(f, 32, 24)}`).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  it('waits for the load event before the first frame', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('content-type', 'text/html');
        res.end('<html><body style="margin:0;background:#fff"><img src="/hero.png" style="display:block;width:100vw;height:100vh"></body></html>');
        return;
      }
      setTimeout(() => { res.setHeader('content-type', 'image/png'); res.end(png); }, 600);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const outPath = join(tmp, 'slow.mp4');
      await recordHtml({ url: `http://127.0.0.1:${server.address().port}/`, duration: 0.2, width: 64, height: 48, fps: 10, outPath, poster: true, browser });
      expect(isRed(decodeFrames(outPath, 64, 48).px(0, 32, 24))).toBe(true);
      expect(isRed(decodeFrames(join(tmp, 'slow-poster.jpg'), 64, 48).px(0, 32, 24))).toBe(true);
    } finally {
      server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function capture() {
  const out = { stdout: '', stderr: '' };
  return {
    out,
    io: {
      stdout: { write: (s) => { out.stdout += s; } },
      stderr: { write: (s) => { out.stderr += s; } },
    },
  };
}

describe('html-to-video CLI', () => {
  it('--help prints usage to stdout and exits 0', async () => {
    const { out, io } = capture();
    expect(await runCli(['--help'], io)).toBe(0);
    expect(out.stdout).toMatch(/^Usage: atelier video/);
    expect(out.stdout).toMatch(/--poster/);
    expect(out.stdout).toMatch(/--allow-http-error/);
    expect(out.stdout).toMatch(/--timeout <ms>/);
    expect(out.stderr).toBe('');
  });

  it('every flag in --help is documented in SKILL.md and vice versa', async () => {
    const { out, io } = capture();
    await runCli(['--help'], io);
    const doc = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const flags = (text) => new Set(text.match(/(?<![\w-])--[a-z][a-z-]+/g));
    const inHelp = flags(out.stdout);
    // SKILL.md also quotes ffmpeg/ffprobe/node flags in its examples.
    const inDoc = [...flags(doc)].filter((f) => !['--input-type'].includes(f));
    for (const f of inHelp) expect(doc, `SKILL.md should mention ${f}`).toContain(f);
    for (const f of inDoc) expect(inHelp.has(f), `--help should list ${f} (mentioned in SKILL.md)`).toBe(true);
  });

  it.skipIf(!hasFfmpeg)('an HTTP 4xx page or an unreachable URL exits 2 with one atelier: line; --allow-http-error records it', async () => {
    const server = await serve((req, res) => {
      res.statusCode = 404;
      res.end('<body style="margin:0;background:rgb(255,0,0)"></body>');
    });
    try {
      const outPath = join(tmp, 'cli-404.mp4');
      const small = ['0.1', '--fps', '10', '--width', '64', '--height', '48'];
      const refused = capture();
      expect(await runCli([`${server.base}/typo.html`, outPath, ...small], refused.io)).toBe(2);
      expect(refused.out.stderr).toBe(`atelier: ${server.base}/typo.html answered HTTP 404 Not Found; refusing to record an error page (use --allow-http-error to record it anyway)\n`);
      expect(refused.out.stdout).toBe('');
      expect(existsSync(outPath)).toBe(false);

      const allowed = capture();
      expect(await runCli([`${server.base}/typo.html`, outPath, ...small, '--allow-http-error'], allowed.io), allowed.out.stderr).toBe(0);
      expect(allowed.out.stdout).toBe(`Video written to: ${outPath}\n`);
    } finally {
      await server.close();
    }

    const unsafe = capture();
    expect(await runCli(['http://127.0.0.1:1/x', join(tmp, 'x.mp4'), '0.1'], unsafe.io)).toBe(2);
    expect(unsafe.out.stderr).toMatch(/^atelier: could not open http:\/\/127\.0\.0\.1:1\/x: page\.goto: net::ERR_UNSAFE_PORT[^\n\x1b]*\n$/);
  });

  it.each([
    [[], /expected a page URL or HTML file and an output path/],
    [['--bogus'], /Unknown option '--bogus'/],
    [['a.html', 'b.mp4', '1', 'extra'], /unexpected argument "extra"/],
    [['a.html', 'b.mp4', 'abc'], /--duration must be a number, got "abc"/],
    [['a.html', 'b.mp4', '--fps', ''], /--fps must be a number/],
    [['a.html', 'b.mp4', '1', '--duration', '2'], /either as \[seconds\] or as --duration/],
    [['a.html', 'b.webm', '--format', 'mp4'], /does not match the output extension/],
    [['a.html', 'b.mp4', '--width', '12.5'], /width must be an integer/],
    [['a.html', 'b.mp4', '--format', 'gif'], /does not match the output extension/],
    [['a.html', 'b.gif', '--fps', '60'], /fps must be at most 50 for GIF, got 60/],
    [['a.html', 'b.webp', '--fps', '120'], /fps must be at most 90 for WebP, got 120/],
    [['a.html', 'b.gif', '--width', '160', '--out-width', '161'], /outWidth must be an integer from 1 to 160/],
    [['a.html', 'b.webp', '--out-width', 'half'], /--out-width must be a number, got "half"/],
    [['a.html', 'b.mp4', '--out-width', '80'], /outWidth is for GIF and WebP/],
    [['a.html', 'b.mp4', '--scale', '8'], /scale must be a number from 1 to 4, got 8/],
    [['a.html', 'b.mp4', '--scale', '2x'], /--scale must be a number, got "2x"/],
    [['a.html', 'b.mp4', '--color-scheme', 'blue'], /colorScheme must be "light" or "dark", got "blue"/],
    [['a.html', 'b.mp4', '--crf', '60'], /crf must be a whole number from 0 to 51 for MP4, got 60/],
    [['a.html', 'b.gif', '--crf', '20'], /crf is for MP4 and WebM only/],
    [['a.html', 'b.mp4', '--wait-for', ''], /waitFor must be a CSS selector, got ""/],
    [['a.html', 'b.mp4', '--timeout', 'soon'], /--timeout must be a number, got "soon"/],
    [['a.html', 'b.mp4', '--timeout', '0'], /timeoutMs must be a positive number, got 0/],
    [['a.html', 'b.mp4', '--root', ''], /root must be a directory path, got ""/],
  ])('usage error %j prints usage to stderr and exits 2', async (argv, message) => {
    const { out, io } = capture();
    expect(await runCli(argv, io)).toBe(2);
    expect(out.stderr).toMatch(message);
    expect(out.stderr).toMatch(/Usage: atelier video/);
    expect(out.stdout).toBe('');
  });

  it('--audio with a GIF or WebP is a usage error and writes nothing', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const wav = join(tmp, 'track.wav');
    writeSilenceWav(wav, 0.1);
    for (const name of ['out.gif', 'out.webp']) {
      const { out, io } = capture();
      expect(await runCli([page, join(tmp, name), '0.1', '--audio', wav], io)).toBe(2);
      expect(out.stderr).toMatch(/^atelier: GIF and WebP have no sound: .*--audio/);
      expect(out.stderr).toMatch(/Usage: atelier video/);
      expect(out.stdout).toBe('');
    }
    expect(readdirSync(tmp).sort()).toEqual(['page.html', 'track.wav']);
  });

  it('runtime errors print one atelier: line and exit 2', async () => {
    const { out, io } = capture();
    const missing = join(tmp, 'missing.html');
    expect(await runCli([missing, join(tmp, 'o.mp4')], io)).toBe(2);
    expect(out.stderr).toBe(`atelier: HTML file not found: ${missing}\n`);

    const page = writeHtml('page.html', SIMPLE_HTML);
    const c2 = capture();
    expect(await runCli([page, join(tmp, 'o.mp4'), '--audio', join(tmp, 'none.wav')], c2.io)).toBe(2);
    expect(c2.out.stderr).toMatch(/^atelier: Audio file not found: /);

    const c3 = capture();
    expect(await runCli([page, join(tmp, 'o.mp4'), '--root', join(tmp, 'missing')], c3.io)).toBe(2);
    expect(c3.out.stderr).toBe(`atelier: root directory not found: ${join(tmp, 'missing')}\n`);
  });

  it.skipIf(!hasFfmpeg)('a blocked local file is a warning line on stderr; --root allows its folder', async () => {
    mkdirSync(join(tmp, 'site'));
    mkdirSync(join(tmp, 'shared'));
    writeFileSync(join(tmp, 'shared', 'panel.html'), BLUE_HTML, 'utf8');
    const page = join(tmp, 'site', 'page.html');
    writeFileSync(page, '<!DOCTYPE html><html><body style="margin:0;background:rgb(255,0,0)"><iframe src="../shared/panel.html" style="position:absolute;left:0;top:0;width:64px;height:48px;border:0"></iframe></body></html>', 'utf8');
    const size = ['0.1', '--fps', '10', '--width', '64', '--height', '48'];

    const blocked = capture();
    const blockedOut = join(tmp, 'blocked.mp4');
    expect(await runCli([page, blockedOut, ...size], blocked.io), blocked.out.stderr).toBe(0);
    expect(blocked.out.stderr).toMatch(/^atelier: warning: blocked local file file:\/\/\/\S+\/shared\/panel\.html: .*--root <dir>.*\n$/);
    expect(blocked.out.stdout).toBe(`Video written to: ${blockedOut}\n`);
    expect(isBlue(decodeFrames(blockedOut, 64, 48).px(0, 32, 24))).toBe(false);

    const allowed = capture();
    const allowedOut = join(tmp, 'allowed.mp4');
    expect(await runCli([page, allowedOut, ...size, '--root', tmp], allowed.io), allowed.out.stderr).toBe(0);
    expect(allowed.out.stderr).toBe('');
    expect(isBlue(decodeFrames(allowedOut, 64, 48).px(0, 32, 24))).toBe(true);
  });

  it.skipIf(!hasProbe)('records with --fps/--width/--height/--poster/--audio', async () => {
    const page = writeHtml('page.html', SIMPLE_HTML);
    const wav = join(tmp, 'track.wav');
    writeSilenceWav(wav, 0.5);
    const outPath = join(tmp, 'cli.mp4');
    const { out, io } = capture();
    const code = await runCli([page, outPath, '0.5', '--fps', '10', '--width', '161', '--height', '90', '--poster', '--audio', wav], io);
    expect(code, out.stderr).toBe(0);
    expect(out.stdout).toBe(`Video written to: ${outPath}\nPoster written to: ${join(tmp, 'cli-poster.jpg')}\n`);
    expect(out.stderr).toMatch(/recording at 162x90/);
    const { video, audio } = probe(outPath);
    expect([video.width, video.height]).toEqual([162, 90]);
    expect(Number(video.nb_read_frames)).toBe(5);
    expect(audio.codec_name).toBe('aac');
  });

  it.skipIf(!hasProbe)('records with --scale, --color-scheme, --crf and --wait-for; a selector that never appears exits 2', async () => {
    // Blue only in dark mode, and only once #ready is there.
    const page = writeHtml('app.html', `<!DOCTYPE html><html><head><style>
      body { margin: 0; background: rgb(255,0,0); }
      @media (prefers-color-scheme: dark) { body:has(#ready) { background: rgb(0,0,255); } }</style></head><body>
      <script>setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<i id="ready"></i>'), 200);</script></body></html>`);
    const outPath = join(tmp, 'app.mp4');
    const size = ['0.1', '--fps', '10', '--width', '64', '--height', '48'];
    const { out, io } = capture();
    const code = await runCli([page, outPath, ...size, '--scale', '2', '--color-scheme', 'dark', '--crf', '30', '--wait-for', '#ready'], io);
    expect(code, out.stderr).toBe(0);
    expect(out).toEqual({ stdout: `Video written to: ${outPath}\n`, stderr: '' });
    const { video } = probe(outPath);
    expect([video.width, video.height]).toEqual([128, 96]);
    expect(isBlue(decodeFrames(outPath, 128, 96).px(0, 64, 48))).toBe(true);

    const never = capture();
    const missing = join(tmp, 'never.mp4');
    expect(await runCli([page, missing, ...size, '--wait-for', '#never', '--timeout', '3000'], never.io)).toBe(2);
    expect(never.out).toEqual({ stdout: '', stderr: 'atelier: wait-for selector "#never" did not appear within 3000 ms (raise --timeout or timeoutMs for slow pages)\n' });
    expect(existsSync(missing)).toBe(false);
  });

  it.skipIf(!hasFfmpeg)('records a GIF with --out-width', async () => {
    const outPath = join(tmp, 'cli.gif');
    const { out, io } = capture();
    const code = await runCli([writeHtml('page.html', RED_HTML), outPath, '0.2', '--width', '160', '--height', '90', '--out-width', '80'], io);
    expect(code, out.stderr).toBe(0);
    expect(out).toEqual({ stdout: `Video written to: ${outPath}\n`, stderr: '' });
    expect(await readImage(outPath).metadata()).toMatchObject({ format: 'gif', width: 80, height: 45 });
  });

  it('bin/atelier video --help exits 0', () => {
    const r = spawnSync(process.execPath, [BIN, 'video', '--help'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^Usage: atelier video/);
  });

  it('runs when reached through a symlink or junction', () => {
    const link = join(tmp, 'linked-skill');
    symlinkSync(SKILL_DIR, link, process.platform === 'win32' ? 'junction' : 'dir');
    const help = spawnSync(process.execPath, [join(link, 'index.mjs'), '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/^Usage: atelier video/);
    const noArgs = spawnSync(process.execPath, [join(link, 'index.mjs')], { encoding: 'utf8' });
    expect(noArgs.status).toBe(2);
    expect(noArgs.stderr).toMatch(/Usage: atelier video/);
  });
});
