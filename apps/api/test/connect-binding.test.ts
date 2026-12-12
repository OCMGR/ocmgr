import { hashState } from '@ocmgr/connector-oauth';
import { describe, expect, it } from 'vitest';
import { connectBinding } from '../src/connect-binding.js';

// No database needed: canonical JSON must hold regardless of jsonb key ordering.
describe('connect binding canonical JSON', () => {
  it('sorts nested objects including objects inside arrays without mutating inputs', () => {
    const value = {
      config: { z: [{ b: 2, a: 1 }, null], a: { y: false, x: 'value' } },
      auth: { scopes: ['write', 'read'] },
    };
    const before = JSON.stringify(value);
    expect(connectBinding(value)).toBe(
      connectBinding({
        auth: { scopes: ['write', 'read'] },
        config: { a: { x: 'value', y: false }, z: [{ a: 1, b: 2 }, null] },
      }),
    );
    expect(JSON.stringify(value)).toBe(before);
  });
  it('preserves the existing manifest hash format', () => {
    expect(
      connectBinding({
        credentials: { token: 'legacy', clientId: 'client' },
        config: { org: 'example', connector: 'github' },
      }),
    ).toBe(
      hashState(
        '{"config":{"connector":"github","org":"example"},"credentials":{"clientId":"client","token":"legacy"}}',
      ),
    );
  });
  it.each([
    ['array order', { scopes: ['read', 'write'] }, { scopes: ['write', 'read'] }],
    ['array contents', { scopes: ['read'] }, { scopes: ['read', 'write'] }],
    ['null versus absent', { value: null }, {}],
    ['number versus string', { value: 1 }, { value: '1' }],
    ['boolean versus string', { value: false }, { value: 'false' }],
    ['field names', { clientId: 'value' }, { clientSecret: 'value' }],
  ])('retains meaning: %s', (_label, left, right) => {
    expect(connectBinding(left)).not.toBe(connectBinding(right));
  });
  it('preserves JSON omission of undefined object fields and null array entries', () => {
    expect(connectBinding({ absent: undefined, items: [undefined, null] })).toBe(
      connectBinding({ items: [null, null] }),
    );
  });
});
