import { expect, it } from 'vitest';
import { PieceInvocation, PieceOutcome } from '../src/index.js';

it('uses a closed invocation vocabulary and typed outcomes', () => {
  expect(PieceInvocation.safeParse({ kind: 'shell' }).success).toBe(false);
  expect(PieceOutcome.safeParse({ ok: false, error: 'SECRET' }).success).toBe(false);
});
