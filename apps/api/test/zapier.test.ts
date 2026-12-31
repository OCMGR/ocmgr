import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { link, schema } from '@ocmgr/db';
import { addNote, redactMember } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedWorkspace } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const require = createRequire(import.meta.url);
type Operation = {
  operation: { perform: (z: unknown, bundle: unknown) => Promise<Record<string, unknown>> };
};
const { creates, searches, authentication } = require('../../../deploy/zapier/operations.js') as {
  creates: Record<string, Operation>;
  searches: {
    get_contact: {
      operation: { perform: (z: unknown, b: unknown) => Promise<Record<string, unknown>[]> };
    };
  };
  authentication: { test: (z: unknown, b: unknown) => Promise<Record<string, unknown>> };
};
class ZapError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
}
/** Zapier's own halt: the run stops, nothing is replayed and the Zap stays on. */
class HaltedError extends Error {
  override name = 'HaltedError';
}
describe.skipIf(databaseUrl() === null)('Zapier actions against the real API', () => {
  let h: ApiHarness, id: string, segment: string, tag: string;
  const z = {
    errors: { Error: ZapError, ThrottledError: ZapError, HaltedError },
    request: async (input: {
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: unknown;
      params?: Record<string, string>;
    }) => {
      const url = new URL(input.url);
      for (const [key, value] of Object.entries(input.params ?? {}))
        url.searchParams.set(key, String(value));
      const response = await h.request(url.pathname + url.search, {
        method: input.method,
        headers: input.headers,
        token: null,
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
      });
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        data: await response.json(),
      };
    },
  };
  const bundle = (inputData: Record<string, unknown>, key?: string) => ({
    inputData,
    authData: { baseUrl: 'https://ocmgr.test', apiKey: key ?? h.token },
    meta: { page: 0 },
  });
  const run = (name: string, input: Record<string, unknown>) => {
    const action = creates[name];
    if (!action) throw new Error(`Missing action ${name}`);
    return action.operation.perform(z, bundle(input));
  };
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('authenticates a workspace and adds or updates a stable source account', async () => {
    expect(await authentication.test(z, bundle({}))).toMatchObject({ communityId: h.workspaceId });
    // Every action in this app writes, so a read-only key has to be
    // refused on the connection screen rather than on the first Zap run.
    await expect(authentication.test(z, bundle({}, h.readToken))).rejects.toThrow(/read and write/);
    const input = {
      destinationSourceId: 'zapier-events',
      userId: 'source-1',
      fullName: 'Ada Example',
      email: 'ada@example.test',
      github: 'ada',
      companyDomain: 'example.test',
      city: 'London',
      country: 'United Kingdom',
    };
    const first = await run('add_contact', input);
    id = first.id as string;
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect((await run('add_contact', input)).id).toBe(id);
    expect((await run('add_contact', { ...input, fullName: 'Ada Updated' })).id).toBe(id);
    const contacts = await searches.get_contact.operation.perform(
      z,
      bundle({ lookupType: 'email', lookupValue: 'ada@example.test' }),
    );
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({
      id,
      fullName: 'Ada Updated',
      organization_domain: 'example.test',
      github: 'ada',
      location: { city: 'London', country: 'United Kingdom' },
    });
    expect(await searches.get_contact.operation.perform(z, bundle({ memberId: id }))).toEqual(
      contacts,
    );
    const observations = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.observations).where(eq(schema.observations.field, 'email')),
    );
    expect(observations.every((row) => row.verified === false)).toBe(true);
  });
  it('adds activity once when Zapier retries the same event', async () => {
    const input = {
      destinationSourceId: 'zapier-events',
      userId: 'source-1',
      fullName: 'Ada Updated',
      activityId: 'event-1',
      activityType: 'custom',
      timestamp: '2026-09-11T10:00:00Z',
      url: 'https://example.test/event/1',
    };
    const first = await run('add_activity', input),
      again = await run('add_activity', input);
    expect(again.id).toBe(first.id);
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.activityEvents)),
    ).toHaveLength(1);
  });
  it('supports tags, typed custom fields and segment membership with status', async () => {
    tag = (
      await h.json<{ id: string }>('/v1/tags', {
        method: 'POST',
        body: JSON.stringify({ name: 'champion' }),
      })
    ).id;
    segment = (
      await h.json<{ id: string }>('/v1/segments', {
        method: 'POST',
        body: JSON.stringify({ name: 'Champions' }),
      })
    ).id;
    await h.request(`/v1/members/${id}/custom-fields`, {
      method: 'POST',
      body: JSON.stringify({ field: 'eventCount', value: '1', value_type: 'int' }),
    });
    expect(await run('add_contact_tags', { memberId: id, tags: [tag] })).toMatchObject({
      id,
      tags: [tag],
    });
    expect(
      await run('update_contact_field', { memberId: id, field: 'eventCount', value: '2' }),
    ).toMatchObject({ value: '2' });
    await run('add_contact_to_segment', { memberId: id, segment, status: 'Welcomed' });
    await run('add_contact_to_segment', { memberId: id, segment });
    expect(await h.json(`/v1/segments/${segment}/members/${id}/status`)).toMatchObject({
      status: 'Welcomed',
    });
  });
  it('appends member and segment notes, avoids duplicates, rejects changed replay content', async () => {
    const input = { memberId: id, eventId: 'welcome-1', body: 'Welcome to the community' };
    const first = await run('add_contact_note', input);
    expect((await run('add_contact_note', input)).id).toBe(first.id);
    await expect(run('add_contact_note', { ...input, body: 'Different' })).rejects.toThrow(
      'already used',
    );
    expect(
      await run('add_segment_note', {
        segment,
        eventId: 'summary-1',
        body: 'Plan the next meetup',
      }),
    ).toMatchObject({ targetType: 'segment', targetId: segment });
    expect(await h.json(`/v1/notes?targetType=member&targetId=${id}`)).toMatchObject({
      notes: [{ body: input.body }],
    });
    const readOnly = await h.request('/v1/notes', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({
        targetType: 'member',
        targetId: id,
        body: 'No',
        requestId: 'unauthorized',
      }),
    });
    expect(readOnly.status).toBe(403);
  });
  it('runs the documented CLI commands and rolls back dry runs', async () => {
    const cli = (args: string[]) => {
      const result = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL('../../../packages/cli/dist/bin.js', import.meta.url)),
          ...args,
          '--json',
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, DATABASE_URL: h.t.url, OCMGR_WORKSPACE: h.workspaceId },
        },
      );
      if (result.status !== 0) throw new Error(result.stderr);
      return JSON.parse(result.stdout);
    };
    const before = cli(['notes', 'list', 'member', id]);
    cli([
      'notes',
      'add',
      'member',
      id,
      '--body',
      'Dry-run note',
      '--request-id',
      'dry-run-1',
      '--dry-run',
    ]);
    expect(cli(['notes', 'list', 'member', id])).toEqual(before);
    const status = cli(['segments', 'member-status', segment, id]);
    expect(cli(['segments', 'set-status', segment, id, 'Testing', '--dry-run']).status).toBe(
      'Testing',
    );
    expect(cli(['segments', 'member-status', segment, id])).toEqual(status);
  });
  it('paginates notes and isolates records in another workspace', async () => {
    await run('add_segment_note', { segment, eventId: 'planning-2', body: 'Next planning note' });
    const first = await h.json<{ notes: { id: string }[]; nextCursor: string }>(
      `/v1/notes?targetType=segment&targetId=${segment}&limit=1`,
    );
    expect(first.notes).toHaveLength(1);
    expect(first.nextCursor).toBeDefined();
    const second = await h.json<{ notes: { id: string }[]; nextCursor?: string }>(
      `/v1/notes?targetType=segment&targetId=${segment}&limit=1&cursor=${first.nextCursor}`,
    );
    expect(second.notes).toHaveLength(1);
    expect(second.notes[0]?.id).not.toBe(first.notes[0]?.id);
    expect(second.nextCursor).toBeUndefined();
    // A segment mapped by name must resolve as it does in add_contact_to_segment.
    // Do this after the pagination counts above so it does not change them.
    expect(
      await run('add_segment_note', {
        segment: 'Champions',
        eventId: 'summary-by-name',
        body: 'Named rather than identified',
      }),
    ).toMatchObject({ targetType: 'segment', targetId: segment });
    await expect(
      run('add_segment_note', { segment: 'No Such Segment', eventId: 's2', body: 'x' }),
    ).rejects.toThrow(/No segment is called/);
    const ws = await seedWorkspace(h.t.system, 'zapier-foreign');
    const foreign = await h.t.db.tenant(ws, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('member missing');
      await addNote(tx, {
        targetType: 'member',
        targetId: member.id,
        body: 'Other workspace secret',
        requestId: 'foreign-note',
      });
      return member.id;
    });
    expect((await h.request(`/v1/notes?targetType=member&targetId=${foreign}`)).status).toBe(404);
    await expect(
      run('add_contact_note', { memberId: foreign, eventId: 'not-allowed', body: 'No' }),
    ).rejects.toThrow('No contact');
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.notes).where(eq(schema.notes.memberId, foreign)),
      ),
    ).toEqual([]);
  });
  it('fails explicitly on ambiguous social claims and keeps foreign targets isolated', async () => {
    await run('add_contact', {
      destinationSourceId: 'other-system',
      userId: 'other-ada',
      fullName: 'Another Ada',
      email: 'ada@example.test',
    });
    await expect(
      searches.get_contact.operation.perform(
        z,
        bundle({ lookupType: 'email', lookupValue: 'ada@example.test' }),
      ),
    ).rejects.toThrow('Several people');
    expect(
      await searches.get_contact.operation.perform(
        z,
        bundle({ lookupType: 'email', lookupValue: 'nobody@example.test' }),
      ),
    ).toEqual([]);
    expect((await h.request(`/v1/notes?targetType=member&targetId=${randomUUID()}`)).status).toBe(
      404,
    );
  });
  it('preserves notes on merges, then erases their text without allowing a replay to restore it', async () => {
    const extra = await run('add_contact', {
      destinationSourceId: 'zapier-events',
      userId: 'source-2',
      fullName: 'Ada second',
    });
    const extraId = extra.id as string;
    const fresh = await searches.get_contact.operation.perform(z, bundle({ memberId: extraId }));
    expect(fresh[0]?.last_active).toBeUndefined();
    await run('add_contact_note', {
      memberId: extraId,
      eventId: 'second-note',
      body: 'Second account note',
    });
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const a = await tx.select().from(schema.identities).where(eq(schema.identities.memberId, id));
      const b = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.memberId, extraId));
      await link(tx, a[0]?.id as string, b[0]?.id as string, {
        method: 'manual',
        confidence: 1,
        createdBy: { type: 'user' },
        evidence: {},
        pinned: false,
      });
    });
    const after = await searches.get_contact.operation.perform(z, bundle({ memberId: id }));
    const survivor = after[0]?.id as string;
    expect(
      (await h.json<{ notes: unknown[] }>(`/v1/notes?targetType=member&targetId=${survivor}`))
        .notes,
    ).toHaveLength(2);
    const erased = await redactMember(h.t.db, h.workspaceId, {
      memberId: survivor,
      reason: 'test erasure',
    });
    await expect(
      run('add_contact_note', {
        memberId: id,
        eventId: 'welcome-1',
        body: 'Welcome to the community',
      }),
    ).rejects.toMatchObject({
      // A halt, not an error: Autoreplay would only get the same 409 again,
      // and errored runs are what switch a Zap off.
      name: 'HaltedError',
      message: expect.stringContaining(`member ${survivor} was erased on ${erased.redactedAt}`),
    });
    const refusals = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.write_refused')),
    );
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.actorId?.replaceAll('-', '')).toBe(h.token.split('_')[2]);
    expect(refusals[0]).toMatchObject({
      actorType: 'api',
      before: null,
      after: null,
      subjects: {
        memberId: survivor,
        erased_at: erased.redactedAt,
        surface: 'zapier',
        path: 'POST /v1/notes',
      },
    });
    expect(JSON.stringify(refusals)).not.toMatch(/Welcome|welcome-1/);
    const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.notes).where(eq(schema.notes.memberId, survivor)),
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.body === null && row.redactedAt !== null)).toBe(true);
    await expect(
      h.t.db.tenant(h.workspaceId, (tx) => tx.update(schema.notes).set({ body: 'restore' })),
    ).rejects.toThrow();
    // The source signal actions reach /community/v1. A tombstoned source ID
    // must not produce a 500, which Zapier would replay.
    for (const [action, input] of [
      [
        'add_contact',
        { destinationSourceId: 'zapier-events', userId: 'source-1', fullName: 'Ada' },
      ],
      [
        'add_activity',
        {
          destinationSourceId: 'zapier-events',
          userId: 'source-1',
          activityId: 'after-erasure',
          activityType: 'post',
          timestamp: '2026-09-25T10:00:00Z',
        },
      ],
    ] as const)
      await expect(run(action, input), action).rejects.toMatchObject({
        name: 'HaltedError',
        message: expect.stringContaining(`member ${survivor} was erased on ${erased.redactedAt}`),
      });
  });
  it('keeps the original first sighting when two activities fall in one millisecond', async () => {
    const signal = {
      destinationSourceId: 'zapier-events',
      userId: 'precise-contact',
      fullName: 'Precise Contact',
      activityType: 'custom',
    };
    const early = '2025-01-02T00:00:00.615002Z';
    const late = '2025-01-02T00:00:00.615702Z';
    const { memberId } = await run('add_activity', {
      ...signal,
      activityId: 'later',
      timestamp: late,
    });
    await run('add_activity', { ...signal, activityId: 'earlier', timestamp: early });
    const contacts = await searches.get_contact.operation.perform(z, bundle({ memberId }));
    expect(contacts).toMatchObject([{ first_seen: early, last_active: late }]);
    expect(await h.json(`/v1/members/${memberId}`)).toMatchObject({
      firstSeen: early,
      identities: [{ firstSeen: early }],
    });
  });
});
