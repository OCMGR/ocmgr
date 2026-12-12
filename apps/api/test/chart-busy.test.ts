import { ChartRendererBusyError } from '@ocmgr/engine';
import { expect, it } from 'vitest';
import { retryAfterSeconds, toApiError } from '../src/errors.js';

it('answers a busy chart renderer with 429 and Retry-After, not a 400 about the report', () => {
  const error = toApiError(new ChartRendererBusyError());
  expect(error.status).toBe(429);
  expect(error.body.error.code).toBe('RATE_LIMITED');
  expect(error.body.error.message).toBe('Chart rendering is busy; retry shortly');
  expect(error.body.error.hint).toContain('Retry-After');
  expect(retryAfterSeconds(error)).toBe(1);
});
