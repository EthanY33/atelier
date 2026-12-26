/**
 * The WCAG versions the audit can run and the WCAG 2.2 criteria axe has no
 * rule for. The tests compare both with the installed axe-core, so an upgrade
 * that adds a rule or a tag fails there first.
 */

const WCAG_20 = ['wcag2a', 'wcag2aa'];
const WCAG_21 = [...WCAG_20, 'wcag21a', 'wcag21aa'];

/** axe tags for Level A and AA of each version; a version includes the ones before it. */
export const WCAG_TAGS = Object.freeze({
  '2.0': Object.freeze(WCAG_20),
  '2.1': Object.freeze(WCAG_21),
  '2.2': Object.freeze([...WCAG_21, 'wcag22aa']),
});

/** The version whose tags are exactly `tags`, in any order, or null for any other set. */
export function wcagVersionOf(tags) {
  const given = new Set(tags);
  const match = Object.entries(WCAG_TAGS).find(([, preset]) => preset.length === given.size && preset.every((t) => given.has(t)));
  return match ? match[0] : null;
}

/** Level A and AA criteria new in WCAG 2.2 that no axe rule tests, each with the check to make by hand. */
export const MANUAL_CRITERIA = Object.freeze([
  {
    id: '2.4.11',
    name: 'Focus Not Obscured (Minimum)',
    level: 'AA',
    check: 'Press Tab through the page and check that a sticky header, cookie banner or chat button never hides the whole focused element. `atelier ux <page> --dynamic` does this for up to 40 controls in a phone-sized window.',
  },
  {
    id: '2.5.7',
    name: 'Dragging Movements',
    level: 'AA',
    check: 'Check that everything done by dragging (custom sliders, sortable lists, maps) can also be done with clicks or taps alone.',
  },
  {
    id: '3.2.6',
    name: 'Consistent Help',
    level: 'A',
    check: 'Compare pages and check that contact details, help links and chat come in the same order on every page that has them.',
  },
  {
    id: '3.3.7',
    name: 'Redundant Entry',
    level: 'A',
    check: 'Go through each multi-step form and check that it fills in or offers what was already entered instead of asking for it again.',
  },
  {
    id: '3.3.8',
    name: 'Accessible Authentication (Minimum)',
    level: 'AA',
    check: 'Sign in and check that no step depends on memory, retyping a code or a puzzle: pasting and password managers must work.',
  },
]);
