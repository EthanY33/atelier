/**
 * Tailwind config emitter for design-token-sync.
 * Pure function, no I/O.
 */
import {
  GENERATED_BY, SLOT_GENERIC, durationEntries, easingEntries, fontEntries, formatFamily, isCssGeneric, jsString,
  paletteEntries, propKey, radiusEntries,
} from './shared.mjs';

/**
 * Emit an ESM Tailwind config (`export default { theme: { extend: ... } }`)
 * with `colors` from the palette and `fontFamily` from typography, then
 * `transitionDuration`, `transitionTimingFunction` and `borderRadius` from
 * motion.duration, motion.easing and surfaces.radius. Each of those three is
 * written only when it has entries.
 *
 * Keys that are not JavaScript identifiers (`brand-500`) are quoted. Each
 * fontFamily entry is one CSS family, already quoted for CSS when it is a
 * name (`'"Press Start 2P"'`), because Tailwind joins the array with ", "
 * without quoting. A generic family is appended when the stack has none
 * (sans-serif, or monospace for the mono slot); the vendor keywords
 * -apple-system and BlinkMacSystemFont stay bare but do not count as one,
 * because browsers without them skip them. All strings go through
 * jsString (JSON.stringify based), so no value can break out of its literal.
 *
 * @param {object} cfg - Brand config (palette, typography, motion, surfaces).
 * @returns {string} JavaScript file content.
 */
export function emitTailwind(cfg) {
  const group = (name, lines) => [`      ${name}: {`, ...lines, '      },'];
  const valueLines = (entries) => entries.map(([key, value]) => `        ${propKey(key)}: ${jsString(value)},`);

  const fontLines = fontEntries(cfg).map(({ key, families }) => {
    const list = families.map(formatFamily);
    if (!families.some(isCssGeneric)) list.push(SLOT_GENERIC[key] ?? 'sans-serif');
    return `        ${propKey(key)}: [${list.map(jsString).join(', ')}],`;
  });
  const optional = [
    ['transitionDuration', durationEntries(cfg)],
    ['transitionTimingFunction', easingEntries(cfg).entries],
    ['borderRadius', radiusEntries(cfg)],
  ].filter(([, entries]) => entries.length > 0);

  return [
    `// ${GENERATED_BY}`,
    'export default {',
    '  theme: {',
    '    extend: {',
    ...group('colors', valueLines(paletteEntries(cfg))),
    ...group('fontFamily', fontLines),
    ...optional.flatMap(([name, entries]) => group(name, valueLines(entries))),
    '    },',
    '  },',
    '};',
    '',
  ].join('\n');
}
