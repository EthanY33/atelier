/**
 * File reading that survives Windows editors: strips a UTF-8 byte order mark
 * (PowerShell 5.1 and Notepad write one) and decodes UTF-16 files that carry a
 * BOM, and names the file in every error. Also resolves file paths written in
 * brand.json without letting repository content reach outside the project, and
 * replaces ordinary output files without following links out of the project.
 */
import { randomBytes } from 'node:crypto';
import {
  accessSync, chmodSync, chownSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PreflightError } from './preflight.mjs';

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('decodeText expects a Buffer, Uint8Array, ArrayBuffer or string');
}

/**
 * Decode bytes as text, honoring UTF-8 / UTF-16LE / UTF-16BE byte order marks.
 * Without a BOM the bytes are read as UTF-8. A string is returned as is,
 * minus a leading BOM character.
 * @param {Buffer|Uint8Array|ArrayBuffer|string} buf
 * @returns {string}
 */
export function decodeText(buf) {
  if (typeof buf === 'string') return buf.charCodeAt(0) === 0xfeff ? buf.slice(1) : buf;
  buf = toBuffer(buf);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // A truncated file can leave an odd byte; drop it, as the LE branch does.
    const body = buf.subarray(2, buf.length - (buf.length % 2));
    const swapped = Buffer.from(body);
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return buf.toString('utf8');
}

const READ_ERRORS = {
  ENOENT: 'file not found',
  EISDIR: 'it is a directory',
  EACCES: 'permission denied',
  EPERM: 'permission denied',
};

/**
 * Read a text file, BOM-tolerant.
 * @param {string} path
 * @returns {string}
 */
export function readTextFile(path) {
  let buf;
  try {
    buf = readFileSync(path);
  } catch (err) {
    throw new Error(`Cannot read ${path}: ${READ_ERRORS[err.code] ?? err.message}`, { cause: err });
  }
  return decodeText(buf);
}

/**
 * Read and parse a JSON file, BOM-tolerant, naming the file on failure.
 * @param {string} path
 * @returns {any}
 */
