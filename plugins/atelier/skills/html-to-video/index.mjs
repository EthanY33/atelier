/**
 * html-to-video: record an HTML page as an MP4 (H.264) or WebM (VP9) video,
 * or as an animated GIF or WebP, with Playwright Chromium and ffmpeg.
 *
 * Capture runs on a virtual clock, so frame N always shows the page exactly
 * N / fps seconds after the first frame, however long each screenshot takes.
 * Between two screenshots the clock advances 1000 / fps ms in equal
 * sub-steps of at most one 60 Hz display frame (1000 / 60 ms); the last
 * sub-step lands on the frame time. At each sub-step:
 *   - JS time (Date, performance.now, setTimeout/setInterval) is driven by
 *     Playwright's clock API: paused before navigation, then run forward to
 *     the sub-step time.
 *   - requestAnimationFrame is a queue (Playwright's own fires on a 16 ms
 *     grid, off the frame times) that runs once per sub-step with the
 *     sub-step time as its timestamp: at least 60 times per page second, and
 *     exactly at the frame time just before each screenshot.
 *   - CSS animations, CSS transitions and Web Animations are frozen at
 *     creation (CDP Animation.setPlaybackRate(0)) and stepped by setting each
 *     animation's currentTime. One that starts between sub-steps (timer,
 *     event) begins at the next sub-step, at most 1/60 s late, as on a 60 Hz
 *     display.
 *   - SVG SMIL animations are paused and seeked with setCurrentTime().
 * With `waitFor`, page time first runs without screenshots, never faster than
 * real time, until the element is in the DOM. Frame 0 is taken there.
 * <video>/<audio> playback, Web Workers, cross-origin iframes' CSS animations
 * and document.timeline.currentTime are not driven by this clock.
 *
 * A page opened from disk only loads files under its own folder, or under
 * `root` (see local-files.mjs), so it cannot put another local file on screen.
 */
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { ensureFfmpeg, formatError, launchChromium, PreflightError } from '../../lib/preflight.mjs';
import { isMain } from '../../lib/cli.mjs';
import { copyFileAtomic, resolveOutPath } from '../../lib/io.mjs';
import { takeScreenshot } from '../../lib/screenshot.mjs';
import { localFileScope, restrictLocalFiles } from './local-files.mjs';

// Kept for callers of the v0.2 API, which exported its own PATH walker.
export { findOnPath } from '../../lib/preflight.mjs';

const FORMAT_BY_EXT = { '.mp4': 'mp4', '.webm': 'webm', '.gif': 'gif', '.webp': 'webp' };
const FORMATS = Object.values(FORMAT_BY_EXT);
const MAX_DIMENSION = 8192;
const MAX_FPS = 240;
// Browsers hold an image frame of 10 ms or less for about 100 ms. WebP stores
// whole ms, and at 90 fps every frame gets at least 11.
const MAX_WEBP_FPS = 90;
// GIF stores whole hundredths of a second, so there the least that works is 20 ms.
const MAX_GIF_FPS = 50;
const MAX_SCALE = 4;
// The worst quality each encoder takes; 0 is the best.
const MAX_CRF = { mp4: 51, webm: 63 };
const FONT_WAIT_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const TEMP_PREFIX = 'atelier-h2v-frames-';
// Longest virtual-clock step between animation syncs and rAF runs: one 60 Hz
// display frame.
const DISPLAY_FRAME_MS = 1000 / 60;
// Page time per step while waitFor looks for its element.
const WAIT_STEP_MS = 16;

// Playwright errors append a multi-line "Call log:" wrapped in ANSI dim codes.
const firstLine = (err) => String(err?.message ?? err).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)[0].trim();

// ---------------------------------------------------------------------------
// Option handling
// ---------------------------------------------------------------------------

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDirectory(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Turn a URL or a local file path into something page.goto accepts.
 * Strings with a scheme of two or more letters (http:, https:, file:, data:,
 * about:) are URLs; a Windows drive letter is not a scheme. Anything else is a
 * file path, resolved against the working directory.
 * @param {string} input
 * @returns {string}
 */
function toPageUrl(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new TypeError('url is required: a page URL or a path to a local HTML file');
  }
  if (/^[^/\\:]+:\d+(\/|$)/.test(input)) {
    throw new TypeError(`"${input}" has no scheme; did you mean http://${input} ?`);
  }
  if (/^[a-z][a-z0-9+.-]+:/i.test(input)) {
    if (/^file:/i.test(input)) {
      let path;
      try {
        path = fileURLToPath(input);
      } catch (err) {
        throw new TypeError(`Invalid file URL "${input}": ${err.message}`);
      }
      if (!isFile(path)) throw new Error(`HTML file not found: ${path}`);
    }
    return input;
  }
  const abs = resolve(input);
  if (!isFile(abs)) throw new Error(`HTML file not found: ${abs}`);
  return pathToFileURL(abs).href;
}

/** GIF and WebP are images: they have no sound, and can be narrower than the captured page (outWidth). */
const isImageFormat = (format) => format === 'gif' || format === 'webp';

