import { describe, expect, it } from 'vitest';
import { loadActionMappings, parseActionMapping } from '../src/actions.js';

describe('reviewed gateway action catalogue', () => {
  it('requires every action to occur in a sampled existing pin with its exact reviewed lockfile', () => {
    const mappings = loadActionMappings();
    expect(mappings.map((m) => m.id)).toEqual(['hubspot-contacts']);
    expect(mappings[0]?.actions[0]?.action).toBe('custom_api_call');
  });
  it('rejects undeclared arguments, unknown fields, overlapping props and prototype paths', () => {
    for (const mutation of ['field', 'argument', 'prototype', 'overlap']) {
      const mapping = structuredClone(loadActionMappings()[0]);
      const action = mapping?.actions[0];
      const first = action?.arguments[0],
        second = action?.arguments[1];
      if (!first || !second) throw new Error('Missing mapping fixture');
      if (mutation === 'field') first.fields = ['email.base64'];
      if (mutation === 'argument') first.argument = 'undeclared';
      if (mutation === 'prototype') first.prop = '/__proto__/email';
      if (mutation === 'overlap') second.prop = first.prop;
      expect(() => parseActionMapping(mapping)).toThrow();
    }
  });
});
