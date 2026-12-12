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
