import { providerUnavailable } from '@ocmgr/core';
import { expect, it } from 'vitest';
import { PieceInvocationError, pieceFailureClass } from '../src/runtime.js';

it('keeps only SQLSTATE through driver wrappers, never SQL, values or credentials', () => {
  const driver = Object.assign(new Error('secret password and SQL values'), {
    code: '40P01',
    detail: 'private',
  });
  expect(pieceFailureClass(new Error('query and parameters', { cause: driver }))).toBe(
    'sqlstate:40P01',
  );
  expect(pieceFailureClass({ code: 'password', message: 'secret' })).toBe('unknown');
  expect(pieceFailureClass(Object.assign(new Error('secret'), { name: 'secret' }))).toBe('unknown');
});
it('keeps the closed runner class through wrapping without provider detail', () => {
  expect(
    pieceFailureClass(new Error('private', { cause: new PieceInvocationError('timeout') })),
  ).toBe('piece:timeout');
});

it('calls a vendor that did not answer in time an outage, and a failed piece a fault', () => {
  const read = (failure: 'timeout' | 'failed', unreachable = false) =>
    new Error('wrapped', {
      cause: unreachable
        ? new PieceInvocationError(failure, undefined, true)
        : new PieceInvocationError(failure),
    });
  expect(providerUnavailable(read('timeout'))).toBe(true);
  expect(providerUnavailable(read('failed'))).toBe(false);
  expect(providerUnavailable(read('failed', true))).toBe(true);
});
