import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { mcpEventEnvelope, recordEvent } from '@ocmgr/events';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createOrganisationSet, createSegment } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('event filter recording and MCP privacy', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const member = await run(async (tx) => seedIdentity(tx, await seedConnection(tx)));
    return { ws, run, member };
  }

  it('does not publish text embedded in a valid date literal', async () => {
    const { run, member } = await fixture();
    await run((tx) =>
      tx
        .update(schema.identities)
        .set({ firstSeen: new Date('2026-01-01T00:00:00Z') })
        .where(eq(schema.identities.id, member.id)),
    );
    const segment = await run((tx) =>
      createSegment(tx, {
        name: 'Before next year',
        definition: {
          filter: {
            field: 'contact.first_seen',
            op: 'before',
            value: '2099-01-01 (alice@example.com)',
          },
        },
      }),
    );
    const rows = await run((tx) =>
      tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'segment.member_entered')),
    );
    const row = rows.find((r) => r.payload.segment_id === segment.id);
    expect(row).toBeDefined();
    if (!row) throw new Error('No transition');
    const envelope = await run((tx) => mcpEventEnvelope(tx, row, 'https://ocmgr.test'));
    expect(JSON.stringify({ retained: row.payload, envelope })).not.toContain('alice@example.com');
  });

  it.each([false, true])(
    'canonicalizes dates at the MCP boundary independently (organisation=%s)',
    async (organisation) => {
      const { run, member } = await fixture();
      const field = organisation ? 'organisation.first_seen' : 'contact.first_seen';
      const context = organisation ? 'organisation_set_filter' : 'segment_filter';
      const row = await run(async (tx) => {
        const event = await recordEvent(
          tx,
          organisation
            ? {
                topic: 'organisation_set.entered',
                data: { organisation_id: randomUUID(), organisation_set_id: randomUUID() },
              }
            : {
                topic: 'segment.member_entered',
                data: {
                  member_id: member.memberId,
                  segment_id: randomUUID(),
                  segment_name: 'Before',
                  kind: 'filter',
                },
              },
        );
        const [row] = await tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.id, event.id));
        if (!row) throw new Error('No event');
        return row;
      });
      // Bypass recording projection: old retained payloads must be safe too.
      row.payload[context] = { field, op: 'before', value: '2099-01-01 (private message words)' };
      const envelope = await run((tx) => mcpEventEnvelope(tx, row, 'https://ocmgr.test'));
      expect(envelope.data[context]).toEqual({
        field,
        op: 'before',
        value: '2099-01-01T00:00:00.000Z',
      });
    },
  );

  it('canonicalizes organisation filter dates when recording transitions', async () => {
    const { run, member } = await fixture();
    await run(async (tx) => {
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:company.dev',
          kind: 'email_domain',
          name: 'Company',
          memberCount: 1,
          firstSeen: new Date('2026-01-01T00:00:00Z'),
        })
        .returning();
      if (!org) throw new Error('No organisation');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: org.id, memberId: member.memberId });
      await createOrganisationSet(tx, {
        name: 'Before',
        filter: {
          field: 'organisation.first_seen',
          op: 'before',
          value: '2099-01-01 (alice@example.com)',
        },
      });
    });
    const [row] = await run((tx) =>
      tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'organisation_set.entered')),
    );
    expect(row?.payload.organisation_set_filter).toEqual({
      field: 'organisation.first_seen',
      op: 'before',
      value: '2099-01-01T00:00:00.000Z',
    });
  });
});
