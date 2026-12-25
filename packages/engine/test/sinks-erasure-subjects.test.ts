/**
 * Which CRM copies an erasure redacts after an undone merge (ADR 0031, ADR
 * 0016).
 *
 * A sink record is keyed on our member id, so a person who was wrongly merged
 * and then split apart has a copy under each id they have answered to.
 * `member.redacted` is owed to all those copies, and none of anybody else's.
 * `members.merged_into` can still point at the other person after a split,
 * so `erasureSubjects` attributes tombstones by the accounts they held when
 * they died, using the same rule as `redactMember`.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { lockWorkspace, schema } from '@ocmgr/db';
import { setEventsIncludePersonalData } from '@ocmgr/events';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { hubspotConflictReason } from '../src/sinks/hubspot-conflict.js';
import {
  createSink,
  resolveHubspotConflict,
  type SinkRuntime,
  sendSinkTest,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';
import { unmergeLink } from '../src/unmerge.js';

const by = { type: 'user' as const, id: 'tester' };
const tick = () => new Promise((r) => setTimeout(r, 150));

describe.skipIf(databaseUrl() === null)('sink erasure after an undone merge', () => {
  let t: TestDatabase;
  const hubspot = pieceMapping('hubspot');
  const connectorFor = () => createPieceConnector(hubspot, {}) as unknown as Connector;

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `sinks-erasure:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  /**
   * Two people, one account each, a verified HubSpot sink that has sent both
   * of them, then A (less active) merged into B and the merge undone. A's
   * accounts land on a fresh member; A's old id is a tombstone pointing at B.
   * The sink has sent a record under A's old id, under B's, and under A's new
   * one.
   */
  async function wrongMergeUndone() {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: 'ht-test' },
        },
        connectorFor(),
      ),
    );
    const sink = await t.db.tenant(ws, async (tx) => {
      const created = await createSink(tx, {
        name: 'Everyone → HubSpot',
        mapping: 'hubspot',
        connectionId: connection.id,
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, created.id));
      await updateSink(tx, created.id, { enabled: true });
      return created;
    });
    const { ada, bea } = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      return {
        ada: await seedIdentity(tx, source, { activity: 1 }),
        bea: await seedIdentity(tx, source, { activity: 5 }),
      };
    });
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: ada.memberId,
        otherMemberId: bea.memberId,
        reason: 'looked the same',
        actor: by,
      }),
    );
    expect(merged.memberId).toBe(bea.memberId);
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    // The copies below are sent after the split, not within the erasure's
    // clock-skew margin of it, where a copy counts for both sides.
    await tick();
    const adaNow = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, ada.id));
      return row?.memberId as string;
    });
    expect(adaNow).not.toBe(ada.memberId);
    // Everything the merge and the split published is decided about first, so
    // the only redactions below are the erasure's.
    await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    await t.db.tenant(ws, async (tx) => {
      for (const memberId of [ada.memberId, bea.memberId, adaNow]) {
        await tx.insert(schema.sinkDeliveries).values({
          sinkId: sink.id,
          eventId: crypto.randomUUID(),
          memberId,
          status: 'sent',
          farId: `far-${memberId}`,
          sentFields: { ocmgr_name: `copy of ${memberId}` },
        });
      }
    });
    return { ws, sink, adaOld: ada.memberId, adaNow, bea: bea.memberId };
  }

  async function redactedCopies(ws: string, sinkId: string, erase: string) {
    await redactMember(t.db, ws, { memberId: erase, reason: 'erasure request' });
    await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    return t.db.tenant(ws, async (tx) => {
      const redacts = await tx
        .select({ memberId: schema.sinkDeliveries.memberId })
        .from(schema.sinkDeliveries)
        .where(
          and(eq(schema.sinkDeliveries.sinkId, sinkId), eq(schema.sinkDeliveries.action, 'redact')),
        );
      const blank = await tx
        .select({
          memberId: schema.sinkDeliveries.memberId,
          fields: schema.sinkDeliveries.sentFields,
        })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.sinkId, sinkId));
      return {
        redacted: [...new Set(redacts.map((r) => r.memberId as string))].sort(),
        fieldsOf: (id: string) =>
          blank
            .filter((r) => r.memberId === id)
            .map((r) => JSON.stringify(r.fields ?? {}))
            .join(''),
      };
    });
  }

  it('a conflict identifies only this sink’s proven retired contacts, without modifying records', async () => {
    const f = await wrongMergeUndone();
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ farId: '4207' })
        .where(
          and(
            eq(schema.sinkDeliveries.sinkId, f.sink.id),
            eq(schema.sinkDeliveries.memberId, f.adaOld),
          ),
        ),
    );
    const reason = await t.db.tenant(f.ws, (tx) =>
      hubspotConflictReason(tx, f.sink.id, f.adaNow, '409 [CONFLICT]: record conflict'),
    );
    expect(reason).toContain(`4207 (Datum ${f.adaOld})`);
    expect(reason).not.toContain(f.bea);
    expect(reason).toContain('Resolve the conflict in HubSpot, then send this member again');
    expect(reason).toContain('will not merge or re-key contacts by email');
    const otherWorkspace = await seedWorkspace(t.system);
    const isolated = await t.db.tenant(otherWorkspace, (tx) =>
      hubspotConflictReason(tx, f.sink.id, f.adaNow, '409: record conflict'),
    );
    expect(isolated).not.toContain('4207');
    expect(isolated).not.toContain(f.adaOld);
    const survivor = await t.db.tenant(f.ws, (tx) =>
      hubspotConflictReason(tx, f.sink.id, f.bea, '409: record conflict'),
    );
    expect(survivor).not.toContain(f.adaOld);
    const unchanged = await t.db.tenant(f.ws, (tx) =>
      tx
        .select()
        .from(schema.sinkDeliveries)
        .where(
          and(
            eq(schema.sinkDeliveries.sinkId, f.sink.id),
            eq(schema.sinkDeliveries.memberId, f.adaOld),
          ),
        ),
    );
    expect(unchanged).toEqual(
      expect.arrayContaining([expect.objectContaining({ farId: '4207', status: 'sent' })]),
    );
  });

  it('never copies arbitrary provider record text into a conflict hint', async () => {
    const f = await wrongMergeUndone();
    const reason = await t.db.tenant(f.ws, (tx) =>
      hubspotConflictReason(tx, f.sink.id, f.adaNow, '409: record conflict'),
    );
    expect(reason).not.toContain(`far-${f.adaOld}`);
    expect(reason).not.toContain('Previously linked retired contacts');
  });

  it('erasing A redacts A’s pre-merge copy and A’s current one, and not B’s', async () => {
    const f = await wrongMergeUndone();
    const out = await redactedCopies(f.ws, f.sink.id, f.adaNow);
    expect(out.redacted).toEqual([f.adaOld, f.adaNow].sort());
    expect(out.fieldsOf(f.adaOld)).not.toContain('copy of');
    expect(out.fieldsOf(f.bea)).toContain(`copy of ${f.bea}`);
  });

  it('erasing B redacts B’s copy and leaves A’s pre-merge copy alone', async () => {
    const f = await wrongMergeUndone();
    const out = await redactedCopies(f.ws, f.sink.id, f.bea);
    expect(out.redacted).toEqual([f.bea]);
    expect(out.fieldsOf(f.adaOld)).toContain(`copy of ${f.adaOld}`);
    expect(out.fieldsOf(f.adaNow)).toContain(`copy of ${f.adaNow}`);
  });

  /*
   * The event is swept after the erasure, perhaps long after. The erased
   * member's accounts are the ones the event names, not whatever its id holds
   * by then: a later merge onto that id brings somebody else's accounts, and
   * their pre-merge copy is not the erased person's.
   */
  it('reads the erased accounts from the event, not from what the id holds at sweep time', async () => {
    const f = await wrongMergeUndone();
    await redactMember(t.db, f.ws, { memberId: f.adaNow, reason: 'erasure request' });
    // Before the sweep, somebody merges B onto the erased member's id by hand.
    await t.db.tenant(f.ws, async (tx) => {
      const moved = (
        await tx
          .select({ id: schema.identities.id })
          .from(schema.identities)
          .where(eq(schema.identities.memberId, f.bea))
      ).map((r) => r.id);
      await tx
        .update(schema.members)
        .set({ status: 'tombstone', mergedInto: f.adaNow })
        .where(eq(schema.members.id, f.bea));
      await tx
        .update(schema.identities)
        .set({ memberId: f.adaNow })
        .where(eq(schema.identities.memberId, f.bea));
      await tx.insert(schema.auditEvents).values({
        action: 'member.merged',
        actorType: 'user',
        subjects: { survivor: f.adaNow, loser: f.bea, moved },
      });
    });
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    const redacted = await t.db.tenant(f.ws, async (tx) =>
      tx
        .select({ memberId: schema.sinkDeliveries.memberId })
        .from(schema.sinkDeliveries)
        .where(
          and(
            eq(schema.sinkDeliveries.sinkId, f.sink.id),
            eq(schema.sinkDeliveries.action, 'redact'),
          ),
        ),
    );
    expect([...new Set(redacted.map((r) => r.memberId))].sort()).toEqual(
      [f.adaOld, f.adaNow].sort(),
    );
  });
  async function recoveryFixture() {
    const f = await wrongMergeUndone();
    const deliveryId = await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      await tx
        .update(schema.memberProfiles)
        .set({ attrs: { name: 'Ada', email: 'ada@example.test' } })
        .where(eq(schema.memberProfiles.memberId, f.adaNow));
      await tx
        .update(schema.sinkDeliveries)
        .set({ status: 'skipped', lastError: 'fixture completed' })
        .where(
          and(
            eq(schema.sinkDeliveries.sinkId, f.sink.id),
            eq(schema.sinkDeliveries.status, 'pending'),
          ),
        );
      await tx
        .update(schema.sinkDeliveries)
        .set({ farId: '4207' })
        .where(
          and(
            eq(schema.sinkDeliveries.sinkId, f.sink.id),
            eq(schema.sinkDeliveries.memberId, f.adaOld),
            eq(schema.sinkDeliveries.status, 'sent'),
          ),
        );
      const [row] = await tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: f.sink.id,
          eventId: crypto.randomUUID(),
          memberId: f.adaNow,
          action: 'upsert',
          status: 'skipped',
          attempts: 1,
          lastError: '409 [CONFLICT]: record conflict',
        })
        .returning();
      if (!row) throw new Error('missing fixture delivery');
      return row.id;
    });
    const contact = {
      id: '4207',
      archived: false,
      updatedAt: '2026-11-01T10:00:00.000Z',
      properties: {
        email: 'ada@example.test',
        ocmgr_member_id: f.adaOld,
        ocmgr_merged_into: f.bea,
        staff_note: 'keep this',
      },
    };
    const calls: { method: string; path: string; body: unknown }[] = [];
    let patchFailure = false;
    let ambiguousFailure = false;
    let afterRead: (() => Promise<void>) | undefined;
    let clock = new Date('2026-11-01T10:00:10.000Z');
    const runtime: SinkRuntime = {
      connectorFor,
      actor: by,
      now: () => clock,
      invoke: (async (_mapping: unknown, invocation: { propsValue?: Record<string, unknown> }) => {
        const props = invocation.propsValue ?? {};
        const method = String(props.method);
        const path = String((props.url as { url: string }).url);
        const body = (props.body as { data?: unknown } | undefined)?.data;
        calls.push({ method, path, body });
        if (method === 'GET') await afterRead?.();
        if (method === 'PATCH' && (!patchFailure || ambiguousFailure)) {
          contact.properties.email = '';
          contact.updatedAt = '2026-11-01T10:01:00.000Z';
        }
        return {
          ok: true,
          store: {},
          result: {
            status: method === 'PATCH' && patchFailure ? 503 : 200,
            body: path.endsWith('/batch/upsert')
              ? { results: [{ id: '4208' }] }
              : structuredClone(contact),
          },
        };
      }) as NonNullable<SinkRuntime['invoke']>,
    };
    const input = {
      delivery_id: deliveryId,
      retired_member_id: f.adaOld,
      retired_contact_id: '4207',
      dry_run: true,
      confirm: false,
    };
    return {
      ...f,
      input,
      contact,
      calls,
      runtime,
      onRead: (callback: () => Promise<void>) => {
        afterRead = callback;
      },
      advance: () => {
        clock = new Date(clock.getTime() + 61000);
      },
      failPatch: (value: boolean, ambiguous = false) => {
        patchFailure = value;
        ambiguousFailure = ambiguous;
      },
    };
  }

  it('recognises the same HubSpot recovery on retry with differently cased UUIDs', async () => {
    const f = await recoveryFixture();
    const request = { ...f.input, expected_sink_id: f.sink.id };
    const upper = {
      ...request,
      delivery_id: request.delivery_id.toUpperCase(),
      retired_member_id: request.retired_member_id.toUpperCase(),
      expected_sink_id: f.sink.id.toUpperCase(),
    };
    const preview = await resolveHubspotConflict(t.db, f.ws, upper, f.runtime);
    expect(preview).toMatchObject({ status: 'preview', retiredMemberId: f.adaOld });
    const confirm = {
      dry_run: false,
      confirm: true,
      expected_updated_at: preview.providerUpdatedAt,
    };
    const result = await resolveHubspotConflict(t.db, f.ws, { ...request, ...confirm }, f.runtime);
    expect(result.status).toBe('cleared');
    const count = f.calls.length;
    expect(
      await resolveHubspotConflict(t.db, f.ws, { ...upper, ...confirm }, f.runtime),
    ).toMatchObject({ status: 'cleared' });
    expect(f.calls).toHaveLength(count);
  });

  it('previews and confirms only a proven retired email clear, preserves the conflict and retries the fresh member ID', async () => {
    const f = await recoveryFixture();
    const preview = await resolveHubspotConflict(t.db, f.ws, f.input, f.runtime);
    expect(preview).toMatchObject({
      status: 'preview',
      memberId: f.adaNow,
      retiredMemberId: f.adaOld,
      retiredContactId: '4207',
      mergedIntoMemberId: f.bea,
    });
    expect(JSON.stringify(preview)).not.toContain('ada@example.test');
    expect(f.calls.map((call) => call.method)).toEqual(['GET']);
    const confirmed = {
      ...f.input,
      dry_run: false,
      confirm: true,
      expected_updated_at: preview.providerUpdatedAt,
    };
    expect((await resolveHubspotConflict(t.db, f.ws, confirmed, f.runtime)).status).toBe('cleared');
    expect(f.calls.filter((call) => call.method === 'PATCH')).toEqual([
      {
        method: 'PATCH',
        path: '/crm/v3/objects/contacts/4207',
        body: { properties: { email: '' } },
      },
    ]);
    expect(f.contact.properties).toEqual({
      email: '',
      ocmgr_member_id: f.adaOld,
      ocmgr_merged_into: f.bea,
      staff_note: 'keep this',
    });
    const beforeReplay = f.calls.length;
    expect(await resolveHubspotConflict(t.db, f.ws, confirmed, f.runtime)).toMatchObject({
      status: 'cleared',
      replayed: true,
    });
    expect(f.calls).toHaveLength(beforeReplay);
    const sent = await sendSinkTest(t.db, f.ws, f.sink.id, f.adaNow, f.runtime);
    expect(sent.status).toBe('sent');
    expect(f.calls.at(-1)?.body).toMatchObject({
      inputs: [{ id: f.adaNow, idProperty: 'ocmgr_member_id' }],
    });
    const kept = await t.db.tenant(f.ws, async (tx) => ({
      original: await tx
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, f.input.delivery_id)),
      audit: await tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'sink.hubspot_conflict_resolved')),
    }));
    expect(kept.original[0]).toMatchObject({
      status: 'skipped',
      lastError: '409 [CONFLICT]: record conflict',
      attempts: 1,
    });
    expect(kept.audit).toHaveLength(1);
    expect(JSON.stringify(kept.audit)).not.toContain('ada@example.test');
  });

  it.each(['email', 'missing email', 'id', 'key', 'marker', 'archived', 'version'] as const)(
    'refuses a changed or unreviewed provider %s',
    async (changed) => {
      const f = await recoveryFixture();
      const preview = await resolveHubspotConflict(t.db, f.ws, f.input, f.runtime);
      if (changed === 'email') f.contact.properties.email = 'someone-else@example.test';
      if (changed === 'missing email') Reflect.deleteProperty(f.contact.properties, 'email');
      if (changed === 'id') f.contact.id = '99999';
      if (changed === 'key') f.contact.properties.ocmgr_member_id = f.bea;
      if (changed === 'marker') f.contact.properties.ocmgr_merged_into = f.adaNow;
      if (changed === 'archived') f.contact.archived = true;
      if (changed === 'version') f.contact.updatedAt = '2026-11-01T10:00:01.000Z';
      await expect(
        resolveHubspotConflict(
          t.db,
          f.ws,
          {
            ...f.input,
            dry_run: false,
            confirm: true,
            expected_updated_at: preview.providerUpdatedAt,
          },
          f.runtime,
        ),
      ).rejects.toThrow();
      expect(f.calls.some((call) => call.method === 'PATCH')).toBe(false);
    },
  );

  it('refuses unproven IDs, other tenants and a privacy-withheld current email before provider access', async () => {
    const f = await recoveryFixture();
    await expect(
      resolveHubspotConflict(t.db, f.ws, { ...f.input, retired_contact_id: '99999' }, f.runtime),
    ).rejects.toThrow(/No proven/);
    await expect(
      resolveHubspotConflict(
        t.db,
        f.ws,
        { ...f.input, expected_sink_id: crypto.randomUUID() },
        f.runtime,
      ),
    ).rejects.toThrow(/another destination/);
    const foreign = await seedWorkspace(t.system);
    await expect(resolveHubspotConflict(t.db, foreign, f.input, f.runtime)).rejects.toThrow(
      /original skipped/,
    );
    await t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, false));
    await expect(resolveHubspotConflict(t.db, f.ws, f.input, f.runtime)).rejects.toThrow(/privacy/);
    expect(f.calls).toHaveLength(0);
  });

  it.each(['privacy', 'profile', 'pending'] as const)(
    'rechecks %s changes made while the provider read is in flight',
    async (changed) => {
      const f = await recoveryFixture();
      const preview = await resolveHubspotConflict(t.db, f.ws, f.input, f.runtime);
      f.onRead(async () => {
        await t.db.tenant(f.ws, async (tx) => {
          if (changed === 'privacy') await setEventsIncludePersonalData(tx, false);
          if (changed === 'profile')
            await tx
              .update(schema.memberProfiles)
              .set({ attrs: { name: 'Ada', email: 'updated@example.test' } })
              .where(eq(schema.memberProfiles.memberId, f.adaNow));
          if (changed === 'pending')
            await tx.insert(schema.sinkDeliveries).values({
              sinkId: f.sink.id,
              eventId: crypto.randomUUID(),
              memberId: f.adaNow,
              action: 'upsert',
            });
        });
      });
      await expect(
        resolveHubspotConflict(
          t.db,
          f.ws,
          {
            ...f.input,
            dry_run: false,
            confirm: true,
            expected_updated_at: preview.providerUpdatedAt,
          },
          f.runtime,
        ),
      ).rejects.toThrow();
      expect(f.calls.some((call) => call.method === 'PATCH')).toBe(false);
      expect(f.contact.properties.email).toBe('ada@example.test');
    },
  );

  it('waits out a workspace lock longer than its statement timeout', async () => {
    const f = await recoveryFixture();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = t.db.tenant(f.ws, async (tx) => {
      await lockWorkspace(tx);
      await held;
    });
    const preview = resolveHubspotConflict(t.db, f.ws, f.input, f.runtime);
    await new Promise((resolve) => setTimeout(resolve, 800));
    release();
    await holder;
    await expect(preview).resolves.toMatchObject({ status: 'preview' });
  });

  it('waits for pending deliveries and refuses erased members before provider access', async () => {
    const f = await recoveryFixture();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values({
        sinkId: f.sink.id,
        eventId: crypto.randomUUID(),
        memberId: f.adaNow,
        action: 'upsert',
      }),
    );
    await expect(resolveHubspotConflict(t.db, f.ws, f.input, f.runtime)).rejects.toThrow(
      /pending deliveries/,
    );
    await redactMember(t.db, f.ws, { memberId: f.adaNow, reason: 'fixture erasure' });
    await expect(resolveHubspotConflict(t.db, f.ws, f.input, f.runtime)).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  });

  it.each([false, true])(
    'rechecks a transient clear failure safely (ambiguous write: %s)',
    async (ambiguous) => {
      const f = await recoveryFixture();
      const preview = await resolveHubspotConflict(t.db, f.ws, f.input, f.runtime);
      const confirmed = {
        ...f.input,
        dry_run: false,
        confirm: true,
        expected_updated_at: preview.providerUpdatedAt,
      };
      f.failPatch(true, ambiguous);
      expect(await resolveHubspotConflict(t.db, f.ws, confirmed, f.runtime)).toMatchObject({
        status: 'retry',
        retryAfterSeconds: 60,
      });
      const count = f.calls.length;
      expect((await resolveHubspotConflict(t.db, f.ws, confirmed, f.runtime)).status).toBe('retry');
      expect(f.calls).toHaveLength(count);
      f.advance();
      f.failPatch(false);
      expect((await resolveHubspotConflict(t.db, f.ws, confirmed, f.runtime)).status).toBe(
        ambiguous ? 'already_clear' : 'cleared',
      );
      expect(f.calls.filter((call) => call.method === 'PATCH')).toHaveLength(ambiguous ? 1 : 2);
      const audit = await t.db.tenant(f.ws, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'sink.hubspot_conflict_resolved')),
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]?.subjects).toMatchObject({ farId: f.input.retired_contact_id });
      expect(JSON.stringify(audit)).not.toContain('ada@example.test');
      // A repeat answers from the completed receipt and records nothing more.
      await resolveHubspotConflict(t.db, f.ws, confirmed, f.runtime);
      const again = await t.db.tenant(f.ws, (tx) =>
        tx
          .select({ id: schema.auditEvents.id })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'sink.hubspot_conflict_resolved')),
      );
      expect(again).toHaveLength(1);
    },
  );
});
