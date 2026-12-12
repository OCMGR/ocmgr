import type { TenantTx } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';
import type { EventsClient } from '../src/outpost.js';
import { publishEvent } from '../src/publish.js';
import { redactedEventPayload } from '../src/redaction.js';

const at = new Date('2026-09-22T00:00:00Z');
const state = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));
vi.mock('../src/log.js', () => ({
  getEvent: vi.fn(async () => state.row),
  markAttempted: vi.fn(async () => 1),
  markFailed: vi.fn(),
  markPublished: vi.fn(),
}));
it('keeps only the envelope and all member references during erasure', () => {
  const payload = {
    event_id: 'event',
    member_id: 'survivor',
    merged_member_ids: ['erased'],
    new_member_ids: ['split'],
    profile: { name: 'Ada', emails: ['private@example.org'] },
    tags: ['customer'],
    segment_filter: { field: 'activity.count', op: 'gte', value: 5 },
    organisation_set_filter: { field: 'organisation.members', op: 'gte', value: 3 },
    tags_added: ['Champion'],
    tags_removed: ['Helper'],
    tag_ids_added: ['tag'],
    tag_ids_removed: ['tag'],
    segments_entered: [{ segment_id: 'segment', segment_name: 'Champions' }],
    segments_left: [{ segment_id: 'segment', segment_name: 'Helpers' }],
    profile_fields: ['title'],
    custom_fields: { secret: 'value' },
  };
  expect(redactedEventPayload(payload, at)).toEqual({
    event_id: 'event',
    member_id: 'survivor',
    merged_member_ids: ['erased'],
    new_member_ids: ['split'],
    redacted_at: at.toISOString(),
  });
});
it('publishes the redacted form of an event erased after enqueue, without a Common Room copy', async () => {
  state.row = {
    id: 'event',
    topic: 'member.updated',
    occurredAt: at,
    publishedAt: null,
    redactedAt: at,
    payload: { member_id: 'member', profile: { name: 'Ada' } },
  };
  const execute = vi.fn(async () => ({}));
  const publish = vi.fn();
  const tx = { execute } as unknown as TenantTx;
  const result = await publishEvent((fn) => fn(tx), 'workspace', 'event', {
    publish,
  } as unknown as EventsClient);
  expect(result.status).toBe('published');
  expect(publish).toHaveBeenCalledExactlyOnceWith({
    id: 'event',
    workspaceId: 'workspace',
    topic: 'member.updated',
    occurredAt: at,
    data: { member_id: 'member', redacted_at: at.toISOString() },
  });
});
it.each([
  { automatic: true, interest: false, copies: 1 },
  { automatic: true, interest: true, copies: 2 },
  { automatic: false, interest: false, copies: 2 },
])(
  'applies the automatic copy policy and keeps explicit recovery: %j',
  async ({ automatic, interest, copies }) => {
    state.row = {
      id: 'event',
      topic: 'member.created',
      occurredAt: at,
      publishedAt: null,
      redactedAt: null,
      payload: {
        event_id: 'event',
        workspace_id: 'workspace',
        occurred_at: at.toISOString(),
        member_id: 'member',
        sources: ['github'],
        profile: { name: 'Ada' },
      },
    };
    const sent: string[] = [];
    const hasCommonRoomDestination = vi.fn(async () => interest);
    const current: NonNullable<EventsClient['publishCurrent']> = async (_ws, read, options) => {
      const input = await read();
      if (input) {
        if (input.id.endsWith('.commonroom')) expect(options?.freshDestinations).toBe(true);
        sent.push(input.id);
      }
      return null;
    };
    const client = { hasCommonRoomDestination, publishCurrent: current } as unknown as EventsClient;
    const result = await publishEvent(
      (fn) => fn({} as TenantTx),
      'workspace',
      'event',
      client,
      automatic ? { automaticJobId: 'owner' } : {},
    );
    expect(result.status).toBe('published');
    expect(sent).toEqual(copies === 2 ? ['event', 'event.commonroom'] : ['event']);
    expect(hasCommonRoomDestination).toHaveBeenCalledTimes(automatic ? 1 : 0);
  },
);
