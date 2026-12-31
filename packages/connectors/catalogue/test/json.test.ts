import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { applyJson, jsonPointer, mappingById, parseMapping } from '../src/index.js';

const ctx = {
  connectionId: 'connection',
  ingestRunId: 'run',
  observedAt: '2026-09-10T00:00:00.000Z',
};
describe('JSON catalogue selectors', () => {
  it('keeps the Namibia code only in the explicit country field', () => {
    const page = applyJson(
      mappingById('generic-users-activities'),
      {
        users: [
          { id: 'ada', location_country: 'NA', location_city: 'Windhoek' },
          { id: 'grace', location_country: 'NA', location_city: 'NA', name: 'NA' },
          { id: 'ines', location_city: 'NA' },
        ],
      },
      ctx,
    );
    expect(page.fragments).toMatchObject([
      { field: 'location_city', value: 'Windhoek' },
      { field: 'location_country', value: 'NA' },
    ]);
  });
  it('decodes RFC 6901 escapes and never reads inherited properties', () => {
    expect(jsonPointer({ 'a/b': { '~': 3 } }, '/a~1b/~0')).toBe(3);
    expect(jsonPointer({}, '/constructor')).toBeUndefined();
    expect(() => jsonPointer({}, '/~2')).toThrow();
    expect(() => jsonPointer({}, '$.users')).toThrow();
  });
  it('maps users and activity through the shared external-id namespace without message text', () => {
    const words = randomBytes(40).toString('hex');
    const page = applyJson(
      mappingById('generic-users-activities'),
      {
        users: [{ id: 'ada', name: 'Ada', email: 'ada@example.test', verified: true }],
        activities: [
          {
            id: 'event',
            userId: 'ada',
            type: 'message',
            occurredAt: '2026-09-10T00:00:00Z',
            text: words,
            // A title is a short label and is stored (ADR 0037's amendment);
            // the body beside it is not.
            title: 'Lagos meetup',
          },
        ],
      },
      ctx,
    );
    expect(page.fragments.find((f) => f.field === 'email')).toMatchObject({
      externalId: 'id:ada',
      verified: false,
    });
    expect(page.activities[0]).toMatchObject({
      identityExternalId: 'id:ada',
      payload: { title: 'Lagos meetup' },
    });
    expect(page.activities[0]?.body === words).toBe(true);
    const persisted = JSON.stringify({
      fragments: page.fragments,
      payload: page.activities[0]?.payload,
      cursor: page.nextCursor,
    });
    for (let i = 0; i <= words.length - 12; i++)
      expect(persisted.includes(words.slice(i, i + 12))).toBe(false);
  });
  it('keeps the fallback ID of an activity whose kept value looks like a placeholder', () => {
    const value = mappingById('generic-users-activities');
    const { activity_id: _, ...activities } = value.streams.activities ?? {};
    const streams = { ...value.streams, activities };
    // The samples expect the declared IDs that this mapping no longer reads.
    const samples = value.samples.filter((sample) => sample.stream === 'users');
    const mapping = parseMapping(JSON.stringify({ ...value, streams, samples }), 'inline.json');
    const activity = { id: 'a1', userId: 'ada', type: 'message', occurredAt: ctx.observedAt };
    const read = (extra: object) =>
      applyJson(mapping, { activities: [{ ...activity, ...extra }] }, ctx).activities[0];
    const context = { contentKey: 'p1' };
    const kept = read({ threadId: 'NA', context: { ...context, visibility: 'unknown' } });
    expect(kept).toMatchObject({ payload: { thread: 'NA' }, context: { visibility: 'unknown' } });
    expect(kept?.externalId).toBe(read({ context })?.externalId);
    expect(read({ threadId: 'NB', context })?.externalId).not.toBe(kept?.externalId);
  });
  it('names a tag or a segment by its value, as the CSV importer does', () => {
    const value = mappingById('generic-users-activities');
    const streams = structuredClone(value.streams);
    const users = streams.users;
    if (!users) throw new Error('missing stream');
    const label = (kind: 'tag' | 'segment' | 'custom', key: string, split?: string) => ({
      aliases: [key],
      custom_key: key,
      label_kind: kind,
      verified: false,
      skip: false,
      ...(split === undefined ? {} : { split }),
    });
    users.columns.tags = label('tag', 'tags', ',');
    users.columns.segments = label('segment', 'segments');
    users.columns.plan = label('custom', 'plan');
    const mapping = parseMapping(JSON.stringify({ ...value, streams }), 'inline.json');
    const page = applyJson(
      mapping,
      { users: [{ id: 'ada', tags: ['champion', 'speaker'], segments: 'Beta', plan: 'pro' }] },
      ctx,
    );
    expect(page.labels).toEqual([
      { kind: 'tag', externalId: 'id:ada', key: 'champion' },
      { kind: 'tag', externalId: 'id:ada', key: 'speaker' },
      { kind: 'segment', externalId: 'id:ada', key: 'Beta' },
      { kind: 'custom', externalId: 'id:ada', key: 'plan', value: 'pro' },
    ]);
  });
  it('refuses missing IDs and malformed activity rather than losing rows silently', () => {
    const mapping = mappingById('generic-users-activities');
    expect(() => applyJson(mapping, { users: [{ name: 'Ada' }] }, ctx)).toThrow('external ID');
    expect(() =>
      applyJson(
        mapping,
        { activities: [{ id: 'event', userId: 'ada', type: 'message', occurredAt: 'bad' }] },
        ctx,
      ),
    ).toThrow('timestamp');
  });
  it('skips, on a piece page, a record whose mapped field is not a scalar', () => {
    // A vendor field a customer fills (a PostHog person's `name`) can be an
    // object. A push is refused for it; a polled page must not fail on it every
    // time, or the walk never reaches anybody after that record.
    const mapping = mappingById('generic-users-activities');
    const payload = {
      users: [
        { id: 'ada', name: { first: 'Ada' } },
        { id: 'bo', name: 'Bo', email: 'bo@example.test' },
      ],
    };
    expect(() => applyJson(mapping, payload, ctx)).toThrow('must be a scalar');
    const page = applyJson(mapping, payload, ctx, undefined, { skipUnattributable: true });
    expect(page.fragments.map((f) => f.externalId)).toEqual(['id:bo', 'id:bo']);
    expect(page.stats).toEqual({ records: 2, unattributable: 1 });
  });
  it('refuses activity mappings that would retain message text', () => {
    const value = mappingById('generic-users-activities');
    const streams = structuredClone(value.streams);
    const stream = streams.activities;
    if (!stream) throw new Error('missing stream');
    stream.columns.message = {
      aliases: ['message'],
      pointer: '/text',
      field: 'title',
      verified: false,
      skip: false,
      label_kind: 'custom',
    };
    expect(() => parseMapping(JSON.stringify({ ...value, streams }), 'inline.json')).toThrow(
      'stored column',
    );
  });
  it('requires recorded samples for JSON mappings', () => {
    const value = { ...mappingById('generic-users-activities'), samples: [] };
    expect(() => parseMapping(JSON.stringify(value), 'inline.json')).toThrow('samples');
  });
  it('ignores removed stars and attributes created stars to the actor', () => {
    const mapping = mappingById('webhook-github-star');
    const payload = {
      action: 'created',
      sender: { id: 42, login: 'ada' },
      starred_at: '2026-09-10T00:00:00Z',
      repository: { html_url: 'https://github.com/acme/community' },
    };
    expect(applyJson(mapping, payload, ctx).activities[0]?.identityExternalId).toBe('id:42');
    expect(applyJson(mapping, { ...payload, action: 'deleted' }, ctx).activities).toEqual([]);
  });
});

it('validates mapped reply context without copying it into payload or observations', () => {
  const mapping = mappingById('generic-users-activities');
  const context = {
    version: 1,
    contentKey: 'reply',
    response: { kind: 'reply', targetContentKey: 'root', targetIdentityExternalId: 'id:bob' },
  };
  const data = {
    activities: [{ id: 'e', userId: 'ada', type: 'comment', occurredAt: ctx.observedAt, context }],
  };
  const page = applyJson(mapping, data, ctx);
  expect(page.activities[0]?.context).toEqual(context);
  expect(page.activities[0]?.payload).toEqual({});
  expect(page.fragments).toEqual([]);
  expect(() =>
    applyJson(
      mapping,
      {
        activities: [
          {
            ...data.activities[0],
            context: { ...context, response: { kind: 'same_channel', targetContentKey: 'root' } },
          },
        ],
      },
      ctx,
    ),
  ).toThrow();
});
