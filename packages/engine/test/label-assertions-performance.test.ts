import { randomUUID } from 'node:crypto';
import type { LabelAssertion } from '@ocmgr/core';
import { createDb, schema } from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { applyLabelAssertions, defineCustomField } from '../src/labels.js';
import { createSegment } from '../src/segments.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('batched imported label assignments', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function fixture(size: number) {
    const workspace = await seedWorkspace(t.system);
    const members = Array.from({ length: size }, (_, n) => ({
      id: randomUUID(),
      identity: randomUUID(),
      externalId: `person-${n}`,
    }));
    await t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx);
      await tx.insert(schema.members).values(members.map(({ id }) => ({ id })));
      await tx.insert(schema.identities).values(
        members.map((m) => ({
          id: m.identity,
          memberId: m.id,
          connectionId,
          sourceKind: 'github' as const,
          externalId: m.externalId,
        })),
      );
    });
    return {
      workspace,
      members,
      identities: new Map(members.map((m) => [m.externalId, m.identity])),
    };
  }

  it('chunks a 501-member historical page, preserving exact assignment counts and silent history', async () => {
    const { workspace, members, identities } = await fixture(501);
    const now = new Date('2020-02-03T04:05:06Z');
    const assertions: LabelAssertion[] = members.flatMap((m) => [
      { kind: 'tag', key: 'Champion', externalId: m.externalId },
      { kind: 'segment', key: 'Imported', externalId: m.externalId },
      { kind: 'custom', key: 'language', value: 'Python', externalId: m.externalId },
    ]);
    assertions.push(
      { kind: 'tag', key: 'champion', externalId: 'person-0' },
      { kind: 'segment', key: 'imported', externalId: 'person-0' },
      { kind: 'tag', key: 'unresolved', externalId: 'missing' },
    );
    const measured = measurePool(t.pool);
    const result = await createDb(measured.pool).tenant(workspace, (tx) =>
      applyLabelAssertions(tx, assertions, identities, { historical: true, now }),
    );
    expect(result).toEqual({ tags: 501, segments: 501, customValues: 501, unknownIdentities: 1 });
    const data = await t.db.tenant(workspace, async (tx) => ({
      tags: await tx.select().from(schema.memberTags),
      segments: await tx.select().from(schema.segmentMembers),
      history: await tx.select().from(schema.segmentMemberships),
      values: await tx.select().from(schema.memberCustomValues),
      events: await tx.select().from(schema.outboundEvents),
    }));
    expect(data.tags).toHaveLength(501);
    expect(data.segments).toHaveLength(501);
    expect(data.values).toHaveLength(501);
    expect(data.history).toHaveLength(501);
    expect(
      data.history.every(
        (r) =>
          r.kind === 'explicit' &&
          r.enteredAt.toISOString() === now.toISOString() &&
          r.enteredReason?.by === 'migration.snapshot',
      ),
    ).toBe(true);
    expect(data.events).toHaveLength(0);
    expect(measured.statements.length).toBeLessThan(90);
    measured.statements.length = 0;
    const replay = await createDb(measured.pool).tenant(workspace, (tx) =>
      applyLabelAssertions(tx, assertions, identities, { historical: true, now }),
    );
    expect(replay).toEqual({ tags: 0, segments: 0, customValues: 501, unknownIdentities: 1 });
    expect(
      await t.db.tenant(workspace, (tx) => tx.select().from(schema.segmentMemberships)),
    ).toHaveLength(501);
    expect(measured.statements.length).toBeLessThan(50);
  });

  it('opens the explicit membership an ordinary import asserts, as addToSegment does', async () => {
    // A CSV `segment` column is an explicit add. The mirrored assertion keeps
    // the segment count, member chips and statuses consistent with
    // `segment_members` and `contact.segments`.
    const { workspace, members, identities } = await fixture(2);
    const result = await t.db.tenant(workspace, (tx) =>
      applyLabelAssertions(
        tx,
        members.map((m) => ({
          kind: 'segment' as const,
          key: 'Imported',
          externalId: m.externalId,
        })),
        identities,
      ),
    );
    expect(result.segments).toBe(2);
    const history = await t.db.tenant(workspace, (tx) =>
      tx.select().from(schema.segmentMemberships),
    );
    expect(history.map((r) => r.memberId).sort()).toEqual(members.map((m) => m.id).sort());
    expect(history.every((r) => r.kind === 'explicit' && r.leftAt === null)).toBe(true);
    expect(history.every((r) => r.enteredReason?.by === 'ingest.labels')).toBe(true);
  });

  it('keeps repeated custom writes in order, including delete/recreate and intermediate changes', async () => {
    const { workspace, members, identities } = await fixture(2);
    const member = members[0];
    if (!member) throw new Error('missing seed');
    const field = await t.db.tenant(workspace, async (tx) => {
      const field = await defineCustomField(tx, { key: 'language' });
      await tx.insert(schema.memberCustomValues).values({
        memberId: member.id,
        fieldId: field.id,
        value: 'Python',
        createdAt: new Date('2000-01-01'),
        updatedAt: new Date('2000-01-01'),
      });
      await createSegment(tx, {
        name: 'Python people',
        definition: { filter: { field: 'contact.custom.language', op: 'is', value: 'Python' } },
      });
      return field;
    });
    const before = await t.db.tenant(workspace, (tx) => tx.select().from(schema.outboundEvents));
    const now = new Date('2026-09-20T00:00:00Z');
    const result = await t.db.tenant(workspace, (tx) =>
      applyLabelAssertions(
        tx,
        [
          { kind: 'custom', key: 'language', externalId: member.externalId, value: 'Rust' },
          { kind: 'custom', key: 'language', externalId: member.externalId },
          { kind: 'custom', key: 'language', externalId: member.externalId, value: 'Python' },
          { kind: 'custom', key: 'language', externalId: member.externalId, value: 'Python' },
        ],
        identities,
        { now },
      ),
    );
    expect(result.customValues).toBe(4);
    const [value] = await t.db.tenant(workspace, (tx) =>
      tx
        .select()
        .from(schema.memberCustomValues)
        .where(
          and(
            eq(schema.memberCustomValues.memberId, member.id),
            eq(schema.memberCustomValues.fieldId, field.id),
          ),
        ),
    );
    expect(value?.value).toBe('Python');
    expect(value?.createdAt.getUTCFullYear()).toBeGreaterThan(2000);
    expect(value?.observedAt).toEqual(now);
    // The source's time is `observed_at`; `updated_at` is when it was written
    // here, which an erasure dates the value by.
    expect(value?.updatedAt).not.toEqual(now);
    expect(value?.updatedAt.getTime()).toBeGreaterThanOrEqual(value?.createdAt.getTime() ?? 0);
    const after = await t.db.tenant(workspace, (tx) => tx.select().from(schema.outboundEvents));
    const added = after.filter((r) => !before.some((b) => b.id === r.id));
    expect(added.map((r) => r.topic)).toEqual(['member.updated']);
    await t.db.tenant(workspace, (tx) =>
      applyLabelAssertions(
        tx,
        [{ kind: 'custom', key: 'language', externalId: member.externalId, value: 'Python' }],
        identities,
        { now },
      ),
    );
    expect(
      await t.db.tenant(workspace, (tx) => tx.select().from(schema.outboundEvents)),
    ).toHaveLength(after.length);
  });
});
