import { describe, expect, it } from 'vitest';
import { ActivityContext } from '../src/activity-context.js';

describe('source-reported activity context', () => {
  it('represents a root, an explicit reply, a root response and a directed answer', () => {
    expect(ActivityContext.parse({ version: 1, contentKey: 'post:1' }).response).toBeUndefined();
    for (const kind of ['reply', 'root_response', 'answer']) {
      expect(
        ActivityContext.parse({
          version: 1,
          contentKey: 'post:2',
          response: { kind, targetContentKey: 'post:1' },
        }).response?.kind,
      ).toBe(kind);
    }
    expect(
      ActivityContext.parse({
        version: 1,
        contentKey: 'comment:3',
        response: { kind: 'reply', targetIdentityExternalId: '42' },
      }).response?.targetIdentityExternalId,
    ).toBe('42');
  });

  it('refuses invented recipients, arbitrary fields, unbounded keys and unknown versions', () => {
    const root = { version: 1, contentKey: 'post:1' };
    for (const input of [
      { ...root, response: { kind: 'reply' } },
      { ...root, response: { kind: 'mention', targetContentKey: 'post:2' } },
      { ...root, body: 'not stored' },
      { ...root, response: { kind: 'reply', targetContentKey: 'post:2', email: 'a@example.test' } },
      { ...root, contentKey: '' },
      { ...root, contentKey: ' ' },
      { ...root, contentKey: 'post:\n1' },
      { ...root, contentKey: 'x'.repeat(513) },
      { ...root, version: 2 },
    ])
      expect(ActivityContext.safeParse(input).success).toBe(false);
  });
});
