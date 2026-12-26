import * as fs from 'node:fs';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileAtomic, resolveOutPath, writeFileAtomic } from '../../plugins/atelier/lib/io.mjs';
import { PreflightError } from '../../plugins/atelier/lib/preflight.mjs';
import { saveBrand } from '../../plugins/atelier/skills/brand-memory/index.mjs';
import { isWin, makeTmp, touch } from './helpers.mjs';

// The real functions, with a handle on each to make it fail.
vi.mock('node:fs', async (original) => {
  const real = await original();
  return { ...real, writeFileSync: vi.fn(real.writeFileSync), copyFileSync: vi.fn(real.copyFileSync), renameSync: vi.fn(real.renameSync) };
});

let tmp;
let project;
let cleanup;
beforeEach(() => {
  ({ dir: tmp, cleanup } = makeTmp('io-write'));
  tmp = fs.realpathSync.native(tmp);
  project = join(tmp, 'project');
  mkdirSync(join(tmp, 'elsewhere'));
  mkdirSync(project);
});
afterEach(() => {
  vi.mocked(fs.writeFileSync).mockReset();
  vi.mocked(fs.copyFileSync).mockReset();
  vi.mocked(fs.renameSync).mockReset();
  cleanup();
});

const linkFolder = (target, path) => symlinkSync(target, path, 'junction');
/** Links a file, or returns false where Windows needs a right for it. */
function linkFile(target, path) {
  try {
    symlinkSync(target, path, 'file');
    return true;
  } catch (err) {
    if (err.code !== 'EPERM') throw err;
    return false;
  }
}
const fail = (code) => () => { throw Object.assign(new Error(`${code}: simulated`), { code }); };
const refusal = (path, base) => {
  try {
    resolveOutPath(path, base);
  } catch (err) {
    return err;
  }
  return null;
};

describe('resolveOutPath', () => {
  it('returns a path in the project, also one that does not exist yet', () => {
    expect(resolveOutPath(join(project, 'out', 'a.txt'), project)).toBe(join(project, 'out', 'a.txt'));
    expect(resolveOutPath(project, project)).toBe(project);
  });

  it('refuses a folder link that leads out of the project, and says where to', () => {
    linkFolder(join(tmp, 'elsewhere'), join(project, 'out'));
    const err = refusal(join(project, 'out', 'sub', 'a.txt'), project);
    expect(err).toBeInstanceOf(PreflightError);
    expect(err.code).toBe('OUTPUT_OUTSIDE_ROOT');
    expect(err.message).toContain(join(project, 'out', 'sub', 'a.txt'));
    expect(err.message).toContain(join(tmp, 'elsewhere', 'sub', 'a.txt'));
    expect(err.message).not.toContain('\n');
  });

  it('is not fooled by a folder whose name starts like the project', () => {
    mkdirSync(`${project}-2`);
    linkFolder(`${project}-2`, join(project, 'out'));
    expect(refusal(join(project, 'out', 'a.txt'), project)?.code).toBe('OUTPUT_OUTSIDE_ROOT');
  });

  it('follows a link that stays in the project', () => {
    mkdirSync(join(project, 'real'));
    linkFolder(join(project, 'real'), join(project, 'out'));
    expect(resolveOutPath(join(project, 'out', 'a.txt'), project)).toBe(join(project, 'real', 'a.txt'));
  });

  it('refuses a link whose target is gone', () => {
    mkdirSync(join(tmp, 'gone'));
    linkFolder(join(tmp, 'gone'), join(project, 'out'));
    rmSync(join(tmp, 'gone'), { recursive: true });
    const err = refusal(join(project, 'out', 'a.txt'), project);
    expect(err?.code).toBe('OUTPUT_OUTSIDE_ROOT');
    expect(err.message).toContain('leads nowhere');
  });

  it('refuses a linked file, existing or not', ({ skip }) => {
    writeFileSync(join(tmp, 'elsewhere', 'secret.txt'), 'secret');
    if (!linkFile(join(tmp, 'elsewhere', 'secret.txt'), join(project, 'a.txt'))) skip();
    linkFile(join(tmp, 'elsewhere', 'new.txt'), join(project, 'b.txt'));
    expect(refusal(join(project, 'a.txt'), project)?.code).toBe('OUTPUT_OUTSIDE_ROOT');
    expect(refusal(join(project, 'b.txt'), project)?.code).toBe('OUTPUT_OUTSIDE_ROOT');
  });

  it('returns a path outside the project as it is given, links and all', () => {
    linkFolder(join(tmp, 'elsewhere'), join(tmp, 'link'));
    expect(resolveOutPath(join(tmp, 'link', 'a.txt'), project)).toBe(join(tmp, 'link', 'a.txt'));
    expect(resolveOutPath(join(project, '..', 'link', 'a.txt'), project)).toBe(join(tmp, 'link', 'a.txt'));
  });

  it('accepts a project folder that is itself reached through a link', () => {
    linkFolder(project, join(tmp, 'link'));
    expect(resolveOutPath(join(tmp, 'link', 'out', 'a.txt'), join(tmp, 'link'))).toBe(join(project, 'out', 'a.txt'));
  });

  it('accepts a project folder that does not exist yet', () => {
    expect(resolveOutPath(join(tmp, 'new', 'a.txt'), join(tmp, 'new'))).toBe(join(tmp, 'new', 'a.txt'));
  });
});

