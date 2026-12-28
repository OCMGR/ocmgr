import { createHash } from 'node:crypto';
import { pieceMapping } from '@ocmgr/pieces-host';
import { describe, expect, it } from 'vitest';
import {
  type InboundGroupInput,
  inboundAccounts,
  inboundJobGroup,
} from '../src/inbound-job-group.js';
import { InboundJobPayload, inboundJobs } from '../src/inbound-jobs.js';

const connectionId = '00000000-0000-4000-8000-000000000001';
const input = (overrides: Partial<InboundGroupInput> = {}): InboundGroupInput => ({
  connectionId,
  kind: 'generic',
  config: {},
  adapter: 'connector',
  headers: {},
  payload: { users: [{ id: 'hot', name: 'Hot member' }] },
  ...overrides,
});
const hashed = (subject: string) =>
  `${connectionId}:${createHash('sha256').update(subject).digest('hex')}`;

describe('inbound scheduling groups', () => {
  it('keys on the primary identity, independent of delivery id, metadata and secondary identities', () => {
    const group = inboundJobGroup(input());
    expect(group).toBe(hashed('id:hot'));
    expect(
      inboundJobGroup(
        input({
          payload: {
            users: [
              { id: 'hot', name: 'Changed' },
              { id: 'other', name: 'Other' },
            ],
          },
        }),
      ),
    ).toBe(group);
    expect(
      inboundJobGroup(input({ payload: { users: [{ id: 'other', name: 'Other' }] } })),
    ).not.toBe(group);
    expect(
      inboundJobGroup(input({ connectionId: '00000000-0000-4000-8000-000000000002' })),
    ).not.toBe(group);
  });

  it('gives activity-only and profile deliveries the same catalogue identity namespace', () => {
    expect(
      inboundJobGroup(
        input({
          adapter: 'push',
          payload: {
            activities: [
              { id: 'event', userId: 'hot', type: 'joined', occurredAt: '2026-12-01T00:00:00Z' },
            ],
          },
        }),
      ),
    ).toBe(inboundJobGroup(input()));
    expect(inboundJobGroup(input({ config: { connector: 'generic' }, adapter: 'waitlist' }))).toBe(
      inboundJobGroup(input()),
    );
  });

  it('uses an inline mapping rather than guessing that every id names a person', () => {
    expect(
      inboundJobGroup(
        input({
          config: {
            mapping: {
              id: 'custom',
              format: 'json',
              version: 1,
              title: 'Custom',
              source_kind: 'generic',
              samples: [
                {
                  name: 'subject',
                  stream: 'people',
                  json: { account: 'hot', name: 'Hot' },
                  expect: { externalId: 'subject:hot' },
                },
              ],
              streams: {
                people: {
                  records: '/people',
                  exclude_records: [{ pointer: '/skip', equals: true }],
                  external_id: { from: ['subject'], fallback: 'drop' },
                  unknown_columns: 'ignore',
                  columns: {
                    subject: { aliases: ['subject'], pointer: '/account', skip: true },
                    name: { aliases: ['name'], field: 'name' },
                  },
                },
              },
            },
          },
          payload: {
            id: 'delivery',
            people: [
              { account: 'ignored', skip: true },
              { account: 'hot', name: 'Hot' },
            ],
          },
        }),
      ),
    ).toBe(hashed('subject:hot'));
  });

  it.each([
    [
      'github',
      { 'x-github-event': 'issue_comment' },
      { sender: { id: 99 }, comment: { user: { id: 42 } }, issue: { user: { id: 12 } } },
      '42',
    ],
    ['github', { 'x-github-event': 'fork' }, { forkee: { owner: { id: 42 } } }, '42'],
    ['github', { 'x-github-event': 'member' }, { member: { id: 42 } }, '42'],
    ['slack', {}, { event: { type: 'message', user: 'U42' } }, 'U42'],
    ['slack', {}, { event: { type: 'user_change', user: { id: 'U42' } } }, 'U42'],
    ['slack', {}, { event: { type: 'reaction_added', user: 'U42', item_user: 'U99' } }, 'U42'],
    ['discourse', { 'x-discourse-event': 'post_created' }, { post: { id: 99, user_id: 42 } }, '42'],
    [
      'discourse',
      { 'x-discourse-event': 'user_badge_granted' },
      { user_badge: { id: 99, badge_id: 5, user_id: 42 } },
      '42',
    ],
    [
      'discourse',
      { 'x-discourse-event': 'like_created' },
      { like: { user: { id: 42 }, post: { user_id: 99 } } },
      '42',
    ],
    [
      'discourse',
      { 'x-discourse-event': 'topic_created' },
      { topic: { created_by: { id: 42 } } },
      '42',
    ],
  ])('reads the %s primary actor', (kind, headers, payload, subject) => {
    expect(inboundJobGroup(input({ kind, headers, payload }))).toBe(hashed(subject));
  });

  it('hashes GitHub commit author keys without resolving or grouping on the pusher', () => {
    const push = input({
      kind: 'github',
      headers: { 'x-github-event': 'push' },
      payload: {
        sender: { id: 42 },
        commits: [{ id: 'one', author: { email: 'Private@Example.test' } }],
      },
    });
    expect(inboundJobGroup(push)).toBe(hashed('commit-email:private@example.test'));
    expect(
      inboundJobGroup({
        ...push,
        payload: { commits: [{ id: 'two', author: { email: 'private@example.test' } }] },
      }),
    ).toBe(inboundJobGroup(push));
  });

  it('groups HubSpot receipts by the first contact to hydrate', () => {
    expect(
      inboundJobGroup(
        input({
          config: { connector: 'piece:hubspot' },
          payload: [{ objectId: 42 }, { objectId: 99 }],
        }),
      ),
    ).toBe(hashed('id:42'));
  });

  it.each([
    ['circle', { data: { community_member_id: 42 } }, 'community-member:42'],
    ['luma', { type: 'guest.registered', data: { id: 'guest-1', user_id: 'user-42' } }, 'user-42'],
    ['gradual', { userId: '42' }, '42'],
    ['gainsight-cc', { authorId: '42' }, '42'],
    ['gainsight-cc', { userId: '42', newBadgeId: '40' }, '42'],
    [
      'bettermode',
      { data: { name: 'reaction.added', actor: { id: '42' }, object: { postId: '99' } } },
      '42',
    ],
    ['bevy', [{ type: 'attendee', data: [{ id: 99, user: { id: 42 } }] }], '42'],
    ['vanilla', { user: { userID: 42 } }, '42'],
  ])('extracts a source subject for %s without hydration', (kind, payload, subject) => {
    expect(inboundJobGroup(input({ kind, payload }))).toBe(hashed(subject));
  });

  it('groups Common Room profiles and activities on the same user', () => {
    for (const [adapter, payload] of [
      ['commonroom-user', { id: '42' }],
      ['commonroom-activity', { id: 'activity', user: { id: '42' } }],
    ] as const)
      expect(inboundJobGroup(input({ adapter, payload }))).toBe(hashed('42'));
  });

  it.each(['typeform', 'calendly'])(
    'uses the signed %s recipe and its catalogue identity',
    (piece) => {
      const mapping = pieceMapping(`piece:${piece}`);
      const trigger = mapping.piece.triggers.find((t) => t.signature);
      const sample = mapping.samples.find(
        (s) => s.stream === trigger?.stream && s.expect.externalId,
      );
      if (!sample || !trigger?.signature) throw new Error('Missing signed webhook sample');
      const payload = piece === 'typeform' ? { form_response: sample.json } : sample.json;
      expect(
        inboundJobGroup(
          input({ config: { connector: `piece:${piece}`, ...sample.config }, payload }),
        ),
      ).toBe(hashed(String(sample.expect.externalId)));
    },
  );

  it.each<[string, Partial<InboundGroupInput>, string[]]>([
    [
      'everyone in a Bevy batch',
      {
        kind: 'bevy',
        payload: [
          { type: 'user', data: [{ id: 1 }, { id: 2 }] },
          { type: 'attendee', data: [{ id: 3 }] },
          {
            type: 'event',
            data: [
              {
                id: 4,
                published_by: { id: 5 },
                key_persons: [{ person_id: 6 }],
                chapter: { id: 7, chapter_team: [{ id: 8, user: { id: 9 } }] },
              },
            ],
          },
        ],
      },
      ['1', '2', 'attendee-3', '5', '9', 'person-6'],
    ],
    [
      'a Bevy record without its array',
      { kind: 'bevy', payload: [{ type: 'chaptermember', data: { id: 8, user_id: 42 } }] },
      ['42'],
    ],
    [
      'a Bevy user by their own id only',
      { kind: 'bevy', payload: [{ type: 'user', data: [{ id: 7, user_id: 42 }] }] },
      ['7'],
    ],
    [
      'Bevy accounts as the connector stores them',
      {
        kind: 'bevy',
        payload: [
          { type: 'user', data: [{ id: ' 0042 ' }] },
          { type: 'attendee', data: [{ id: 3, user_id: '0' }] },
        ],
      },
      ['42', 'attendee-3'],
    ],
    [
      'the author of a Discourse post in an event Datum ignores',
      {
        kind: 'discourse',
        headers: { 'x-discourse-event': 'post_edited' },
        payload: { post: { user_id: 7 } },
      },
      ['7'],
    ],
    [
      'a Gradual account after its site and port, in either spelling',
      {
        kind: 'gradual',
        config: { baseUrl: 'https://www.example.com:8443/hub' },
        payload: { userId: '42' },
      },
      ['example.com:8443:42', 'www.example.com:8443:42'],
    ],
    [
      'a Bettermode account after its region and network',
      {
        kind: 'bettermode',
        config: { networkId: 'n:1' },
        payload: { data: { name: 'member.created', object: { id: 'u1' } } },
      },
      ['us:n:1:u1'],
    ],
    [
      'nobody when a Vanilla comment does not say who wrote it',
      { kind: 'vanilla', payload: { comment: { commentID: 1 }, discussion: { insertUserID: 5 } } },
      [],
    ],
    [
      'the author of a flat Vanilla comment',
      { kind: 'vanilla', payload: { commentID: 20, insertUserID: 99 } },
      ['99'],
    ],
    [
      'the author of a Vanilla comment, not of its discussion',
      {
        kind: 'vanilla',
        payload: { comment: { insertUserID: 99 }, discussion: { insertUserID: 5 } },
      },
      ['99'],
    ],
    [
      'the author of an edited Slack message',
      {
        kind: 'slack',
        payload: {
          event: {
            type: 'message',
            subtype: 'message_changed',
            message: { user: 'U1' },
            previous_message: { user: 'U1' },
          },
        },
      },
      ['U1'],
    ],
    // An objectId can be a company's, and the delivery holds nothing else.
    [
      'nobody in a HubSpot receipt',
      { config: { connector: 'piece:hubspot' }, payload: [{ objectId: 42 }] },
      [],
    ],
    ['nobody in a mapped push', { payload: { users: [{ id: 'u1' }] } }, []],
    ['nobody in another adapter', { kind: 'luma', adapter: 'push' }, []],
  ])('names %s for erasure', (_, overrides, expected) => {
    expect(inboundAccounts(input(overrides))).toEqual(expected);
  });

  it('keeps all-form Typeform subjects scoped to their form', () => {
    const payload = {
      form_response: {
        form_id: 'form42',
        token: 'response1',
        submitted_at: '2026-12-01T00:00:00Z',
        hidden: { member: 'hot' },
      },
    };
    expect(
      inboundJobGroup(
        input({
          config: {
            connector: 'piece:typeform',
            form_mode: 'all',
            form_overrides: { form42: { identity_field: 'member' } },
          },
          payload,
        }),
      ),
    ).toBe(hashed('form:form42:respondent:hot'));
  });

  it('queues Slack export pages one at a time per connection', () => {
    const page = (id: string) =>
      inboundJobGroup(
        input({ adapter: 'slack-export', payload: { activities: [{ identityExternalId: id }] } }),
      );
    expect(page('U1')).toBe(page('U2'));
    expect(page('U1')).toBe(hashed('#slack-export-upload'));
    expect(
      inboundJobGroup(
        input({
          adapter: 'slack-export',
          connectionId: '00000000-0000-4000-8000-0000000000ff',
          payload: { activities: [{ identityExternalId: 'U1' }] },
        }),
      ),
    ).not.toBe(page('U1'));
  });

  it('reads prepared pages in fragment, activity, then auxiliary identity order', () => {
    for (const adapter of ['csv-upload', 'usage-deferred']) {
      expect(
        inboundJobGroup(
          input({
            adapter,
            payload: {
              fragments: [{ externalId: 'hot' }],
              activities: [{ identityExternalId: 'other' }],
            },
          }),
        ),
      ).toBe(hashed('hot'));
      expect(
        inboundJobGroup(
          input({ adapter, payload: { activities: [{ identityExternalId: 'hot' }] } }),
        ),
      ).toBe(hashed('hot'));
      expect(
        inboundJobGroup(input({ adapter, payload: { presence: [{ externalId: 'hot' }] } })),
      ).toBe(hashed('hot'));
    }
  });

  it('normalizes NULs like ingestion and handles byte-stored JSON', () => {
    expect(
      inboundJobGroup(
        input({
          kind: 'slack',
          payload: null,
          rawPayload: Buffer.from(
            JSON.stringify({ event: { type: 'message', user: 'U\u000042' } }),
          ),
        }),
      ),
    ).toBe(hashed('U42'));
  });

  it.each([null, {}, { users: [] }, { id: 'delivery-only' }, { users: [{ id: {} }] }])(
    'leaves subjectless or malformed deliveries ungrouped: %j',
    (payload) => {
      expect(inboundJobGroup(input({ payload }))).toBeUndefined();
    },
  );
  it('does not turn unknown events or invalid bytes into one catch-all group', () => {
    expect(
      inboundJobGroup(
        input({
          kind: 'github',
          headers: { 'x-github-event': 'ping' },
          payload: { sender: { id: 42 } },
        }),
      ),
    ).toBeUndefined();
    expect(inboundJobGroup(input({ rawPayload: Buffer.from('{broken') }))).toBeUndefined();
    expect(inboundJobGroup(input({ adapter: 'future-format' }))).toBeUndefined();
  });

  it('keeps the strict payload and one receipt-id singleton key per delivery in both queues', () => {
    for (const name of ['ingest.inbound', 'piece.inbound']) {
      const job = inboundJobs({ name, dispatch: async () => {} }).process;
      expect(job.work).toMatchObject({ localConcurrency: 8, groupConcurrency: 1 });
      for (const extra of [{}, { busyDeferrals: 1 }, { capDeferrals: 1 }]) {
        const payload = InboundJobPayload.parse({
          workspaceId: connectionId,
          id: connectionId,
          ...extra,
        });
        // Deferral counts travel in the payload; the key stays the receipt id (PR 466).
        expect(job.sendOptions?.(payload)?.singletonKey).toBe(connectionId);
      }
      expect(
        job.sendOptions?.({ workspaceId: connectionId, id: connectionId })?.group,
      ).toBeUndefined();
    }
  });
});