/**
 * Pick the container from the output extension (.mp4, .webm, .gif, .webp). An
 * explicit `format` must agree with that extension; for any other extension
 * it decides, and MP4 is the fallback. An explicit mp4 or webm also wins over
 * a .gif or .webp name, as it did before those two were formats.
 * @param {string|undefined|null} format
 * @param {string} outPath
 * @returns {'mp4'|'webm'|'gif'|'webp'}
 */
function resolveFormat(format, outPath) {
  if (format != null && !FORMATS.includes(format)) {
    throw new TypeError(`format must be "mp4", "webm", "gif" or "webp", got ${JSON.stringify(format)}`);
  }
  const ext = extname(outPath);
  const fromExt = FORMAT_BY_EXT[ext.toLowerCase()];
  const videoInImageName = isImageFormat(fromExt) && !isImageFormat(format);
  if (format && fromExt && format !== fromExt && !videoInImageName) {
    throw new TypeError(
      `format "${format}" does not match the output extension "${ext}": rename the output to .${format} or drop the format option`,
    );
  }
  return format || fromExt || 'mp4';
}

/** Render a bad option value for an error message (NaN stays NaN). */
function show(value) {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function checkPositiveNumber(name, value, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive number, got ${show(value)}`);
  }
  if (max !== undefined && value > max) throw new TypeError(`${name} must be at most ${max}, got ${value}`);
}

function checkDimension(name, value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_DIMENSION) {
    throw new TypeError(`${name} must be an integer from 1 to ${MAX_DIMENSION}, got ${show(value)}`);
  }
}

/**
 * One side of a captured frame in px: that side of the page x scale. Nothing
 * is rounded here, because a rounded size would need another page layout.
 */
function scaledSize(name, value, scale, format) {
  if (scale === 1) return value;
  const px = value * scale;
  const whole = Math.round(px);
  // The tolerance is for floating point: 720 x 1.1 is 792.0000000000001.
  if (Math.abs(px - whole) > 1e-6 || whole > MAX_DIMENSION || (format === 'mp4' && whole % 2 === 1)) {
    throw new TypeError(
      `${name} ${value} x scale ${scale} is ${Number(px.toFixed(6))} px, but it must be a whole number of at most ${MAX_DIMENSION}${format === 'mp4' ? ', and even for MP4' : ''}`,
    );
  }
  return whole;
}

/** Poster path for an output path: `<dir>/<name>-poster.jpg`. */
function posterPathFor(outPath) {
  return join(dirname(outPath), `${basename(outPath, extname(outPath))}-poster.jpg`);
}

/**
 * Validate and normalize recordHtml options. Throws TypeError for a bad
 * value and Error for a missing input file, before any work is done.
 */
function normalizeOptions({
  url,
  duration = 5,
  width = 1280,
  height = 720,
  scale = 1,
  outWidth,
  colorScheme,
  fps,
  outPath,
  format,
  crf,
  poster = false,
  audioSource,
  browser,
  signal,
  waitFor,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  allowHttpError = false,
  root,
  onWarning,
} = {}) {
  if (typeof outPath !== 'string' || outPath.trim() === '') {
    throw new TypeError('outPath is required: the .mp4, .webm, .gif or .webp file to write');
  }
  const resolvedFormat = resolveFormat(format, outPath);
  if (fps === undefined) fps = resolvedFormat === 'gif' ? 15 : 30;
  checkPositiveNumber('duration', duration);
  checkPositiveNumber('fps', fps, MAX_FPS);
  if (resolvedFormat === 'gif' && fps > MAX_GIF_FPS) {
    throw new TypeError(`fps must be at most ${MAX_GIF_FPS} for GIF, got ${fps}: browsers slow down a faster one`);
  }
  if (resolvedFormat === 'webp' && fps > MAX_WEBP_FPS) {
    throw new TypeError(`fps must be at most ${MAX_WEBP_FPS} for WebP, got ${fps}: browsers slow down a faster one`);
  }
  checkDimension('width', width);
  checkDimension('height', height);
  if (typeof scale !== 'number' || !(scale >= 1 && scale <= MAX_SCALE)) {
    throw new TypeError(`scale must be a number from 1 to ${MAX_SCALE}, got ${show(scale)}`);
  }
  const frameWidth = scaledSize('width', width, scale, resolvedFormat);
  const frameHeight = scaledSize('height', height, scale, resolvedFormat);
  if (outWidth != null) {
    if (!isImageFormat(resolvedFormat)) {
      throw new TypeError('outWidth is for GIF and WebP only: an MP4 or WebM has the size of the captured page');
    }
    if (!Number.isInteger(outWidth) || outWidth < 1 || outWidth > frameWidth) {
      throw new TypeError(`outWidth must be an integer from 1 to ${frameWidth}, the captured width, got ${show(outWidth)}`);
    }
  }
  if (colorScheme != null && colorScheme !== 'light' && colorScheme !== 'dark') {
    throw new TypeError(`colorScheme must be "light" or "dark", got ${show(colorScheme)}`);
  }
  if (crf != null) {
    const max = MAX_CRF[resolvedFormat];
    if (max === undefined) throw new TypeError('crf is for MP4 and WebM only');
    if (!Number.isInteger(crf) || crf < 0 || crf > max) {
      throw new TypeError(`crf must be a whole number from 0 to ${max} for ${resolvedFormat === 'mp4' ? 'MP4' : 'WebM'}, got ${show(crf)}`);
    }
  }
  if (waitFor != null && (typeof waitFor !== 'string' || waitFor.trim() === '')) {
    throw new TypeError(`waitFor must be a CSS selector, got ${show(waitFor)}`);
  }
  checkPositiveNumber('timeoutMs', timeoutMs);
  const totalFrames = Math.round(duration * fps);
  if (totalFrames < 1) {
    throw new TypeError(`duration x fps must give at least one frame (duration ${duration}, fps ${fps})`);
  }
  if (audioSource !== undefined && audioSource !== null && typeof audioSource !== 'function') {
    throw new TypeError('audioSource must be a function (outWavPath) => void | Promise<void>');
  }
  if (audioSource && isImageFormat(resolvedFormat)) {
    throw new TypeError('GIF and WebP have no sound: drop audioSource (--audio), or write an .mp4 or .webm');
  }
  if (signal != null && (typeof signal !== 'object' || typeof signal.aborted !== 'boolean')) {
    throw new TypeError('signal must be an AbortSignal');
  }
  if (root != null && (typeof root !== 'string' || root.trim() === '')) {
    throw new TypeError(`root must be a directory path, got ${show(root)}`);
  }
  if (onWarning != null && typeof onWarning !== 'function') {
    throw new TypeError('onWarning must be a function (message) => void');
  }
  const absOut = resolve(outPath);
  if (/[\\/]$/.test(outPath) || isDirectory(absOut)) {
    throw new TypeError(`outPath must be a file path, not a directory: ${outPath}`);
  }
  const pageUrl = toPageUrl(url);
  // Null unless the page is a local file; throws when root does not hold it.
  const fileScope = localFileScope(pageUrl, root ?? undefined);
  // libx264 with yuv420p needs even dimensions, so MP4 rounds odd sizes up by
  // one pixel. The page is laid out at the rounded size (no padding bars).
  // Scaled sizes are even already (scaledSize).
  const even = (n) => (resolvedFormat === 'mp4' && scale === 1 && n % 2 === 1 ? n + 1 : n);
  const fileWidth = outWidth ?? frameWidth;
  return {
    pageUrl,
    outPath,
    absOut,
    format: resolvedFormat,
    width: even(width),
    height: even(height),
    scale,
    colorScheme: colorScheme ?? undefined,
    // Pixel size of a GIF or WebP. The height follows from the width.
    outWidth: fileWidth,
    outHeight: Math.max(1, Math.round((frameHeight * fileWidth) / frameWidth)),
    crf: crf ?? undefined,
    fps,
    totalFrames,
    poster: Boolean(poster),
    audioSource: audioSource || undefined,
    browser,
    signal: signal ?? undefined,
    waitFor: waitFor ?? undefined,
    timeoutMs,
    allowHttpError: Boolean(allowHttpError),
    fileScope,
    warn: onWarning ?? ((message) => process.stderr.write(`atelier: warning: ${message}\n`)),
  };
}

// ---------------------------------------------------------------------------
// ffmpeg
// ---------------------------------------------------------------------------

/**
 * Run ffmpeg without a shell (argv goes straight to the process, so
 * metacharacters in paths are inert). Resolves with what it printed to
 * stdout, which is empty for an encode. Rejects with the tail of stderr.
 * @param {string} ffmpegPath
 * @param {string[]} args
 * @param {AbortSignal} [signal] - kills ffmpeg when aborted
 * @param {string} [cwd] - working directory (lets the frame pattern stay relative)
 * @returns {Promise<string>}
 */
function runFfmpeg(ffmpegPath, args, signal, cwd) {
  return new Promise((resolvePromise, reject) => {
    signal?.throwIfAborted();
    const proc = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(signal ? { signal } : {}),
      ...(cwd ? { cwd } : {}),
    });
    const printed = [];
    const chunks = [];
    proc.stdout.on('data', (chunk) => printed.push(chunk));
    proc.stderr.on('data', (chunk) => chunks.push(chunk));
    proc.on('error', (err) => {
      if (signal?.aborted) reject(signal.reason);
      else reject(new Error(`Could not run ffmpeg (${ffmpegPath}): ${err.message}`, { cause: err }));
    });
    proc.on('close', (code, signal) => {
      if (code === 0) return resolvePromise(Buffer.concat(printed).toString('utf8'));
      const tail = Buffer.concat(chunks).toString('utf8').trim().split(/\r?\n/).slice(-15).join('\n');
      reject(new Error(`ffmpeg failed (${signal ? `signal ${signal}` : `exit code ${code}`})${tail ? `:\n${tail}` : ''}`));
    });
  });
}

/**
 * Throw unless `encoders`, the list `ffmpeg -encoders` prints, has
 * libwebp_anim. Some builds leave it out, Homebrew's plain ffmpeg among them.
 * @param {string} encoders
 */
export function checkWebpEncoder(encoders) {
  // One encoder per line: flags, name, description.
  if (/^\s*V\S*\s+libwebp_anim\s/m.test(encoders)) return;
  throw new PreflightError('The ffmpeg on PATH has no libwebp_anim encoder, so it cannot write an animated WebP.', {
    code: 'WEBP_ENCODER_MISSING',
    fix: 'Write a .gif instead, or put an ffmpeg build with libwebp first on PATH (Homebrew has it as ffmpeg-full).',
  });
}

/** Without `crf`, MP4 uses crf 20 and WebM aims for 2 Mbit/s. */
export function videoCodecArgs(format, crf) {
  if (format === 'gif') return ['-c:v', 'gif'];
  // At the default compression level (4). Level 6 took 17 times the CPU time
  // for a file 1% smaller.
  if (format === 'webp') return ['-c:v', 'libwebp_anim', '-pix_fmt', 'bgra', '-lossless', '0', '-q:v', '80'];
  if (format === 'webm') {
    // -b:v 0 leaves the quality to crf alone.
    const quality = crf === undefined ? ['-b:v', '2M'] : ['-crf', String(crf), '-b:v', '0'];
    return ['-c:v', 'libvpx-vp9', ...quality, '-pix_fmt', 'yuv420p'];
  }
  return ['-c:v', 'libx264', '-preset', 'medium', '-crf', String(crf ?? 20), '-pix_fmt', 'yuv420p'];
}

function audioCodecArgs(format) {
  if (format === 'webm') return ['-c:a', 'libopus', '-b:a', '160k'];
  return ['-c:a', 'aac', '-b:a', '192k'];
}

function containerArgs(format) {
  if (format === 'mp4') return ['-movflags', '+faststart', '-f', 'mp4'];
  // -loop 0 repeats forever. Without it a WebP plays once.
  return isImageFormat(format) ? ['-loop', '0', '-f', format] : ['-f', 'webm'];
}

/**
 * Encode the captured frames into one file in frameDir and return its path.
 * The frame pattern is relative (cwd = frameDir) so a '%' in the temp path is
 * inert.
 */
async function encodeFrames(ffmpegPath, { format, crf, fps, outWidth, outHeight, audioSource, signal }, frameDir, padWidth) {
  const video = join(frameDir, `video.${format}`);
  const frames = ['-framerate', String(fps), '-start_number', '0', '-i', `frame-%0${padWidth}d.png`];
  const resize = `scale=${outWidth}:${outHeight}:flags=lanczos`;
  let filters = [];
  if (format === 'webp') filters = ['-vf', resize];
  if (format === 'gif') {
    // A GIF holds 256 colors, so a first run picks them for the whole clip.
    // One run with a split graph would keep every decoded frame in memory
    // until the palette is ready.
    const palette = 'palette.png';
    await runFfmpeg(ffmpegPath, [...frames, '-vf', `${resize},palettegen`, '-frames:v', '1', '-update', '1', palette], signal, frameDir);
    filters = ['-i', palette, '-filter_complex', `[0:v]${resize}[v];[v][1:v]paletteuse`];
  }
  // With B-frames a later picture can arrive before earlier ones. When we
  // copy that stream with -shortest, ffmpeg can then drop the earlier ones
  // at the audio cutoff. Keep MP4 packets in display order for that pass.
  const order = format === 'mp4' && audioSource ? ['-bf', '0'] : [];
  await runFfmpeg(ffmpegPath, [...frames, ...filters, ...videoCodecArgs(format, crf), ...order, ...containerArgs(format), video], signal, frameDir);
  return video;
}

/** Move a finished file into place; falls back to copy across devices. */
function moveInto(src, dest) {
  try {
    renameSync(src, resolveOutPath(dest));
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    copyFileAtomic(src, dest);
  }
}

// ---------------------------------------------------------------------------
// Virtual clock
// ---------------------------------------------------------------------------

/**
 * Init script, added after Playwright's clock so it replaces the clock's
 * requestAnimationFrame. Playwright fires rAF on its own 16 ms grid (with the
 * grid tick as the timestamp), which drifts up to 16 ms from the frame times.
 * Here callbacks wait in a queue that stepPageClock runs once per sub-step,
 * all with that sub-step's performance.now(), as a browser does once per
 * display frame. Must stay self-contained: it is serialized into the page.
 */
function installFrameQueue() {
  if (window.__atelierRaf) return;
  const queue = new Map();
  let nextId = 1;
  window.__atelierRaf = {
    /** Run the callbacks queued before this call; returns how many ran. */
    flush() {
      const ts = performance.now();
      let ran = 0;
      for (const id of [...queue.keys()]) {
        const callback = queue.get(id);
        if (!callback) continue; // cancelled by an earlier callback in this batch
        queue.delete(id);
        ran++;
        try {
          callback(ts);
        } catch (err) {
          if (typeof reportError === 'function') reportError(err);
          else console.error(err);
        }
      }
      return ran;
    },
  };
  window.requestAnimationFrame = function requestAnimationFrame(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError("Failed to execute 'requestAnimationFrame' on 'Window': parameter 1 is not of type 'Function'.");
    }
    const id = nextId++;
    queue.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = function cancelAnimationFrame(id) {
    queue.delete(id);
  };
}

/**
 * Runs inside every frame of the page at each sub-step, after the JS clock
 * has run to it. `t` is the page time in ms, 0 when the page has loaded. Must
 * stay self-contained: it is serialized into the page.
 *
 * Order, as in a browser's rendering update: bring animations to `t`, run
 * the requestAnimationFrame queue, then sync again so an animation the
 * callbacks started begins at `t`.
 *
 * Web Animations (CSS animations and transitions included) are frozen by the
 * CDP playback rate, so each one is advanced by (t - last t) x playbackRate
 * from where it was. An animation first seen at this step keeps its current
 * time, which is where it was created (usually 0). Animations the page paused
 * are left alone, and a page seek (currentTime changed by the page) is
 * respected.
 */
async function stepPageClock(t) {
  const key = '__atelierHtmlToVideo';
  const state = window[key] || (window[key] = { anims: new WeakMap(), svgs: new WeakMap() });
  const sync = () => {
    for (const anim of document.getAnimations()) {
      try {
        if (anim.timeline !== document.timeline) continue;
        const current = anim.currentTime;
        if (typeof current !== 'number') continue;
        const rec = state.anims.get(anim);
        if (!rec) {
          state.anims.set(anim, { t, current });
          continue;
        }
        if (anim.playState === 'paused') {
          rec.t = t;
          rec.current = current;
          continue;
        }
        const base = Math.abs(current - rec.current) > 1 ? current : rec.current;
        const next = base + (t - rec.t) * anim.playbackRate;
        anim.currentTime = next;
        rec.t = t;
        rec.current = next;
      } catch {
        // A detached or exotic animation must not stop the capture.
      }
    }
    for (const svg of document.querySelectorAll('svg')) {
      if (svg.ownerSVGElement || typeof svg.setCurrentTime !== 'function') continue;
      let born = state.svgs.get(svg);
      if (born === undefined) {
        born = t;
        state.svgs.set(svg, born);
        svg.pauseAnimations();
      }
      svg.setCurrentTime((t - born) / 1000);
    }
  };
  sync();
  if (window.__atelierRaf && window.__atelierRaf.flush() > 0) {
    // Let promise callbacks the rAF callbacks queued run first.
    await Promise.resolve();
    sync();
  }
}

async function stepAllFrames(page, t) {
  await Promise.all(page.frames().map((frame) => frame.evaluate(stepPageClock, t).catch(() => {})));
}

/**
 * Let page time run, without screenshots, until an element matches `waitFor`,
 * and return the page time reached. With the clock paused, a plain
 * waitForSelector would never see what a timer or requestAnimationFrame adds.
 *
 * The last time is not stepped here: the first frame does that, as it does at
 * page time 0 when there is nothing to wait for. So no two steps share a time.
 */
async function waitForElement(page, { waitFor, timeoutMs, signal }) {
  const name = `wait-for selector ${JSON.stringify(waitFor)}`;
  const started = performance.now();
  let due = started;
  for (let t = 0; ; t += WAIT_STEP_MS) {
    signal?.throwIfAborted();
    // Playwright counts 0 while the page navigates, and throws for a bad selector.
    const matches = await page.locator(waitFor).count().catch((err) => {
      throw new Error(`${name} failed: ${firstLine(err)}`, { cause: err });
    });
    if (matches > 0) return t;
    if (performance.now() - started >= timeoutMs) {
      throw new Error(`${name} did not appear within ${timeoutMs} ms (raise --timeout or timeoutMs for slow pages)`);
    }
    await stepAllFrames(page, t);
    // Rejects when a page timer throws, which would not stop the page in a browser.
    await page.clock.runFor(WAIT_STEP_MS).catch(() => {});
    // A fetch needs real time, so page time never runs faster than that. After
    // a slow step it does not catch up either.
    due += WAIT_STEP_MS;
    const early = due - performance.now();
    if (early > 0) await sleep(early);
    else due = performance.now();
  }
}

/**
 * Open the page on a paused virtual clock and wait until it is ready for the
 * first frame (load event, then waitFor, then web fonts). `startAt` is the
 * page time of that frame. A page that cannot be opened, that misses its load
 * event or never shows waitFor within timeoutMs, or that answers HTTP 4xx/5xx
 * (unless allowHttpError) is an error.
 */
async function openPage(browser, { pageUrl, width, height, scale, colorScheme, waitFor, signal, timeoutMs, allowHttpError, fileScope, warn }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme });
  try {
    if (fileScope) await restrictLocalFiles(context, fileScope, warn);
    const page = await context.newPage();
    let cdp;
    try {
      cdp = await context.newCDPSession(page);
    } catch (err) {
      throw new Error('html-to-video needs a Chromium browser (CDP session unavailable)', { cause: err });
    }
    await cdp.send('Animation.enable');
    await cdp.send('Animation.setPlaybackRate', { playbackRate: 0 });
    // The installed clock ticks in real time until paused, and pauseAt cannot
    // go backwards, so install it a minute early and pause at "now". Nothing
    // is loaded yet, so the fast-forward fires no page timers.
    const start = Date.now();
    await page.clock.install({ time: start - 60_000 });
    await page.clock.pauseAt(start);
    // Added after the clock's init script so its rAF replaces the clock's.
    await context.addInitScript(installFrameQueue);
    let response;
    try {
      response = await page.goto(pageUrl, { waitUntil: 'load', timeout: timeoutMs });
    } catch (err) {
      if (err?.name === 'TimeoutError') {
        throw new Error(`${pageUrl} did not fire its load event within ${timeoutMs} ms (raise --timeout or timeoutMs for slow pages)`, { cause: err });
      }
      throw new Error(`could not open ${pageUrl}: ${firstLine(err)}`, { cause: err });
    }
    // file:// answers 200 and data:/about: URLs have no response; only real HTTP errors stop here.
    const status = response ? response.status() : 0;
    if (status >= 400 && !allowHttpError) {
      const text = response.statusText();
      throw new Error(
        `${pageUrl} answered HTTP ${status}${text ? ` ${text}` : ''}; refusing to record an error page (use --allow-http-error to record it anyway)`,
      );
    }
    const startAt = waitFor ? await waitForElement(page, { waitFor, timeoutMs, signal }) : 0;
    let timer;
    await Promise.race([
      page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => false),
      new Promise((r) => { timer = setTimeout(r, FONT_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    return { context, page, startAt };
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }
}

/**
 * Advance the virtual clock from frame to frame in equal sub-steps of at most
 * one 60 Hz display frame, stepping the page (animations and rAF) at each,
 * and screenshot at every frame time. `startAt` is the page time of the
 * first frame, and `at(x)` maps a frame position, possibly fractional, to
 * whole ms of page time.
 */
async function captureFrames(page, startAt, { fps, totalFrames, signal }, frameDir, padWidth) {
  const steps = Math.max(1, Math.ceil(1000 / fps / DISPLAY_FRAME_MS - 1e-9));
  const at = (x) => startAt + Math.round((x * 1000) / fps);
  let now = startAt;
  for (let i = 0; i < totalFrames; i++) {
    signal?.throwIfAborted();
    const t = at(i);
    for (let k = 1; i > 0 && k < steps; k++) {
      const next = at(i - 1 + k / steps);
      if (next <= now) continue;
      signal?.throwIfAborted();
      await page.clock.runFor(next - now);
      now = next;
      await stepAllFrames(page, now);
    }
    if (t > now) {
      await page.clock.runFor(t - now);
      now = t;
    }
    await stepAllFrames(page, t);
    await takeScreenshot(page, { path: join(frameDir, `frame-${String(i).padStart(padWidth, '0')}.png`), type: 'png' });
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Records an HTML page as MP4 (H.264), WebM (VP9), or an animated GIF or WebP
 * that loops, via Playwright + ffmpeg.
 *
 * Frame N shows the page N / fps seconds after the first frame (virtual
 * clock, see the module comment), so the video length equals `duration` and
 * animations play at their real speed regardless of screenshot latency. A
 * CSS or Web Animation that starts between frames begins within 1/60 s of
 * its start, as on a 60 Hz display.
 *
 * @param {{
 *   url: string,
 *   duration?: number,
 *   width?: number,
 *   height?: number,
 *   scale?: number,
 *   outWidth?: number,
 *   colorScheme?: 'light'|'dark',
 *   fps?: number,
 *   outPath: string,
 *   format?: 'mp4'|'webm'|'gif'|'webp',
 *   crf?: number,
 *   poster?: boolean,
 *   audioSource?: (outWavPath: string) => void | Promise<void>,
 *   browser?: import('playwright').Browser,
 *   signal?: AbortSignal,
 *   waitFor?: string,
 *   timeoutMs?: number,
 *   allowHttpError?: boolean,
 *   root?: string,
 *   onWarning?: (message: string) => void,
 * }} opts
 * @param opts.url - http(s)/file/data URL, or a path to a local HTML file. A page that
 *   answers HTTP 4xx/5xx is an error unless `allowHttpError` is set.
 * @param opts.duration - seconds of page time to record (frames = round(duration x fps)).
 * @param opts.width - viewport width; MP4 rounds an odd value up to even.
 * @param opts.height - viewport height; MP4 rounds an odd value up to even.
 * @param opts.scale - pixels per CSS px, 1 to 4 (default 1). The page keeps its layout and a
 *   frame is width x scale by height x scale px: whole numbers of at most 8192, even for MP4.
 * @param opts.outWidth - GIF and WebP only: width of the file in px, at most the captured
 *   width (the default). The height follows; the page layout does not change.
 * @param opts.colorScheme - what prefers-color-scheme matches (default light).
 * @param opts.fps - default 30, or 15 for GIF, which allows at most 50.
 *   WebP allows at most 90, MP4 and WebM 240.
 * @param opts.format - must match a .mp4/.webm/.gif/.webp extension, but mp4 and webm win over
 *   .gif and .webp; decides for any other extension (default mp4).
 * @param opts.crf - quality of an MP4 (0 to 51, default 20) or WebM (0 to 63, default 2 Mbit/s
 *   instead). Lower is better and larger.
 * @param opts.poster - also write `<name>-poster.jpg` (the first frame) next to outPath.
 * @param opts.audioSource - optional caller-supplied audio generator. Receives an absolute
 *   path in the temp dir where it must write a WAV file (48 kHz 16-bit PCM recommended).
 *   The video stream is copied and the audio is encoded into the output (AAC for MP4,
 *   Opus for WebM), trimmed to the shorter of the two. GIF and WebP have no sound.
 * @param opts.browser - an already launched Playwright Chromium to reuse. It is not
 *   closed; each call opens and closes its own context.
 * @param opts.signal - aborting it stops the capture or ffmpeg step, removes the temp
 *   frames and rejects with the abort reason. outPath is left untouched.
 * @param opts.waitFor - CSS selector. After the load event, page time runs until it is in the
 *   DOM, and the first frame is taken there.
 * @param opts.timeoutMs - how long to wait for navigation and the load event, and then for
 *   waitFor (default 30000).
 * @param opts.allowHttpError - record the page even when it answers HTTP 4xx/5xx.
 * @param opts.root - local pages only: the folder whose files the page may load (default:
 *   the HTML file's folder). Files outside it, and dot-named files and folders, do not load.
 * @param opts.onWarning - receives one message per blocked local file, up to five, then one
 *   saying that more were blocked (default: printed to stderr).
 * @returns {Promise<string>} resolves with outPath
 */
export async function recordHtml(opts) {
  const o = normalizeOptions(opts);
  o.signal?.throwIfAborted();
  // Fail before launching a browser or capturing anything.
  resolveOutPath(o.outPath);
  if (o.poster) resolveOutPath(posterPathFor(o.outPath));
  const ffmpegPath = ensureFfmpeg();
  if (o.format === 'webp') checkWebpEncoder(await runFfmpeg(ffmpegPath, ['-encoders'], o.signal));
  mkdirSync(dirname(o.absOut), { recursive: true });

  const frameDir = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  try {
    const padWidth = Math.max(4, String(o.totalFrames - 1).length);
    const ownBrowser = !o.browser;
    const browser = o.browser ?? (await launchChromium());
    try {
      const { context, page, startAt } = await openPage(browser, o);
      try {
        await captureFrames(page, startAt, o, frameDir, padWidth);
      } finally {
        await context.close().catch(() => {});
      }
    } finally {
      if (ownBrowser) await browser.close().catch(() => {});
    }

    // Everything is written inside frameDir first and moved into place at the
    // end, so a failure never leaves a truncated file at outPath.
    const video = await encodeFrames(ffmpegPath, o, frameDir, padWidth);

    let finalVideo = video;
    if (o.audioSource) {
      const audioWav = join(frameDir, 'audio.wav');
      await o.audioSource(audioWav);
      o.signal?.throwIfAborted();
      let size = 0;
      try {
        size = statSync(audioWav).size;
      } catch {
        size = 0;
      }
      if (size <= 44) throw new Error(`audioSource wrote an empty or missing file: ${audioWav}`);
      finalVideo = join(frameDir, `muxed.${o.format}`);
      await runFfmpeg(ffmpegPath, [
        '-i', video,
        '-i', audioWav,
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-c:v', 'copy',
        ...audioCodecArgs(o.format),
        '-shortest',
        ...containerArgs(o.format),
        finalVideo,
      ], o.signal);
    }

    let posterTmp;
    if (o.poster) {
      posterTmp = join(frameDir, 'poster.jpg');
      await runFfmpeg(ffmpegPath, [
        '-i', join(frameDir, `frame-${'0'.repeat(padWidth)}.png`),
        '-frames:v', '1',
        '-q:v', '3',
        '-update', '1',
        posterTmp,
      ], o.signal);
    }

    moveInto(finalVideo, o.absOut);
    if (posterTmp) moveInto(posterTmp, posterPathFor(o.absOut));
  } finally {
    try {
      rmSync(frameDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A virus scanner can hold a frame open on Windows. Leave the directory
      // to the OS temp cleaner rather than fail or mask the real result.
    }
  }
  return o.outPath;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: atelier video <url|file.html> <out.mp4|.webm|.gif|.webp> [seconds] [options]

Record an HTML page or URL as an MP4 (H.264) or WebM (VP9) video, or as an
animated GIF or WebP that loops. Frames are captured on a virtual clock:
frame N shows the page N/fps seconds after the first frame, so animations
keep their real speed.

Options:
  -d, --duration <s>   seconds to record (default 5; same as [seconds])
      --fps <n>        frames per second (default 30, max ${MAX_FPS}; GIF: default
                       15, max ${MAX_GIF_FPS}; WebP: max ${MAX_WEBP_FPS})
      --width <px>     viewport width (default 1280; MP4 rounds odd up)
      --height <px>    viewport height (default 720; MP4 rounds odd up)
      --scale <n>      pixels per CSS px, 1 to ${MAX_SCALE} (default 1); 1.5 records a
                       1280x720 page at 1920x1080
      --out-width <px> GIF and WebP: width of the file, at most the captured
                       width (the default); the height follows
      --color-scheme <light|dark>
                       what prefers-color-scheme matches (default light)
  -f, --format <fmt>   mp4, webm, gif or webp (default: from the output
                       extension, else mp4)
      --crf <n>        quality, lower is better and larger: 0 to ${MAX_CRF.mp4} for MP4
                       (default 20), 0 to ${MAX_CRF.webm} for WebM (default 2 Mbit/s)
      --poster         also write <name>-poster.jpg from the first frame
      --audio <file>   mux this audio file (WAV recommended) into the video
                       (not for GIF and WebP, which have no sound)
      --wait-for <selector>
                       start recording once this CSS selector is in the DOM
      --timeout <ms>   limit for navigation and the load event, and then for
                       --wait-for (default ${DEFAULT_TIMEOUT_MS})
      --root <dir>     local pages: the folder whose files the page may load
                       (default: the HTML file's folder)
      --allow-http-error
                       record the page even when it answers HTTP 4xx or 5xx
  -h, --help           show this help

Requires ffmpeg on PATH and Playwright Chromium (atelier doctor checks both).
WebP also needs an ffmpeg with the libwebp_anim encoder.
Exit codes: 0 video written, 2 usage or runtime error (a page that answers
HTTP 4xx or 5xx, cannot be opened, misses its load event or never shows the
--wait-for selector is a runtime error).`;

class UsageError extends Error {}

function parseNumberArg(name, raw) {
  const n = Number(raw);
  if (raw === undefined || raw.trim() === '' || !Number.isFinite(n)) {
    throw new UsageError(`--${name} must be a number, got "${raw}"`);
  }
  return n;
}

/**
 * CLI entry point. Returns the exit code instead of exiting, so it can be
 * tested in-process.
 * @param {string[]} [argv=process.argv.slice(2)]
 * @param {{ stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  let opts;
  let audioPath;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        duration: { type: 'string', short: 'd' },
        fps: { type: 'string' },
        width: { type: 'string' },
        height: { type: 'string' },
        scale: { type: 'string' },
        'out-width': { type: 'string' },
        'color-scheme': { type: 'string' },
        format: { type: 'string', short: 'f' },
        crf: { type: 'string' },
        poster: { type: 'boolean' },
        audio: { type: 'string' },
        'wait-for': { type: 'string' },
        timeout: { type: 'string' },
        'allow-http-error': { type: 'boolean' },
        root: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (positionals.length < 2) throw new UsageError('expected a page URL or HTML file and an output path');
    if (positionals.length > 3) throw new UsageError(`unexpected argument "${positionals[3]}"`);
    if (positionals[2] !== undefined && values.duration !== undefined) {
      throw new UsageError('give the duration either as [seconds] or as --duration, not both');
    }
    const [url, outPath, secondsArg] = positionals;
    const durationRaw = values.duration ?? secondsArg;
    opts = { url, outPath };
    if (durationRaw !== undefined) opts.duration = parseNumberArg('duration', durationRaw);
    if (values.fps !== undefined) opts.fps = parseNumberArg('fps', values.fps);
    if (values.width !== undefined) opts.width = parseNumberArg('width', values.width);
    if (values.height !== undefined) opts.height = parseNumberArg('height', values.height);
    if (values.scale !== undefined) opts.scale = parseNumberArg('scale', values.scale);
    if (values['out-width'] !== undefined) opts.outWidth = parseNumberArg('out-width', values['out-width']);
    if (values['color-scheme'] !== undefined) opts.colorScheme = values['color-scheme'];
    if (values.format !== undefined) opts.format = values.format;
    if (values.crf !== undefined) opts.crf = parseNumberArg('crf', values.crf);
    if (values.poster) opts.poster = true;
    if (values['wait-for'] !== undefined) opts.waitFor = values['wait-for'];
    if (values.timeout !== undefined) opts.timeoutMs = parseNumberArg('timeout', values.timeout);
    if (values['allow-http-error']) opts.allowHttpError = true;
    if (values.root !== undefined) opts.root = values.root;
    opts.onWarning = (message) => stderr.write(`atelier: warning: ${message}\n`);
    if (values.audio !== undefined) {
      audioPath = resolve(values.audio);
      // Attached before the options are checked, because GIF and WebP refuse audio.
      opts.audioSource = (dest) => copyFileSync(audioPath, dest);
    }
  } catch (err) {
    stderr.write(`atelier: ${err.message}\n\n${USAGE}\n`);
    return 2;
  }

  try {
    let normalized;
    try {
      normalized = normalizeOptions(opts);
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
      stderr.write(`atelier: ${err.message}\n\n${USAGE}\n`);
      return 2;
    }
    if (audioPath !== undefined && !isFile(audioPath)) throw new Error(`Audio file not found: ${audioPath}`);
    const requested = { width: opts.width ?? 1280, height: opts.height ?? 720 };
    if (normalized.width !== requested.width || normalized.height !== requested.height) {
      stderr.write(`atelier: MP4 needs even dimensions; recording at ${normalized.width}x${normalized.height}\n`);
    }
    // First Ctrl+C: stop, remove the temp frames and exit 2. A second one
    // falls through to Node's default handler.
    const controller = new AbortController();
    const onSigint = () => {
      stderr.write('atelier: stopping and removing temporary frames (Ctrl+C again to force)\n');
      controller.abort(new Error('Recording cancelled'));
    };
    process.once('SIGINT', onSigint);
    let written;
    try {
      written = await recordHtml({ ...opts, signal: controller.signal });
    } catch (err) {
      throw controller.signal.aborted ? controller.signal.reason : err;
    } finally {
      process.removeListener('SIGINT', onSigint);
    }
    stdout.write(`Video written to: ${written}\n`);
    if (normalized.poster) stdout.write(`Poster written to: ${posterPathFor(written)}\n`);
    return 0;
  } catch (err) {
    stderr.write(`${formatError(err)}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await runCli();
}