describe('writeFileAtomic', () => {
  it('makes the folder, writes text and bytes, and leaves no other file', () => {
    writeFileAtomic(join(project, 'out', 'a.txt'), 'caf\u00e9', project);
    writeFileAtomic(join(project, 'out', 'b.bin'), Buffer.from([0, 255]), project);
    writeFileAtomic(join(project, 'out', 'a.txt'), 'second', project);
    expect(readdirSync(join(project, 'out')).sort()).toEqual(['a.txt', 'b.bin']);
    expect(readFileSync(join(project, 'out', 'a.txt'), 'utf8')).toBe('second');
    expect([...readFileSync(join(project, 'out', 'b.bin'))]).toEqual([0, 255]);
  });

  it('writes nothing through a link that leads out of the project, not even a folder', () => {
    linkFolder(join(tmp, 'elsewhere'), join(project, 'out'));
    expect(() => writeFileAtomic(join(project, 'out', 'sub', 'a.txt'), 'x', project)).toThrow(PreflightError);
    expect(readdirSync(join(tmp, 'elsewhere'))).toEqual([]);
  });

  it('writes through a link that stays in the project, and keeps the link', ({ skip }) => {
    mkdirSync(join(project, 'real'));
    linkFolder(join(project, 'real'), join(project, 'out'));
    writeFileAtomic(join(project, 'out', 'a.txt'), 'x', project);
    expect(readFileSync(join(project, 'real', 'a.txt'), 'utf8')).toBe('x');
    expect(lstatSync(join(project, 'out')).isSymbolicLink()).toBe(true);

    if (!linkFile(join(project, 'real', 'a.txt'), join(project, 'b.txt'))) skip();
    writeFileAtomic(join(project, 'b.txt'), 'y', project);
    expect(readFileSync(join(project, 'real', 'a.txt'), 'utf8')).toBe('y');
    expect(lstatSync(join(project, 'b.txt')).isSymbolicLink()).toBe(true);
  });

  it('writes through a link of the caller outside the project, also to a new file', ({ skip }) => {
    writeFileSync(join(tmp, 'elsewhere', 'a.txt'), 'old');
    if (!linkFile(join(tmp, 'elsewhere', 'a.txt'), join(tmp, 'a.txt'))) skip();
    linkFile(join(tmp, 'elsewhere', 'new.txt'), join(tmp, 'b.txt'));
    writeFileAtomic(join(tmp, 'a.txt'), 'x', project);
    writeFileAtomic(join(tmp, 'b.txt'), 'y', project);
    expect(readFileSync(join(tmp, 'elsewhere', 'a.txt'), 'utf8')).toBe('x');
    expect(readFileSync(join(tmp, 'elsewhere', 'new.txt'), 'utf8')).toBe('y');
    expect(lstatSync(join(tmp, 'a.txt')).isSymbolicLink()).toBe(true);
  });

  it('replaces only the requested name of a hard-linked file', () => {
    writeFileSync(join(project, 'a.txt'), 'old');
    const other = join(tmp, 'elsewhere', 'b.txt');
    linkSync(join(project, 'a.txt'), other);
    writeFileAtomic(join(project, 'a.txt'), 'new', project);
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('new');
    expect(readFileSync(other, 'utf8')).toBe('old');
  });

  it('keeps the previous brand file byte for byte if a save runs out of space', () => {
    const cfg = { brand: { studio: 'First' }, palette: { bg: '#110f1b' }, typography: { body: 'Inter' } };
    saveBrand(project, cfg);
    const path = join(project, '.atelier', 'brand.json');
    const before = readFileSync(path);
    vi.mocked(writeFileSync).mockImplementationOnce((file) => {
      fs.closeSync(fs.openSync(file, 'wx'));
      fail('ENOSPC')();
    });
    expect(() => saveBrand(project, { ...cfg, brand: { studio: 'Second' } })).toThrow(/ENOSPC/);
    expect(readFileSync(path)).toEqual(before);
    expect(readdirSync(join(project, '.atelier'))).toEqual(['brand.json']);
  });

  it('leaves an existing file alone if the temporary name is taken', () => {
    let taken;
    vi.mocked(writeFileSync).mockImplementationOnce((file) => {
      taken = file;
      writeFileSync(taken, 'someone else');
      fail('EEXIST')();
    });
    expect(() => writeFileAtomic(join(project, 'a.txt'), 'new', project)).toThrow('EEXIST');
    expect(readFileSync(taken, 'utf8')).toBe('someone else');
  });

  it.each(['ENOSPC', 'EIO'])('leaves the old file as it was when the new one cannot be written (%s)', (code) => {
    const file = touch(join(project, 'a.txt'), 'old');
    const { writeFileSync: write } = vi.mocked(fs);
    write.mockImplementationOnce((path, data, options) => {
      expect(options.flag).toBe('wx');
      fs.closeSync(fs.openSync(path, 'wx')); // the part that did fit
      fail(code)();
    });
    expect(() => writeFileAtomic(file, 'new', project)).toThrow(code);
    expect(readFileSync(file, 'utf8')).toBe('old');
    expect(readdirSync(project)).toEqual(['a.txt']);
  });

  it.each(['EPERM', 'EACCES', 'EBUSY', 'EXDEV'])('keeps the old file when it cannot be replaced (%s)', (code) => {
    const file = touch(join(project, 'a.txt'), 'old, and longer than the new text');
    vi.mocked(renameSync).mockImplementationOnce(fail(code));
    expect(() => writeFileAtomic(file, 'new', project)).toThrow(code);
    expect(readFileSync(file, 'utf8')).toBe('old, and longer than the new text');
    expect(readdirSync(project)).toEqual(['a.txt']);
  });

  it('keeps the old file when the folder takes no new file', () => {
    const file = touch(join(project, 'a.txt'), 'old');
    vi.mocked(writeFileSync).mockImplementationOnce(fail('EACCES'));
    expect(() => writeFileAtomic(file, 'new', project)).toThrow('EACCES');
    expect(readFileSync(file, 'utf8')).toBe('old');
  });

  it('refuses a read-only file, as a plain write does', ({ skip }) => {
    if (process.getuid?.() === 0) skip();
    const file = touch(join(project, 'a.txt'), 'old');
    chmodSync(file, 0o444);
    try {
      expect(() => writeFileAtomic(file, 'new', project)).toThrow(/EACCES|EPERM/);
      expect(readFileSync(file, 'utf8')).toBe('old');
      expect(readdirSync(project)).toEqual(['a.txt']);
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it.skipIf(isWin)('keeps the permissions of the old file', () => {
    const file = touch(join(project, 'a.txt'), 'old');
    chmodSync(file, 0o600);
    writeFileAtomic(file, 'new', project);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('says so when the path is a folder', () => {
    mkdirSync(join(project, 'a.txt'));
    expect(() => writeFileAtomic(join(project, 'a.txt'), 'x', project)).toThrow(/EISDIR|EPERM/);
    expect(readdirSync(project)).toEqual(['a.txt']);
  });
});

describe('copyFileAtomic', () => {
  it('replaces the file and leaves the source', () => {
    const from = touch(join(tmp, 'new.bin'), 'new');
    const to = touch(join(project, 'a.bin'), 'old');
    copyFileAtomic(from, to, project);
    expect(readFileSync(to, 'utf8')).toBe('new');
    expect(existsSync(from)).toBe(true);
    expect(readdirSync(project)).toEqual(['a.bin']);
  });

  it('leaves the old file as it was when the disk is full', () => {
    const from = touch(join(tmp, 'new.bin'), 'new');
    const to = touch(join(project, 'a.bin'), 'old');
    vi.mocked(fs.copyFileSync).mockImplementationOnce(fail('ENOSPC'));
    expect(() => copyFileAtomic(from, to, project)).toThrow('ENOSPC');
    expect(readFileSync(to, 'utf8')).toBe('old');
    expect(readdirSync(project)).toEqual(['a.bin']);
  });
});
