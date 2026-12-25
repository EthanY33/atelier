/**
 * Tailwind 4 theme emitter for design-token-sync.
 * Pure function, no I/O.
 */
import {
  GENERATED_BY, cssIdent, durationEntries, easingEntries, fontEntries, paletteEntries, radiusEntries, tailwindFamilies,
} from './shared.mjs';

/**
 * Emit a stylesheet with one `@theme` block, the way Tailwind 4 reads a theme:
 * `--color-<key>` per palette entry, `--font-<key>` per typography entry, then
 * `--radius-<key>`, `--ease-<key>` and `--transition-duration-<key>` per
 * surfaces.radius, motion.easing and motion.duration entry. Those prefixes are
 * Tailwind's: they make the `bg-<key>`, `font-<key>`, `rounded-<key>`,
 * `ease-<key>` and `duration-<key>` utilities, which read the variable, so
 * changing it in the page changes them all.
 *
 * Keys and values are escaped and checked as in emitCss, and font stacks end in
 * a generic family as in emitTailwind.
 *
 * @param {object} cfg - Brand config (palette, typography, motion, surfaces).
 * @returns {string} CSS file content.
 */
export function emitTailwindTheme(cfg) {
  const lines = [`/* ${GENERATED_BY} */`, '@theme {'];
  const add = (namespace, entries) => {
    for (const [key, value] of entries) lines.push(`  --${namespace}-${cssIdent(key)}: ${value};`);
  };

  add('color', paletteEntries(cfg));
  add('font', fontEntries(cfg).map((font) => [font.key, tailwindFamilies(font).join(', ')]));
  add('radius', radiusEntries(cfg));
  add('ease', easingEntries(cfg).entries);
  add('transition-duration', durationEntries(cfg));

  lines.push('}', '');
  return lines.join('\n');
}
