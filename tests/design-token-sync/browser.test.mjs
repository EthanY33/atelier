/**
 * Checks the generated CSS and Tailwind font lists in a real browser: the
 * values must be valid font-family lists (not one quoted string), a hostile
 * typography or easing value must stay inside the :root rule, and every
 * duration, easing and radius must be valid for the property it is meant for.
 * Skips when Playwright's Chromium is not installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchChromium, PreflightError } from '../../plugins/atelier/lib/preflight.mjs';
import { emitCss } from '../../plugins/atelier/skills/design-token-sync/emitters/css.mjs';
import { emitTailwind } from '../../plugins/atelier/skills/design-token-sync/emitters/tailwind.mjs';

let browser;
let page;
let skipReason = '';

beforeAll(async () => {
  try {
    browser = await launchChromium();
    page = await browser.newPage();
  } catch (err) {
    if (!(err instanceof PreflightError)) throw err;
    skipReason = err.message;
  }
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

describe('generated fonts in Chromium', () => {
  it('--font-* values resolve to the listed families', async (ctx) => {
    if (!browser) ctx.skip(skipReason);
    const css = emitCss({
      palette: { bg: '#110f1b' },
      typography: {
        body: "Silkscreen, 'Courier New', monospace",
        display: '"Geist", system-ui, sans-serif',
        mono: 'monospace',
      },
    });
    await page.setContent(`<style>${css}</style>
      <p id="body" style="font-family: var(--font-body)">x</p>
      <p id="display" style="font-family: var(--font-display)">x</p>
      <p id="mono" style="font-family: var(--font-mono)">x</p>`);
    const computed = await page.evaluate(() => Object.fromEntries(
      ['body', 'display', 'mono'].map((id) => [id, getComputedStyle(document.getElementById(id)).fontFamily]),
    ));
    expect(computed).toEqual({
      body: 'Silkscreen, "Courier New", monospace',
      display: 'Geist, system-ui, sans-serif',
      mono: 'monospace',
    });
  });

  it('a hostile typography value stays inside one :root rule', async (ctx) => {
    if (!browser) ctx.skip(skipReason);
    const css = emitCss({ palette: { bg: '#000' }, typography: { body: 'Inter"; } body { display: none } :root { --x: "' } });
    const rules = await page.evaluate((text) => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(text);
      return [...sheet.cssRules].map((r) => r.selectorText);
    }, css);
    expect(rules).toEqual([':root']);
  });

  it('Tailwind fontFamily arrays join into valid font-family values', async (ctx) => {
    if (!browser) ctx.skip(skipReason);
    const src = emitTailwind({
      palette: { bg: '#000' },
      typography: { display: 'Press Start 2P', body: 'Source Sans 3', mono: "JetBrains Mono, 'Courier New'" },
    });
    const { fontFamily } = (await import(`data:text/javascript,${encodeURIComponent(src)}`)).default.theme.extend;
    // Tailwind writes `font-family: ${list.join(', ')}`.
    const values = Object.values(fontFamily).map((list) => list.join(', '));
    const supported = await page.evaluate((vals) => vals.map((v) => CSS.supports('font-family', v)), values);
    expect(supported).toEqual(values.map(() => true));
    // The unquoted form the old emitter produced is rejected, so this check has teeth.
    expect(await page.evaluate(() => CSS.supports('font-family', 'Press Start 2P, sans-serif'))).toBe(false);
  });

  // macOS resolves -apple-system and BlinkMacSystemFont, so only other platforms
  // show what happens when the vendor keywords are skipped.
  it.skipIf(process.platform === 'darwin')('Tailwind stacks led by vendor keywords still end in their generic', async (ctx) => {
    if (!browser) ctx.skip(skipReason);
    const src = emitTailwind({
      palette: { bg: '#000' },
      typography: { body: '-apple-system, BlinkMacSystemFont, "Missing Font XYZ"', mono: '-apple-system, "Missing Mono XYZ"' },
    });
    const { fontFamily } = (await import(`data:text/javascript,${encodeURIComponent(src)}`)).default.theme.extend;
    const widths = await page.evaluate((stacks) => stacks.map((stack) => {
      const span = document.createElement('span');
      span.style.cssText = 'font-size: 20px; white-space: nowrap';
      span.style.fontFamily = stack;
      span.textContent = 'mmmmmmmmmmiiiiiiiiii';
      document.body.append(span);
      const w = span.getBoundingClientRect().width;
      span.remove();
      return w;
    }), [fontFamily.body.join(', '), fontFamily.mono.join(', '), 'sans-serif', 'monospace', '-apple-system, "Missing Mono XYZ"']);
    const [body, mono, sans, monospace, oldMono] = widths;
    expect(body).toBe(sans);
    expect(mono).toBe(monospace);
    // Without the appended generic the stack falls through to the browser default, so this check has teeth.
    expect(oldMono).not.toBe(monospace);
  });
});

describe('generated durations, easings and radii in Chromium', () => {
  it('every value is valid for its property, and a hostile easing is not there', async (ctx) => {
    if (!browser) ctx.skip(skipReason);
    const duration = { none: '0ms', fast: '120ms', slow: '0.4s' };
    const easing = {
      linear: 'linear', ease: 'ease', in: 'ease-in', out: 'ease-out', 'in-out': 'ease-in-out', start: 'step-start', end: 'step-end',
      standard: 'cubic-bezier(0.2, 0, 0, 1)', back: 'cubic-bezier(.34,1.56,.64,1)', dip: 'cubic-bezier(0.5, -0.5, 1, 1)',
      steps: 'steps(4, jump-end)', bounce: 'linear(0, 0.25 25% 75%, 1)',
    };
    const radius = { square: '0px', card: '12px', sm: '0.25rem', bubble: '1.5em', pill: '50%' };
    const css = emitCss({
      motion: { duration, easing: { bad: 'ease; } body { display: none } :root { --x: 1', ...easing } }, surfaces: { radius },
    });
    const { selectors, supported } = await page.evaluate((text) => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(text);
      const { style } = sheet.cssRules[0];
      const property = { duration: 'transition-duration', easing: 'transition-timing-function', radius: 'border-radius' };
      return {
        selectors: [...sheet.cssRules].map((r) => r.selectorText),
        supported: [...style].map((name) => [name, CSS.supports(property[name.split('-')[2]], style.getPropertyValue(name))]),
      };
    }, css);
    expect(selectors).toEqual([':root']);
    const names = (group, tokens) => Object.keys(tokens).map((key) => `--${group}-${key}`);
    expect(supported).toEqual([...names('duration', duration), ...names('easing', easing), ...names('radius', radius)].map((name) => [name, true]));
    // CSS.supports says no to a word that is not an easing, so this check has teeth.
    expect(await page.evaluate(() => CSS.supports('transition-timing-function', 'springy'))).toBe(false);
  });
});
