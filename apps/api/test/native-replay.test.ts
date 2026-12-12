import { expect, it } from 'vitest';
import { nativeReplayKey } from '../src/native-webhooks.js';

it.each(['github', 'discourse', 'vanilla'])(
  '%s deduplicates authenticated bytes independently of delivery IDs',
  (kind) => {
    const body = Buffer.from('{"user":{"id":42}}');
    const first = nativeReplayKey(kind, 'connection-a', body, 'delivery-1');
    expect(nativeReplayKey(kind, 'connection-a', body, 'fresh-delivery')).toBe(first);
    expect(
      nativeReplayKey(kind, 'connection-a', Buffer.from('{"user":{"id":43}}'), 'delivery-1'),
    ).not.toBe(first);
    expect(nativeReplayKey(kind, 'connection-b', body, 'delivery-1')).not.toBe(first);
  },
);
