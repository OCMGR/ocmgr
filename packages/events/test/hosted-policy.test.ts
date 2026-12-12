import { expect, it } from 'vitest';
import { isHostedDelivery } from '../src/destinations.js';

it.each([
  [undefined, {}, false],
  [undefined, { OCMGR_BILLING: 'polar' }, true],
  ['polar', {}, true],
  ['off', { OCMGR_BILLING: 'polar' }, false],
  ['off', { OCMGR_HOSTED: '1' }, true],
  [undefined, { OCMGR_HOSTED: '0' }, false],
] as const)(
  'uses the same hosted policy with context %s and environment %j',
  (mode, env, expected) => {
    expect(isHostedDelivery(mode, env)).toBe(expected);
  },
);
