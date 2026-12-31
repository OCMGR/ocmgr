import { EgressDestinationError } from '@ocmgr/egress';
import { expect, it } from 'vitest';
import { unreachable } from '../src/unreachable.js';

it('tells a name that did not resolve now from an address that we refuse', () => {
  const wrapped = (cause: unknown) =>
    new Error('request failed', { cause: new TypeError('fetch failed', { cause }) });
  expect(unreachable(wrapped(new EgressDestinationError(true)))).toBe(true);
  expect(unreachable(wrapped(new EgressDestinationError(false)))).toBe(false);
  expect(unreachable(wrapped(Object.assign(new Error(), { code: 'ECONNRESET' })))).toBe(true);
  expect(unreachable(wrapped(Object.assign(new Error(), { code: 'ERR_ACCESS_DENIED' })))).toBe(
    false,
  );
  expect(unreachable('text')).toBe(false);
});
