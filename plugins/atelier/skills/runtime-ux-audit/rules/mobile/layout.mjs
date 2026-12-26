/**
 * Mobile rules measured in Chromium: reflow at 320 CSS px (WCAG 2.2 SC 1.4.10)
 * and text cut off under the WCAG text spacing (SC 1.4.12). The facts come from
 * probeReflow and probeTextSpacing in ../../dynamic/probes.mjs.
 */
import { followsDevice, viewportOf } from './shared.mjs';

const ROUNDING = 1; // scrollWidth is a rounded number, CSS px

export const reflowHorizontalScrollAt320 = {
  id: 'atelier/runtime-ux/reflow-horizontal-scroll-at-320',
  area: 'mobile',
  severity: 'serious',
  confidence: 'high',
  methods: ['dom'],
  phase: 'dynamic',
  description: 'At 320 CSS px wide (a 1280 px window at 400% zoom) the page scrolls sideways, so people who zoom in scroll back and forth to read (WCAG 2.2 SC 1.4.10).',
  helpUrl: 'https://www.w3.org/TR/WCAG22/#reflow',
  check(ctx) {
    const facts = ctx.dynamic.reflow;
    if (!facts) return { notApplicable: 'no reflow measurement (probe did not run)' };
    // How wide the page is laid out. An initial-scale below 1 or a script can make it more than the 320 px of the screen.
    const { clientWidth: width, scrollWidth } = facts;
    const screen = facts.viewport.width;
    // viewport-meta-missing reports such a page.
    if (width !== screen && !followsDevice(viewportOf(ctx))) return { notApplicable: `the page has no device-width viewport: it is laid out ${width} px wide in a ${screen} px one` };
    if (facts.vertical) return { notApplicable: 'the page is written in vertical lines, which run sideways by design' };
    if (scrollWidth <= width + ROUNDING) return [];

    if (facts.offenders.length === 0) {
      // Where the page hides its overflow, nobody can scroll to what is not to be seen anyway.
      if (facts.clipped) return [];
      return [{
        node: ctx.ref.dynamic({ selector: 'document', snippet: `${scrollWidth} px of content in a ${width} px viewport` }),
        message: 'The page scrolls sideways, but no visible element explains it; look for an invisible one or for generated content (::before, ::after).',
        data: { scrollWidth },
        incomplete: true,
      }];
    }
    return facts.offenders.map((o) => {
      const end = `${o.text ? 'Its text' : 'It'} ends ${o.pastPx} px past the ${width} px viewport`;
      let message;
      if (facts.clipped) message = `${end}, where the page hides its overflow; check that nothing needed is cut off.`;
      else if (o.exempt) message = `${end}, which WCAG allows only for content that needs two dimensions (a data table, a map, a video); check that it does, and let it scroll in its own box.`;
      else message = `${end}, so the page scrolls sideways; ${o.text ? 'let it wrap (overflow-wrap: anywhere) or scroll in its own box' : 'let it shrink or wrap'}.`;
      return {
        node: ctx.ref.dynamic({ selector: o.selector, snippet: `${o.tag}${o.text ? ' text' : ''} ${o.widthPx} px wide`, ignore: o.ignore }),
        message,
        data: { pastPx: o.pastPx, scrollWidth, widthPx: o.widthPx },
        incomplete: facts.clipped || o.exempt,
      };
    });
  },
};

export const textSpacingClipsContent = {
  id: 'atelier/runtime-ux/text-spacing-clips-content',
  area: 'mobile',
  severity: 'moderate',
  confidence: 'medium',
  methods: ['dom'],
  phase: 'dynamic',
  description: 'Text that fits its box is cut off once line, letter, word and paragraph spacing are set to the values readers may choose (WCAG 2.2 SC 1.4.12).',
  helpUrl: 'https://www.w3.org/TR/WCAG22/#text-spacing',
  check(ctx) {
    const facts = ctx.dynamic.textSpacing;
    if (!facts) return { notApplicable: 'no text spacing measurement (probe did not run)' };
    return facts.clipped.map((box) => {
      const by = `${box.cutPx} px outside the box`;
      let message;
      if (box.shortened) message = `With the WCAG text spacing its text ends ${by} and is shortened; check that the full text can be read somewhere.`;
      else if (box.cutBefore) message = `With the WCAG text spacing this text ends ${by}, which cuts other text off anyway (a slider, a collapsed preview); check that it can be reached.`;
      else message = `With the WCAG text spacing its text ends ${by} and is cut off; let the box grow (min-height, not height) or the text wrap.`;
      return {
        node: ctx.ref.dynamic({ selector: box.selector, snippet: `${box.tag} "${box.text}"`, ignore: box.ignore }),
        message,
        data: { cutPx: box.cutPx },
        incomplete: box.shortened || box.cutBefore,
      };
    });
  },
};
