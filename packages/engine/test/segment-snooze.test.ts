import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  addToSegment,
  createSegment,
  getSegmentMemberStatus,
  listMembers,
  refreshSegment,
  segmentHistory,
  setSegmentMemberStatus,
} from '../src/index.js';

describe.skipIf(databaseUrl() === null)('segment snooze', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('keeps the intended millisecond for long snooze fractions and retries', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      const segment = await createSegment(tx, { name: 'Follow up' });
      const target = { segment: segment.id, memberIds: [person.memberId] };
      await addToSegment(tx, target);
      for (const snooze_until of ['0000-12-31', '0000-12-31T23:59:59Z']) {
        await expect(setSegmentMemberStatus(tx, { ...target, snooze_until })).rejects.toThrow(
          /0001/,
        );
      }
      const snooze = (fraction: string) =>
        setSegmentMemberStatus(tx, {
          ...target,
          snooze_until: `2030-02-04T10:00:00.${fraction}Z`,
        });
      expect(await snooze('06400000000')).toMatchObject({
        changed: 1,
        snoozedUntil: '2030-02-04T10:00:00.064Z',
      });
      expect(await snooze('064')).toMatchObject({ changed: 0 });
    });
  });
  it('hides snoozed explicit and filter members, preserves statuses and membership kind, and expires or clears', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      const automatic = await createSegment(tx, {
        name: 'Filtered',
        definition: { source: 'github' },
        statuses: [
          {
            key: 'new',
            label: 'New',
            tone: 'accent',
            filter: { field: 'contact.sources', op: 'any_of', value: ['github'] },
          },
        ],
      });
      // seedIdentity always writes sourceKind: 'github', regardless of the
      // connection kind. Seed a real Slack identity so refresh cannot admit it.
      const [outsider] = await tx.insert(schema.members).values({}).returning();
      if (!outsider) throw new Error('Missing outsider fixture');
      await tx.insert(schema.identities).values({
        memberId: outsider.id,
        connectionId: await seedConnection(tx, 'slack'),
        sourceKind: 'slack',
        externalId: 'slack-outsider',
      });
      expect(
        await getSegmentMemberStatus(tx, { segment: automatic.id, memberId: outsider.id }),
      ).toMatchObject({ member: false, kind: null, enteredAt: null });
      const explicit = await createSegment(tx, { name: 'Explicit' });
      await addToSegment(tx, { segment: explicit.id, memberIds: [person.memberId] });
      for (const segment of [automatic.id, explicit.id]) {
        const input = { segment, memberId: person.memberId };
        const before = await getSegmentMemberStatus(tx, input);
        expect(before).toMatchObject({
          member: true,
          kind: segment === automatic.id ? 'filter' : 'explicit',
          enteredAt: expect.any(String),
        });
        const until = new Date(Date.now() + 86_400_000).toISOString();
        expect(await setSegmentMemberStatus(tx, { ...input, snooze_until: until })).toMatchObject({
          status: before.status,
          setByType: before.setByType,
          snoozedUntil: until,
        });
        const history = await segmentHistory(tx, segment, { direction: 'status' });
        expect(history.transitions).toContainEqual(
          expect.objectContaining({
            memberId: person.memberId,
            reason: expect.objectContaining({ snoozedUntil: until }),
            change: { summary: 'snoozed by hand' },
          }),
        );
        const bulk = await setSegmentMemberStatus(tx, {
          segment,
          memberIds: [person.memberId],
          snooze_until: until,
        });
        expect(bulk).not.toHaveProperty('status');
        expect(await getSegmentMemberStatus(tx, input)).toMatchObject({ status: before.status });
        await refreshSegment(tx, segment);
        expect(await getSegmentMemberStatus(tx, { segment, memberId: outsider.id })).toMatchObject({
          member: false,
          kind: null,
          enteredAt: null,
        });
        expect((await listMembers(tx, { segment })).members).toHaveLength(0);
        expect(
          (await listMembers(tx, { segment, showSnoozed: true, include: ['status'] })).members[0],
        ).toMatchObject({ snoozedUntil: until });
        if (before.status)
          expect(
            (await listMembers(tx, { segment, segmentStatus: before.status })).members,
          ).toHaveLength(0);
        await setSegmentMemberStatus(tx, { ...input, snooze_until: null });
        expect(
          (await segmentHistory(tx, segment, { direction: 'status' })).transitions,
        ).toContainEqual(
          expect.objectContaining({
            memberId: person.memberId,
            reason: expect.objectContaining({ beforeSnoozedUntil: until, snoozedUntil: null }),
            change: { summary: 'snooze cleared by hand' },
          }),
        );
        expect((await listMembers(tx, { segment })).members).toHaveLength(1);
        // Already over by the transaction's own clock. Visibility compares with
        // `now()`, which is when this transaction began, so a wall-clock
        // `Date.now() - 1000` is still in the future once the transaction has
        // run for more than a second, as it does under load.
        const [{ over } = { over: '' }] = (
          await tx.execute<{ over: string }>(
            sql`select to_char((now() - interval '1 second') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as over`,
          )
        ).rows;
        await setSegmentMemberStatus(tx, { ...input, snooze_until: over });
        expect((await listMembers(tx, { segment })).members).toHaveLength(1);
      }
      expect(await tx.select().from(schema.segmentMembers)).toHaveLength(1);
    });
  });
});
