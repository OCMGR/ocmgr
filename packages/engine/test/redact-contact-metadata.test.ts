import { link, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runQuery } from '../src/analytics.js';
import { getInbound, listInbound, processInbound, recordInbound } from '../src/inbound.js';
import { ingest } from '../src/ingest.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('erasure of source metadata', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['plain', 'hex'])(
    'removes %s metadata from an attributable inbound receipt and activity',
    async (encoding) => {
      const ws = await seedWorkspace(t.system);
      const contact = 'ada@example.com';
      const sourceMarker = `erased:${encoding === 'hex' ? Buffer.from(contact).toString('hex').padEnd(64, '0') : contact}`;
      const receipt = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'generic');
        return recordInbound(tx, {
          connectionId,
          verified: true,
          adapter: 'push',
          providerEventId: `delivery-${contact}`,
          headers: {
            'content-type': `application/json; subject=${contact}`,
            'x-ocmgr-provider-event': `contact-${contact}`,
          },
          raw: Buffer.from(
            JSON.stringify({
              users: [{ id: 'account', email: contact }],
              activities: [
                {
                  id: 'activity',
                  userId: 'account',
                  type: sourceMarker,
                  ref: sourceMarker,
                  occurredAt: '2026-09-10T00:00:00Z',
                },
              ],
            }),
          ),
        });
      });
      await processInbound(t.db, ws, receipt.inbound_event_id);
      const [identity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.identities));
      if (!identity) throw new Error('missing ingested identity');
      await redactMember(t.db, ws, {
        memberId: identity.memberId,
        reason: 'erasure',
        actor: { type: 'system' },
      });
      const result = await t.db.tenant(ws, async (tx) => ({
        detail: await getInbound(tx, receipt.inbound_event_id),
        list: await listInbound(tx),
        stored: await tx.select().from(schema.inboundEvents),
        activity: await tx.select().from(schema.activityEvents),
      }));
      expect(result.detail.redacted).toBe(true);
      expect(result.stored[0]?.payload).toBeNull();
      expect(JSON.stringify(result.detail)).not.toContain(contact);
      expect(JSON.stringify(result.list)).not.toContain(contact);
      expect(JSON.stringify(result.stored[0]?.headers)).not.toContain(contact);
      expect(result.activity[0]?.type).toMatch(/^erased:[0-9a-f]{64}$/);
      expect(result.activity[0]?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
      expect(result.activity[0]?.type).not.toBe(sourceMarker);
      expect(result.activity[0]?.ref).not.toBe(sourceMarker);
      expect(result.stored[0]?.providerEventId).toBe(`delivery-${contact}`);
      expect(result.detail.providerEventId).toBe(`erased:${receipt.inbound_event_id}`);
      const stored = result.stored[0];
      if (!stored) throw new Error('missing receipt');
      // An old worker finishing cannot restore erased header/error metadata.
      await t.superuser.query(
        'update inbound_events set headers=$1, content_type=$2, error=$3 where id=$4',
        [{ 'x-ocmgr-provider-event': contact }, contact, contact, stored.id],
      );
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.inboundEvents))).toMatchObject([
        { headers: {}, contentType: 'application/octet-stream', error: null },
      ]);
      // Simulate a receipt erased by the previous release. Reads immediately
      // withhold its old metadata; rerunning erasure repairs its retained bytes.
      await t.superuser.query(
        'alter table inbound_events disable trigger inbound_events_redaction_guard',
      );
      try {
        await t.superuser.query(
          'update inbound_events set headers=$1, content_type=$2, error=$3 where id=$4',
          [{ 'x-ocmgr-provider-event': contact }, contact, contact, stored.id],
        );
      } finally {
        await t.superuser.query(
          'alter table inbound_events enable trigger inbound_events_redaction_guard',
        );
      }
      expect(
        JSON.stringify(await t.db.tenant(ws, (tx) => getInbound(tx, stored.id))),
      ).not.toContain(contact);
      const repeated = await redactMember(t.db, ws, {
        memberId: identity.memberId,
        reason: 'repeat erasure',
        actor: { type: 'system' },
      });
      expect(repeated.inboundEvents).toBe(0);
      const repaired = await t.db.tenant(ws, async (tx) => ({
        receipt: (await tx.select().from(schema.inboundEvents))[0],
        activity: (await tx.select().from(schema.activityEvents))[0],
        duplicate: await recordInbound(tx, {
          connectionId: stored.connectionId,
          providerEventId: stored.providerEventId,
          verified: true,
          raw: Buffer.from('{}'),
        }),
      }));
      expect(repaired.receipt).toMatchObject({
        headers: {},
        contentType: 'application/octet-stream',
        error: null,
        redactedAt: stored.redactedAt,
      });
      // Marker syntax never authenticates an earlier erasure: a repeat re-keys
      // retained strings too, while preserving receipt/deduplication identity.
      expect(repaired.activity?.type).not.toBe(result.activity[0]?.type);
      expect(repaired.activity?.ref).not.toBe(result.activity[0]?.ref);
      expect(repaired.activity?.type).toMatch(/^erased:[0-9a-f]{64}$/);
      expect(repaired.activity?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
      expect(repaired.duplicate).toMatchObject({ duplicate: true, inbound_event_id: stored.id });
    },
  );

  it('erases types on a twin held by another live member, including analytics reads', async () => {
    const ws = await seedWorkspace(t.system);
    const contact = 'Ada Lovelace joined';
    const owner = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'github');
      const second = await seedConnection(tx, 'github');
      // Two organisations: both know the same account, and each stores its own activity.
      for (const [id, org] of [
        [first, 'one'],
        [second, 'two'],
      ] as const)
        await tx
          .update(schema.connections)
          .set({ config: { org } })
          .where(eq(schema.connections.id, id));
      for (const connectionId of [first, second]) {
        const runId = await seedIngestRun(tx, connectionId);
        await ingest(tx, {
          connectionId,
          ingestRunId: runId,
          fragments: [],
          activities: (connectionId === first ? ['account'] : ['account', 'other']).map(
            (externalId) => ({
              source: 'github',
              connectionId,
              externalId: `event-${externalId}`,
              identityExternalId: externalId,
              type: externalId === 'account' ? contact : 'comment',
              occurredAt: '2026-09-10T00:00:00Z',
              payload: {},
            }),
          ),
        });
      }
      const rows = await tx.select().from(schema.identities);
      const twin = rows.find((r) => r.connectionId === second && r.externalId === 'account');
      const other = rows.find((r) => r.externalId === 'other');
      const mine = rows.find((r) => r.connectionId === first);
      if (!twin || !other || !mine) throw new Error('missing identity');
      await link(tx, twin.id, other.id, {
        confidence: 1,
        method: 'manual',
        createdBy: { type: 'system' },
      });
      return mine.memberId;
    });
    await redactMember(t.db, ws, { memberId: owner, reason: 'erase', actor: { type: 'system' } });
    const types = await runQuery(t.db, ws, { sql: 'select type from analytics.activity' });
    expect(JSON.stringify(types.rows)).not.toContain(contact);
    expect(types.rows).toContainEqual({ type: 'comment' });
    const erased = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.externalId, 'event-account')),
    );
    expect(erased).toHaveLength(2);
    expect(erased[0]?.type).toMatch(/^erased:[0-9a-f]{64}$/);
    expect(erased[0]?.type).toBe(erased[1]?.type);
  });
});
