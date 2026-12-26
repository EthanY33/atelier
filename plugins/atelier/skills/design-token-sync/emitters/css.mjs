/**
 * CSS custom-properties emitter for design-token-sync.
 * Pure function, no I/O.
 */
import {
  GENERATED_BY, cssIdent, durationEntries, easingEntries, fontEntries, paletteEntries, radiusEntries,
} from './shared.mjs';

/**
 * Emit a stylesheet with one `:root` rule of custom properties:
 * `--color-<key>` per palette entry, `--font-<key>` per typography entry, then
 * `--duration-<key>`, `--easing-<key>` and `--radius-<key>` per motion.duration,
 * motion.easing and surfaces.radius entry.
 *
 * Font values are emitted as CSS font-family lists: family names are quoted
 * and escaped, generic families (serif, monospace, system-ui, ...) stay bare,
 * so `Silkscreen, 'Courier New', monospace` becomes
 * `"Silkscreen", "Courier New", monospace`. Palette values must be CSS colors,
 * and durations and radii a number with a unit; anything that could end the
 * declaration throws. An easing that easingEntries skips is left out.
 *
 * @param {object} cfg - Brand config (palette, typography, motion, surfaces).
 * @returns {string} CSS file content.
 */
export function emitCss(cfg) {
  const lines = [`/* ${GENERATED_BY} */`, ':root {'];

  for (const [key, value] of paletteEntries(cfg)) {
    lines.push(`  --color-${cssIdent(key)}: ${value};`);
  }
  for (const font of fontEntries(cfg)) {
    lines.push(`  --font-${cssIdent(font.key)}: ${font.css};`);
  }
  for (const [key, value] of durationEntries(cfg)) {
    lines.push(`  --duration-${cssIdent(key)}: ${value};`);
  }
  for (const [key, value] of easingEntries(cfg).entries) {
    lines.push(`  --easing-${cssIdent(key)}: ${value};`);
  }
  for (const [key, value] of radiusEntries(cfg)) {
    lines.push(`  --radius-${cssIdent(key)}: ${value};`);
  }

  lines.push('}', '');
  return lines.join('\n');
}
