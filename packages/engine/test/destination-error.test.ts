import { DestinationError } from '@ocmgr/events';
import { expect, it } from 'vitest';
import { classifyError } from '../src/errors.js';

/*
 * An unknown destination, event or attempt id is the caller's
 * NOT_FOUND (exit 3), not a CONNECTOR failure telling them to retry; a bare 404
 * the delivery service did not explain stays CONNECTOR, with a hint about its
 * URL, because a mis-pathed service URL 404s every call.
 */
it('classifies a destination the service does not have as NOT_FOUND', () => {
  expect(classifyError(new DestinationError(404, true))).toMatchObject({
    kind: 'destination_not_found',
    code: 'NOT_FOUND',
  });
});

it('keeps an unexplained 404 a service failure that points at the URL', () => {
  const classified = classifyError(new DestinationError(404));
  expect(classified).toMatchObject({ kind: 'connector_failed', code: 'CONNECTOR' });
  expect(classified.hint).toMatch(/URL setting/);
});
