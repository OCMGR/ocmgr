import { expect, it } from 'vitest';
import { isHostedDelivery } from '../src/destinations.js';

it.each([
  [undefined, {}, false],
  [true, {}, true],
  [false, {}, false],
  [undefined, { OCMGR_HOSTED: '1' }, true],
  [undefined, { OCMGR_HOSTED: '0' }, false],
] as const)(
  'uses the same hosted policy with flag %s and environment %j',
  (hosted, env, expected) => {
    expect(isHostedDelivery(hosted, env)).toBe(expected);
  },
);
