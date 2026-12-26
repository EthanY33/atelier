/**
 * panels rules that read the dynamic pass (DynamicFacts.dialogs and
 * DynamicFacts.keyboard).
 */
import { panelsRule } from './shared.mjs';

const LOST_FOCUS = new Set(['body', 'html']);

const focusLostAfterClose = panelsRule('focus-lost-after-close', {
  phase: 'dynamic',
  probe: 'dialogs',
  severity: 'serious',
  confidence: 'high',
  methods: ['trace'],
  description: 'After a dialog closed, focus fell to the page body instead of returning to the control that opened it.',
  helpUrl: 'https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/',
  check(ctx) {
    const dialogs = ctx.dynamic?.dialogs;
    if (!Array.isArray(dialogs)) return { notApplicable: 'the dialog focus probe did not run' };
    const opened = dialogs.filter((d) => d && d.opened === true);
    if (!opened.length) return { notApplicable: 'no dialog opened during the probe' };
    return opened
      .filter((d) => d.closed === true && (d.activeAfterClose === null || d.activeAfterClose === undefined || LOST_FOCUS.has(d.activeAfterClose)))
      .map((d) => ({
        node: ctx.ref.dynamic({
          selector: String(d.trigger ?? 'document'),
          snippet: `closed via ${d.closeMethod ?? 'unknown'}; focus on ${d.activeAfterClose ?? 'nothing'}`,
          ignore: d.ignore,
        }),
        message: 'focus did not return to the trigger after the dialog closed',
      }));
  },
});

/** The part of the keyboard walk that a rule reports, or why the rule does not apply. */
function fromWalk(ctx, toFindings) {
  const walk = ctx.dynamic?.keyboard;
  if (!walk) return { notApplicable: 'the keyboard focus probe did not run' };
  if (walk.stops === 0) return { notApplicable: 'nothing on the page takes keyboard focus' };
  return toFindings(walk);
}

const stopNode = (ctx, { selector, tag, text, ignore }) => ctx.ref.dynamic({ selector, snippet: text ? `${tag} "${text}"` : tag, ignore });

const focusObscuredByFixedElement = panelsRule('focus-obscured-by-fixed-element', {
  phase: 'dynamic',
  severity: 'serious',
  confidence: 'high',
  methods: ['dom'],
  description: 'A control that gets keyboard focus is entirely hidden behind a fixed or sticky element, such as a header or a cookie banner (WCAG 2.2 SC 2.4.11).',
  helpUrl: 'https://www.w3.org/TR/WCAG22/#focus-not-obscured-minimum',
  check: (ctx) => fromWalk(ctx, (walk) => walk.obscured.map((stop) => ({
    node: stopNode(ctx, stop),
    message: stop.opaque
      ? `It is hidden behind ${stop.coveredBy} when it gets keyboard focus; give the element that scrolls a scroll-padding as large as that cover.`
      : `When it gets keyboard focus it is behind ${stop.coveredBy}, which may be see-through; check that it can still be made out.`,
    data: { coveredBy: stop.coveredBy },
    incomplete: !stop.opaque,
  }))),
});

const noVisibleFocusIndicator = panelsRule('no-visible-focus-indicator', {
  phase: 'dynamic',
  severity: 'moderate',
  confidence: 'medium',
  methods: ['dom'],
  description: 'Nothing on a control or next to it changes when it gets keyboard focus, so people who use the keyboard cannot see where they are (WCAG 2.2 SC 2.4.7).',
  helpUrl: 'https://www.w3.org/TR/WCAG22/#focus-visible',
  check: (ctx) => fromWalk(ctx, (walk) => walk.noIndicator.map((stop) => ({
    node: stopNode(ctx, stop),
    message: stop.seen
      ? 'Nothing on it or next to it changes when it gets keyboard focus; give it a :focus-visible style that shows, such as an outline.'
      : 'It cannot be seen when it gets keyboard focus, and nothing next to it changes; show it on focus, or take it out of the tab order (hidden, inert or tabindex="-1").',
  }))),
});

export const rules = [focusLostAfterClose, focusObscuredByFixedElement, noVisibleFocusIndicator];
