import { expect, it } from 'vitest';
import { safeVendorCodes } from '../src/index.js';

it('walks provider batch envelopes and deduplicates only reviewed codes', () => {
  expect(
    safeVendorCodes({
      body: {
        errors: [{ code: 'VALIDATION_ERROR' }, { code: 'secret@example.com' }],
        results: [{ errors: [{ errorCode: 'INVALID_FIELD' }, { code: 'VALIDATION_ERROR' }] }],
        record: { code: 'CONFLICT' },
        message: 'secret@example.com',
      },
    }),
  ).toEqual(['INVALID_FIELD', 'VALIDATION_ERROR']);
});

it('ignores primitives and terminates on repeated or cyclic envelopes', () => {
  const body: Record<string, unknown> = { category: 'CONFLICT', errors: [null, 7, 'secret'] };
  body.body = body;
  expect(safeVendorCodes([body, body])).toEqual(['CONFLICT']);
  expect(safeVendorCodes(null)).toEqual([]);
});

it("reads Google's error envelope reason, and only a reviewed one", () => {
  expect(
    safeVendorCodes({
      error: {
        code: 403,
        message: 'The video identified by secret has disabled comments.',
        errors: [
          { domain: 'youtube.commentThread', reason: 'commentsDisabled' },
          { reason: 'secret@example.com' },
        ],
      },
    }),
  ).toEqual(['commentsDisabled']);
  // A quota refusal is the same status, but keeps its distinct diagnostic.
  expect(safeVendorCodes({ error: { code: 403, errors: [{ reason: 'quotaExceeded' }] } })).toEqual([
    'quotaExceeded',
  ]);
});

it('preserves only the reviewed missing-comment reason', () => {
  expect(safeVendorCodes({ error: { errors: [{ reason: 'commentNotFound' }] } })).toEqual([
    'commentNotFound',
  ]);
});
