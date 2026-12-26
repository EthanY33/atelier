import { describe, it, expect } from 'vitest';
import {
  cssColor,
  cssIdent,
  cssString,
  durationEntries,
  easingEntries,
  exportNames,
  fontEntries,
  hexToRgba,
  isCssGeneric,
  isSafeIdentifier,
  jsString,
  parseFontFamilies,
  propKey,
  radiusEntries,
} from '../../plugins/atelier/skills/design-token-sync/emitters/shared.mjs';

describe('parseFontFamilies', () => {
  it('splits on top-level commas only', () => {
    expect(parseFontFamilies(`"A, B", 'C', D E, serif`)).toEqual([
      { name: 'A, B', generic: false },
      { name: 'C', generic: false },
      { name: 'D E', generic: false },
      { name: 'serif', generic: true },
    ]);
  });

  it('recognizes generics case-insensitively, only when unquoted', () => {
    expect(parseFontFamilies('Monospace, "monospace", -apple-system, BlinkMacSystemFont, ui-rounded')).toEqual([
      { name: 'Monospace', generic: true },
      { name: 'monospace', generic: false },
      { name: '-apple-system', generic: true },
      { name: 'BlinkMacSystemFont', generic: true },
      { name: 'ui-rounded', generic: true },
    ]);
  });

  it('collapses whitespace in unquoted names and keeps quoted names verbatim', () => {
    expect(parseFontFamilies('  Courier \t  New ,"  Spaced  " ')).toEqual([
      { name: 'Courier New', generic: false },
      { name: '  Spaced  ', generic: false },
    ]);
  });

  it('decodes CSS escapes inside quoted names', () => {
    expect(parseFontFamilies(String.raw`"A\"B", 'C\'D', "\41 x", "line\
break", "\0"`).map((f) => f.name)).toEqual(['A"B', "C'D", 'Ax', 'linebreak', '\uFFFD']);
  });

  it('closes a quote left open at the end, and treats stray quotes literally', () => {
    expect(parseFontFamilies('"Geist').map((f) => f.name)).toEqual(['Geist']);
    expect(parseFontFamilies('Foo "Bar"').map((f) => f.name)).toEqual(['Foo "Bar"']);
  });

  it('isCssGeneric is true for bare CSS generics, not vendor keywords or quoted names', () => {
    const flags = parseFontFamilies('serif, Monospace, system-ui, ui-rounded, -apple-system, BlinkMacSystemFont, "sans-serif", Inter')
      .map((f) => [f.name, isCssGeneric(f)]);
    expect(flags).toEqual([
      ['serif', true],
      ['Monospace', true],
      ['system-ui', true],
      ['ui-rounded', true],
      ['-apple-system', false],
      ['BlinkMacSystemFont', false],
      ['sans-serif', false],
      ['Inter', false],
    ]);
  });

  it('drops empty entries and empty quoted names', () => {
    expect(parseFontFamilies(', "", X,,')).toEqual([{ name: 'X', generic: false }]);
    expect(parseFontFamilies(undefined)).toEqual([]);
  });
});

describe('fontEntries', () => {
  it('orders display, body, mono first, then other keys', () => {
    const entries = fontEntries({ typography: { heading: 'H', mono: 'M', body: 'B' } });
    expect(entries.map((e) => e.key)).toEqual(['body', 'mono', 'heading']);
    expect(entries[0].css).toBe('"B"');
  });
});

