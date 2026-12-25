/**
 * Which findings fail an audit. Both audits and the GitHub Action's
 * annotations ask here, so a failOn level means the same everywhere.
 */

/** Finding severities, worst first. axe calls them impacts. */
const SEVERITIES = ['critical', 'serious', 'moderate', 'minor'];

/** The values of failOn and --fail-on. With `none`, findings never fail an audit. */
export const FAIL_ON_LEVELS = Object.freeze([...SEVERITIES, 'none']);
export const DEFAULT_FAIL_ON = 'serious';

/**
 * The severities that fail an audit: the level itself and every worse one.
 * An unknown level throws, because it would match nothing and pass every page.
 * @param {string} failOn - One of FAIL_ON_LEVELS.
 * @returns {string[]}
 */
export function failingSeverities(failOn) {
  if (!FAIL_ON_LEVELS.includes(failOn)) throw new TypeError(`failOn must be one of ${FAIL_ON_LEVELS.join(', ')}`);
  return SEVERITIES.slice(0, SEVERITIES.indexOf(failOn) + 1);
}

/**
 * Whether an audit passes.
 * @param {Array<string|null>} severities - One entry per failed rule. An axe rule without an
 *   impact (null) never fails the audit.
 * @param {string} failOn
 * @returns {boolean}
 */
export function passes(severities, failOn) {
  const failing = failingSeverities(failOn);
  return !severities.some((s) => failing.includes(s));
}

/** The level in words, for the reports: 'moderate or worse'. */
export function describeFailOn(failOn) {
  return failOn === 'critical' || failOn === 'none' ? failOn : `${failOn} or worse`;
}
