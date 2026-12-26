/**
 * Motion that goes on for people who ask for less of it. The facts come from
 * probeMotion in ../../dynamic/probes.mjs.
 */
import { HELP } from './shared.mjs';

// For each kind of animation: how the snippet and the message name it, and what to do about it.
const KINDS = Object.freeze({
  animation: { css: 'animation', what: (name) => `animation "${name}"`, fix: 'stop it there (animation: none), or fade it instead' },
  transition: { css: 'transition', what: (name) => `transition on ${name}`, fix: 'stop it there (transition: none), or fade it instead' },
  script: { css: 'element.animate()', what: (name) => `element.animate() on ${name}`, fix: "check matchMedia('(prefers-reduced-motion: reduce)') before starting it" },
});

export const motionPersistsUnderReducedMotion = {
  id: 'atelier/runtime-ux/motion-persists-under-reduced-motion',
  area: 'transitions',
  severity: 'moderate',
  confidence: 'high',
  methods: ['dom'],
  phase: 'dynamic',
  probe: 'motion',
  description: 'Something on the page still moves with prefers-reduced-motion: reduce, the setting of people who get dizzy or sick from motion on a screen.',
  helpUrl: HELP.reducedMotion,
  check(ctx) {
    const facts = ctx.dynamic.motion;
    if (!facts) return { notApplicable: 'no reduced-motion measurement (probe did not run)' };
    return facts.animations.map(({ selector, pseudoElement, kind, name, durationMs, infinite, ignore }) => {
      const { css, what, fix } = KINDS[kind];
      return {
        node: ctx.ref.dynamic({ selector, snippet: `${pseudoElement ?? ''} ${css}: ${name} ${durationMs}ms${infinite ? ' infinite' : ''}`.trim(), ignore }),
        message: `${pseudoElement ? `Its ${pseudoElement}` : 'It'} still moves under prefers-reduced-motion: reduce (${what(name)}, ${durationMs} ms${infinite ? ', endless' : ''}); ${fix}.`,
        data: { durationMs, infinite, kind, name, ...(pseudoElement && { pseudoElement }) },
      };
    });
  },
};

export const rules = [motionPersistsUnderReducedMotion];