describe('durationEntries, easingEntries and radiusEntries', () => {
  const easings = (easing) => easingEntries({ motion: { easing } });

  it('return every entry in file order', () => {
    const cfg = {
      motion: { duration: { slow: '0.4s', fast: '120ms' }, easing: { out: 'ease-out', in: 'ease-in' } },
      surfaces: { radius: { pill: '50%', card: '0.75rem', sm: '4px', bubble: '1.25em' } },
    };
    expect(durationEntries(cfg)).toEqual([['slow', '0.4s'], ['fast', '120ms']]);
    expect(easingEntries(cfg)).toEqual({ entries: [['out', 'ease-out'], ['in', 'ease-in']], skipped: [] });
    expect(radiusEntries(cfg)).toEqual([['pill', '50%'], ['card', '0.75rem'], ['sm', '4px'], ['bubble', '1.25em']]);
  });

  it('are empty for a config without those fields', () => {
    for (const cfg of [undefined, {}, { motion: {}, surfaces: {} }, { surfaces: { elevation: { card: 2 }, zIndexMax: 10 } }]) {
      expect(durationEntries(cfg)).toEqual([]);
      expect(easingEntries(cfg)).toEqual({ entries: [], skipped: [] });
      expect(radiusEntries(cfg)).toEqual([]);
    }
  });

  it('a duration or radius that is not a number with a unit throws a TypeError naming the field', () => {
    for (const bad of ['fast', '200', '-5ms', '.2s', '200 ms', '200ms;', '200ms\n', '', 200, null, ['200ms']]) {
      const run = () => durationEntries({ motion: { duration: { ok: '1ms', bad } } });
      expect(run, JSON.stringify(bad)).toThrow(TypeError);
      expect(run, JSON.stringify(bad)).toThrow(/^motion\.duration\.bad must be a duration/);
    }
    for (const bad of ['small', '4', '-4px', '.5rem', '4 px', '4vw', '4px; }', '4px\n', '', 4, null, ['4px']]) {
      const run = () => radiusEntries({ surfaces: { radius: { ok: '4px', bad } } });
      expect(run, JSON.stringify(bad)).toThrow(TypeError);
      expect(run, JSON.stringify(bad)).toThrow(/^surfaces\.radius\.bad must be a length/);
    }
  });

  it('easingEntries keeps the CSS easing keywords and functions, trimmed', () => {
    const good = [
      'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end', 'Ease-Out',
      'cubic-bezier(0.2, 0, 0, 1)', 'cubic-bezier(.34,1.56,.64,1)', 'cubic-bezier(0.5, -0.5, 1e0, +2)',
      'steps(3)', 'steps(4, jump-end)', 'linear(0, 0.25 25% 75%, 1)',
    ];
    expect(easings(good)).toEqual({ entries: good.map((v, i) => [String(i), v]), skipped: [] });
    expect(easings({ out: '  ease-out\n' }).entries).toEqual([['out', 'ease-out']]);
  });

  it('easingEntries skips anything else, in order and unchanged, and never throws', () => {
    const bad = [
      'springy', 'ease ease', 'ease; } body { display: none } :root { --x: 1', 'ease/**/', 'ease</style>',
      'cubic-bezier(0.2, 0, 0, 1', 'cubic-bezier(0.2, 0, 0, 1))', 'cubic-bezier(0, 0, 1, 1); }', 'cubic-bezier()',
      'cubic-bezier (0, 0, 1, 1)', 'steps(var(--n))', 'linear(url(x))', "linear('0')", 'linear(0,\n1)', 'linear\\28 0, 1)',
      'var(--x)', 'inherit', '', '   ', 42, null, ['ease'], {},
    ];
    expect(easings(bad)).toEqual({ entries: [], skipped: bad.map((v, i) => [String(i), v]) });
    expect(easings({ bad: 'springy', out: 'ease-out' })).toEqual({ entries: [['out', 'ease-out']], skipped: [['bad', 'springy']] });
  });
});

describe('string and identifier serializers', () => {
  it('cssString escapes quotes, backslashes, controls and <', () => {
    expect(cssString('a"b\\c\n<\u0000')).toBe('"a\\"b\\\\c\\a \\3c \uFFFD"');
  });

  it('cssIdent escapes non-identifier characters', () => {
    expect(cssIdent('ok-_9\u00E9')).toBe('ok-_9\u00E9');
    expect(cssIdent('a:b\u0000')).toBe('a\\3a b\uFFFD');
  });

  it('jsString round-trips through eval for hostile input', () => {
    for (const s of [`'`, `"`, `\\`, `\\"`, `\\'`, `</script>`, '\u2028\n\r\t', '\ud800', 'plain']) {
      // eslint-disable-next-line no-eval
      expect((0, eval)(jsString(s))).toBe(s);
    }
    expect(jsString('</script>')).not.toContain('<');
  });

  it('propKey quotes non-identifiers and guards __proto__', () => {
    expect(propKey('bg')).toBe('bg');
    expect(propKey('default')).toBe('default');
    expect(propKey('brand-500')).toBe("'brand-500'");
    expect(propKey('__proto__')).toBe("['__proto__']");
    expect(propKey('__proto__', { ts: true })).toBe("'__proto__'");
  });

  it('isSafeIdentifier rejects reserved words and strict-mode bindings', () => {
    for (const bad of ['default', 'class', 'let', 'yield', 'await', 'eval', 'arguments', 'enum', 'brand-500', '9a', '']) {
      expect(isSafeIdentifier(bad)).toBe(false);
    }
    expect(isSafeIdentifier('bg')).toBe(true);
    expect(isSafeIdentifier('$x_1')).toBe(true);
  });

  it('exportNames prefers exact names, then derives unique camelCase names', () => {
    const names = exportNames(['brand-primary', 'brandPrimary', 'x--y', '---', 'delete', 'colors'], ['colors']);
    expect([...names.entries()]).toEqual([
      ['brand-primary', 'brandPrimary_'],
      ['brandPrimary', 'brandPrimary'],
      ['x--y', 'xY'],
      ['---', '_'],
      ['delete', 'delete_'],
      ['colors', 'colors_'],
    ]);
  });
});

describe('cssColor and hexToRgba', () => {
  it('cssColor trims and accepts balanced color functions', () => {
    expect(cssColor(' #fff ', 'p')).toBe('#fff');
    expect(cssColor('color-mix(in srgb, red 50%, var(--x))', 'p')).toBe('color-mix(in srgb, red 50%, var(--x))');
    expect(() => cssColor('a)b(', 'p')).toThrow(TypeError);
    expect(() => cssColor('#fff;', 'p')).toThrow(/p must be a CSS color/);
  });

  it('hexToRgba returns null for non-hex input', () => {
    expect(hexToRgba('red')).toBeNull();
    expect(hexToRgba('#12345')).toBeNull();
    expect(hexToRgba('#000000')).toEqual({ r: 0, g: 0, b: 0, a: 1 });
  });
});