export function readJsonFile(path) {
  const text = readTextFile(path);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${err.message}`, { cause: err });
  }
}

/**
 * True for \\host\share, //host/share and the \\?\ and \\.\ device namespaces.
 * On Windows, opening one of these (even a stat) connects over SMB and sends
 * the user's credentials to that host.
 * @param {string} p
 * @returns {boolean}
 */
export function isNetworkPath(p) {
  return /^[\\/]{2}/.test(p);
}

/** True when `path` is `base` or lies in it. Compares names only, so a link in `path` can still lead out. */
function isInside(base, path) {
  const rel = relative(base, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve a file path written in brand.json inside the project root. brand.json
 * is repository content, so an absolute, drive, network or ../ path is refused
 * before anything is opened; a file elsewhere can still be passed explicitly.
 * @param {string} value - the path as written in brand.json
 * @param {string} root - the project root
 * @param {string} field - the brand.json field, for the error (e.g. 'logos.mark')
 * @returns {string} the absolute path
 */
export function resolveBrandPath(value, root, field) {
  const base = resolve(root);
  const refuse = () =>
    new Error(
      `brand.json ${field} ${JSON.stringify(value)} must be a relative path to a file inside the project root ${base}. Pass the file explicitly to use one elsewhere.`,
    );
  // /^[a-z]:/ also catches the drive-relative "C:mark.svg", which isAbsolute misses.
  if (isAbsolute(value) || /^[\\/]/.test(value) || /^[a-z]:/i.test(value)) throw refuse();
  const target = resolve(base, value);
  if (target === base || !isInside(base, target)) throw refuse();
  return target;
}

/**
 * `path` with every link in it followed, and the part that does not exist yet
 * as it is written. Null when a link in it leads nowhere.
 */
function followLinks(path) {
  const missing = [];
  for (let p = resolve(path); ; p = dirname(p)) {
    let found = false;
    try {
      // Sees the link itself, so also one whose target is gone.
      found = lstatSync(p, { throwIfNoEntry: false }) !== undefined;
    } catch (err) {
      if (err.code !== 'ENOTDIR') throw err;
    }
    if (found) {
      // The native resolver also expands short names, but fails on some virtual drives.
      for (const real of [realpathSync.native, realpathSync]) {
        try {
          return join(real(p), ...missing);
        } catch {
          // Try the next one.
        }
      }
      return null;
    }
    if (p === dirname(p)) return resolve(path);
    missing.unshift(basename(p));
  }
}

/**
 * Check a path before writing to it. What lies in the project can come from
 * someone else, as in a pull request, so a link there must not lead a write out
 * of it. Links that stay inside work, and a path outside `base` is the choice of
 * the caller and is not checked.
 * @param {string} path - absolute, or relative to the working directory
 * @param {string} [base] - the project folder
 * @returns {string} the path with its links followed, or `path` itself when it is outside `base`
 * @throws {PreflightError} OUTPUT_OUTSIDE_ROOT
 */
export function resolveOutPath(path, base = process.cwd()) {
  if (!isInside(resolve(base), resolve(path))) return path;
  const real = followLinks(path);
  const top = followLinks(base);
  if (real !== null && top !== null && isInside(top, real)) return real;
  const why = real === null
    ? 'a link in it leads nowhere. Remove the link'
    : `a link in it leads out of ${resolve(base)}, to ${real}. To write there, give that path instead of the link`;
  throw new PreflightError(`${path} was not written: ${why}.`, { code: 'OUTPUT_OUTSIDE_ROOT' });
}

/**
 * Fill a new file next to `path` and rename it over the old one, so that a
 * crash or a full disk leaves the old one as it was.
 * @param {string} path
 * @param {string} base - see resolveOutPath
 * @param {(file: string, isNew: boolean, mode?: number) => void} fill - writes the whole content to `file`
 */
function replaceFile(path, base, fill) {
  const target = resolveOutPath(path, base);
  mkdirSync(dirname(target), { recursive: true });
  const file = followLinks(target);
  const old = file && statSync(file, { throwIfNoEntry: false });
  // A device or pipe such as /dev/stdout cannot be replaced. A dangling
  // link is allowed only for a destination explicitly outside the project.
  if (file === null || (old && !old.isFile())) {
    fill(target, false);
    return;
  }
  // Renaming needs no right to the old file, but writing to it always did.
  if (old) accessSync(file, constants.W_OK);
  const temp = join(dirname(file), `.${randomBytes(8).toString('hex')}.tmp`);
  let filled = false;
  try {
    fill(temp, true, old ? 0o600 : undefined);
    filled = true;
    if (old) {
      const { uid, gid } = statSync(temp);
      if (uid !== old.uid || gid !== old.gid) chownSync(temp, old.uid, old.gid);
      chmodSync(temp, old.mode & 0o777);
    }
    renameSync(temp, file);
  } catch (err) {
    // A collision belongs to another writer. Never retry by truncating the
    // destination, which could also be a hard link to someone else's file.
    if (filled || err.code !== 'EEXIST') rmSync(temp, { force: true });
    throw err;
  }
}

/**
 * Replace an ordinary file in one rename and create its folder if needed.
 * @param {string} path - absolute, or relative to the working directory
 * @param {string|Buffer} data
 * @param {string} [base] - the project folder, see resolveOutPath
 * @throws {PreflightError} OUTPUT_OUTSIDE_ROOT
 */
export function writeFileAtomic(path, data, base = process.cwd()) {
  replaceFile(path, base, (file, isNew, mode) => writeFileSync(file, data, { flag: isNew ? 'wx' : 'w', mode }));
}

/**
 * writeFileAtomic for content that is a file already, which may be too large to read.
 * @param {string} from
 * @param {string} path
 * @param {string} [base]
 */
export function copyFileAtomic(from, path, base = process.cwd()) {
  replaceFile(path, base, (file, isNew) => copyFileSync(from, file, isNew ? constants.COPYFILE_EXCL : 0));
}
