/**
 * No skill writes out of the project through a link that lies in it. Each CLI
 * runs in a project of its own, because the check starts from the working
 * directory, and stops before it needs Chromium or ffmpeg.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sharp } from './helpers/plugin-deps.mjs';
import { makeTmp, pluginRoot, runNode } from './lib/helpers.mjs';

const BRAND = JSON.stringify({ brand: { studio: 'Test' }, palette: { bg: '#110f1b' }, typography: { body: 'Inter' } });
let photo;
let tmp;
let project;
let elsewhere;
let cleanup;

beforeAll(async () => {
  photo = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).png().toBuffer();
});
beforeEach(() => {
  ({ dir: tmp, cleanup } = makeTmp('links'));
  tmp = realpathSync.native(tmp);
  project = join(tmp, 'project');
  elsewhere = join(tmp, 'elsewhere');
  mkdirSync(elsewhere);
  mkdirSync(join(project, '.atelier'), { recursive: true });
  writeFileSync(join(project, '.atelier', 'brand.json'), BRAND);
  writeFileSync(join(project, 'page.html'), '<!doctype html><html lang="en"><head><title>t</title></head><body><p>Text</p></body></html>');
  writeFileSync(join(project, 'mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>');
  writeFileSync(join(project, 'photo.png'), photo);
});
afterEach(() => cleanup());

const run = (skill, args) => runNode([join(pluginRoot, 'skills', skill, 'index.mjs'), ...args], { cwd: project });

/** One line on stderr, exit code 2. */
function expectRefusal(r, path) {
  expect(r.stderr).toMatch(/^atelier: [^\n]*\n$/);
  expect(r.stderr).toContain(path);
  expect(r.stderr).toContain(elsewhere);
  expect(r.stdout).toBe('');
  expect(r.status).toBe(2);
}

describe('an output folder that links out of the project', () => {
  it.each([
    ['accessibility-design-audit', ['page.html', '--out', 'out'], 'a11y-report.md'],
    ['runtime-ux-audit', ['page.html', '--out', 'out'], 'ux-report.md'],
    ['design-token-sync', ['--out', 'out'], 'tokens.css'],
    ['brand-asset-pipeline', ['mark.svg', '--out', 'out'], 'out'],
    ['responsive-image-pipeline', ['photo.png', '--out', 'out', '--alt', 'A photo'], 'out'],
    ['og-card-generator', ['--title', 'Hello', '--out', 'out'], 'index.png'],
    ['html-to-video', ['page.html', 'out/clip.mp4', '1'], 'clip.mp4'],
  ])('%s refuses it and writes nothing', (skill, args, path) => {
    symlinkSync(elsewhere, join(project, 'out'), 'junction');
    expectRefusal(run(skill, args), path);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('brand-memory refuses an .atelier folder that leads out, and leaves the file there', () => {
    writeFileSync(join(elsewhere, 'brand.json'), BRAND);
    mkdirSync(join(project, 'app'));
    symlinkSync(elsewhere, join(project, 'app', '.atelier'), 'junction');
    expectRefusal(run('brand-memory', ['set', 'palette.accent', '#ffffff', '--root', 'app']), 'brand.json');
    expect(readFileSync(join(elsewhere, 'brand.json'), 'utf8')).toBe(BRAND);
    expect(readdirSync(elsewhere)).toEqual(['brand.json']);
  });

  it.each(['accessibility-design-audit', 'runtime-ux-audit'])('%s refuses such a baseline before it writes a report', (skill) => {
    symlinkSync(elsewhere, join(project, 'shared'), 'junction');
    expectRefusal(run(skill, ['page.html', '--out', 'out', '--update-baseline', '--baseline', 'shared/known.json']), 'known.json');
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(existsSync(join(project, 'out'))).toBe(false);
  });

  it('works when the link stays in the project', () => {
    mkdirSync(join(project, 'reports'));
    symlinkSync(join(project, 'reports'), join(project, 'out'), 'junction');
    const r = run('runtime-ux-audit', ['page.html', '--out', 'out']);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain(`Report written to: ${join(project, 'out', 'ux-report.md')}`);
    expect(readdirSync(join(project, 'reports')).sort()).toEqual(['ux-raw.json', 'ux-report.md']);
  });
});

describe('an output file that links out of the project', () => {
  const linkFile = (target, path) => {
    try {
      symlinkSync(target, path, 'file');
      return true;
    } catch (err) {
      if (err.code !== 'EPERM') throw err; // Windows needs a right for it
      return false;
    }
  };

  it.for([
    ['accessibility-design-audit', ['page.html', '--out', 'out'], 'a11y-raw.json'],
    ['runtime-ux-audit', ['page.html', '--out', 'out'], 'ux-raw.json'],
    ['design-token-sync', ['--out', 'out'], 'tokens.js'],
    ['brand-asset-pipeline', ['mark.svg', '--out', 'out'], 'og-cover.png'],
    ['responsive-image-pipeline', ['photo.png', '--out', 'out', '--alt', 'A photo'], 'photo-lqip.txt'],
    ['og-card-generator', ['--title', 'Hello', '--out', 'out'], 'index.png'],
    ['html-to-video', ['page.html', 'out/clip.mp4', '1', '--poster'], 'clip-poster.jpg'],
  ])('%s refuses it, and writes none of the other files either', ([skill, args, file], { skip }) => {
    writeFileSync(join(elsewhere, 'secret.txt'), 'secret');
    mkdirSync(join(project, 'out'));
    if (!linkFile(join(elsewhere, 'secret.txt'), join(project, 'out', file))) skip();
    expectRefusal(run(skill, args), file);
    expect(readFileSync(join(elsewhere, 'secret.txt'), 'utf8')).toBe('secret');
    expect(readdirSync(join(project, 'out'))).toEqual([file]);
  });
});

describe('the code of the skills', () => {
  it('writes output only through lib/io.mjs', () => {
    const files = ['lib', 'skills'].flatMap((dir) => readdirSync(join(pluginRoot, dir), { recursive: true }).map((name) => join(pluginRoot, dir, name)))
      .filter((file) => file.endsWith('.mjs') && file !== join(pluginRoot, 'lib', 'io.mjs'));
    expect(files.length).toBeGreaterThan(50);
    const direct = files.filter((file) => /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|toFile)\(/.test(readFileSync(file, 'utf8')));
    expect(direct).toEqual([]);
  });
});
