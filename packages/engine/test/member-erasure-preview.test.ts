import { SKEW_MS, schema, splitIdentity, type TenantDb } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { finishInterruptedErasures } from '../src/erasure-recovery.js';
import {
  ingest,
  mergeMembers,
  previewMemberErasure,
  recomputeProfiles,
  redactMember,
  setCustomField,
  tagMember,
} from '../src/index.js';
import { rebuildKeys } from '../src/keys.js';

const at = '2026-11-01T10:00:00.000Z';
describe.skipIf(databaseUrl() === null)('guarded member erasure preview', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function fixture() {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId,
        activities: [],
        fragments: ['target', 'bystander'].map((externalId) => ({
          source: 'github',
          connectionId,
          ingestRunId,
          externalId,
          field: 'name',
          value: `${externalId} private name`,
          verified: false,
          observedAt: at,
        })),
      });
      await recomputeProfiles(tx, 'all');
      const rows = await tx.select().from(schema.identities);
      const target = rows.find((row) => row.externalId === 'target');
      const bystander = rows.find((row) => row.externalId === 'bystander');
      if (!target || !bystander) throw new Error('Missing fixture members');
      return { ws, connectionId, target, bystander };
    });
  }
  const preview = (ws: string, id: string) => t.db.tenant(ws, (tx) => previewMemberErasure(tx, id));
  const remaining = (ws: string, identityId: string) =>
    t.db.tenant(
      ws,
      async (tx) =>
        (
          await tx.execute<{ n: string }>(
            sql`select count(*)::text n from observations where identity_id=${identityId}::uuid and value is not null`,
          )
        ).rows[0]?.n,
    );

  it('previews stable counts without returning values or erasing anything', async () => {
    const f = await fixture();
    const first = await preview(f.ws, f.target.memberId);
    expect(first).toEqual({
      memberId: f.target.memberId,
      alreadyErased: false,
      ownIdentities: 1,
      twinIdentities: 0,
      tombstonedMembers: 0,
      historicalMembers: 1,
      scopeVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await preview(f.ws, f.target.memberId)).toEqual(first);
    expect(JSON.stringify(first)).not.toContain('private name');
    expect(await remaining(f.ws, f.target.id)).toBe('1');
  });

  it('refuses a changed digest without any erasure', async () => {
    const f = await fixture();
    await expect(
      redactMember(t.db, f.ws, {
        memberId: f.target.memberId,
        reason: 'test request',
        expectedScopeVersion: '0'.repeat(64),
      }),
    ).rejects.toThrow(/scope changed/);
    expect(await remaining(f.ws, f.target.id)).toBe('1');
    expect(await remaining(f.ws, f.bystander.id)).toBe('1');
  });

  it('erases the approved current scope and leaves the bystander intact', async () => {
    const f = await fixture();
    const checked = await preview(f.ws, f.target.memberId);
    const result = await redactMember(t.db, f.ws, {
      memberId: checked.memberId.toUpperCase(),
      reason: 'synthetic acceptance',
      expectedScopeVersion: checked.scopeVersion,
    });
    expect(result.memberId).toBe(checked.memberId);
    expect(result.observations).toBe(1);
    expect(await remaining(f.ws, f.target.id)).toBe('0');
    expect(await remaining(f.ws, f.bystander.id)).toBe('1');
    const after = await preview(f.ws, checked.memberId);
    expect(after.alreadyErased).toBe(true);
    // A version from before the erasure does not confirm a second run of it.
    await expect(
      redactMember(t.db, f.ws, {
        memberId: checked.memberId,
        reason: 'synthetic repeat',
        expectedScopeVersion: checked.scopeVersion,
      }),
    ).rejects.toThrow(/scope changed/);
  });

  it('refuses a merge between preview and confirmation instead of broadening erasure', async () => {
    const f = await fixture();
    const checked = await preview(f.ws, f.target.memberId);
    await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.target.memberId,
        otherMemberId: f.bystander.memberId,
        reason: 'synthetic merge',
      }),
    );
    await expect(
      redactMember(t.db, f.ws, {
        memberId: checked.memberId,
        reason: 'synthetic acceptance',
        expectedScopeVersion: checked.scopeVersion,
      }),
      // Which id survives a merge isn't fixed, and each side has its own refusal.
    ).rejects.toThrow(/scope changed|was merged into/);
    expect(await remaining(f.ws, f.target.id)).toBe('1');
    expect(await remaining(f.ws, f.bystander.id)).toBe('1');
  });

  it('refuses a newly discovered duplicate source account until it is included in a new preview', async () => {
    const f = await fixture();
    const checked = await preview(f.ws, f.target.memberId);
    await t.db.tenant(f.ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId,
        activities: [],
        fragments: [
          {
            source: 'github',
            connectionId,
            ingestRunId,
            externalId: 'target',
            field: 'name',
            value: 'duplicate private name',
            verified: false,
            observedAt: at,
          },
        ],
      });
      await recomputeProfiles(tx, 'all');
    });
    const expanded = await preview(f.ws, f.target.memberId);
    expect(expanded.twinIdentities).toBe(1);
    expect(expanded.scopeVersion).not.toBe(checked.scopeVersion);
    await expect(
      redactMember(t.db, f.ws, {
        memberId: checked.memberId,
        reason: 'synthetic acceptance',
        expectedScopeVersion: checked.scopeVersion,
      }),
    ).rejects.toThrow(/scope changed/);
    expect(await remaining(f.ws, f.target.id)).toBe('1');
    // The new preview's digest confirms it, tombstoning the twin's only holder.
    expect(expanded.tombstonedMembers).toBe(1);
    const done = await redactMember(t.db, f.ws, {
      memberId: expanded.memberId,
      reason: 'synthetic acceptance',
      expectedScopeVersion: expanded.scopeVersion,
    });
    expect(done.twins).toHaveLength(1);
    expect(done.tombstoned).toHaveLength(1);
    expect(await remaining(f.ws, f.target.id)).toBe('0');
    expect(await remaining(f.ws, done.twins[0]?.identityId as string)).toBe('0');
    expect(await remaining(f.ws, f.bystander.id)).toBe('1');
  });

  it('names the survivor when confirming a member merged away, and confirms from its preview', async () => {
    const f = await fixture();
    const checked = await preview(f.ws, f.target.memberId);
    const merged = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.target.memberId,
        otherMemberId: f.bystander.memberId,
        reason: 'synthetic merge',
      }),
    );
    const [loser, survivor] =
      merged.memberId === f.target.memberId
        ? [f.bystander.memberId, f.target.memberId]
        : [f.target.memberId, f.bystander.memberId];
    await expect(
      redactMember(t.db, f.ws, {
        memberId: loser,
        reason: 'synthetic acceptance',
        expectedScopeVersion: checked.scopeVersion,
      }),
    ).rejects.toThrow(new RegExp(`merged into ${survivor}.*memberId that preview returns`));
    const next = await preview(f.ws, loser);
    expect(next.memberId).toBe(survivor);
    await expect(
      redactMember(t.db, f.ws, {
        memberId: next.memberId,
        reason: 'synthetic acceptance',
        expectedScopeVersion: next.scopeVersion,
      }),
    ).resolves.toMatchObject({ memberId: survivor });
  });

  describe('an erasure interrupted between its two transactions', () => {
    /** `t.db`, whose second transaction does all its work and then rolls back. */
    const interrupted = (): TenantDb => {
      let redacted = false;
      return {
        ...t.db,
        redactor: async (ws, run) => {
          const result = await t.db.redactor(ws, run);
          redacted = true;
          return result;
        },
        // What the erasure reads before its first transaction is not interrupted.
        tenant: (ws, run) =>
          t.db.tenant(ws, async (tx) => {
            const result = await run(tx);
            if (redacted) throw new Error('injected second-transaction failure');
            return result;
          }),
      };
    };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const count = (ws: string, query: ReturnType<typeof sql>) =>
      t.db.tenant(ws, async (tx) => (await tx.execute<{ n: number }>(query)).rows[0]?.n as number);
    const keysOf = (ws: string, id: string) =>
      count(ws, sql`select count(*)::int n from identity_keys where identity_id = ${id}::uuid`);
    const noticesOf = (ws: string, id: string) =>
      t.db.tenant(ws, async (tx) =>
        (
          await tx.execute<{ payload: { identity_ids: string[] } }>(sql`
            select payload from outbound_events
            where topic = 'member.redacted' and payload->>'member_id' = ${id}`)
        ).rows.map((row) => row.payload.identity_ids),
      );
    const tagsOf = (ws: string, memberId: string) =>
      t.db.tenant(ws, async (tx) =>
        (
          await tx.execute<{ name: string }>(sql`
            select t.name from member_tags mt join tags t on t.id = mt.tag_id
            where mt.member_id = ${memberId}::uuid order by t.name`)
        ).rows.map((row) => row.name),
      );

    it('previews its own scope, and confirming finishes the cleanup and the notice', async () => {
      const f = await fixture();
      const { itemId } = await t.db.tenant(f.ws, async (tx) => {
        await rebuildKeys(tx, 'all');
        await tagMember(tx, { memberId: f.target.memberId, tag: 'champion' });
        await setCustomField(tx, { memberId: f.target.memberId, field: 'city', value: 'Leeds' });
        const [a, b] = [f.target.id, f.bystander.id].sort();
        const [item] = await tx
          .insert(schema.reviewItems)
          .values({
            aIdentityId: a as string,
            bIdentityId: b as string,
            score: 0.6,
            logit: 0.4,
            breakdown: { evidence: ['target private name'], signals: [] },
            evidence: ['target private name'],
            status: 'open',
          })
          .returning({ id: schema.reviewItems.id });
        return { itemId: item?.id as string };
      });
      expect(await keysOf(f.ws, f.target.id)).toBeGreaterThan(0);
      const checked = await preview(f.ws, f.target.memberId);
      await expect(
        redactMember(interrupted(), f.ws, {
          memberId: f.target.memberId,
          reason: 'request-1',
          expectedScopeVersion: checked.scopeVersion,
        }),
      ).rejects.toThrow(/injected/);
      // Values are gone; everything the second transaction owed is still there.
      expect(await remaining(f.ws, f.target.id)).toBe('0');
      expect(await keysOf(f.ws, f.target.id)).toBeGreaterThan(0);
      expect(await tagsOf(f.ws, f.target.memberId)).toEqual(['champion']);
      expect(await noticesOf(f.ws, f.target.memberId)).toEqual([]);

      const resumed = await preview(f.ws, f.target.memberId);
      expect(resumed).toMatchObject({ alreadyErased: true, ownIdentities: 1 });
      expect(resumed.scopeVersion).not.toBe(checked.scopeVersion);
      expect(await preview(f.ws, f.target.memberId)).toEqual(resumed);
      const done = await redactMember(t.db, f.ws, {
        memberId: f.target.memberId,
        reason: 'request-1',
        expectedScopeVersion: resumed.scopeVersion,
      });
      expect(done.memberId).toBe(f.target.memberId);
      expect(await keysOf(f.ws, f.target.id)).toBe(0);
      expect(await tagsOf(f.ws, f.target.memberId)).toEqual([]);
      expect(
        await count(
          f.ws,
          sql`select count(*)::int n from member_custom_values where member_id = ${f.target.memberId}::uuid`,
        ),
      ).toBe(0);
      const [item] = await t.db.tenant(f.ws, (tx) =>
        tx.select().from(schema.reviewItems).where(eq(schema.reviewItems.id, itemId)),
      );
      expect(item).toMatchObject({ status: 'stale', evidence: [] });
      expect(await noticesOf(f.ws, f.target.memberId)).toEqual([[f.target.id]]);
      expect(await remaining(f.ws, f.bystander.id)).toBe('1');
    });

    const minutesLater = (n: number) => ({ now: () => new Date(Date.now() + n * 60_000) });
    const erasureRows = (ws: string, id: string) =>
      count(
        ws,
        sql`select count(*)::int n from audit_events
          where action = 'member.redacted' and subjects->>'memberId' = ${id}`,
      );

    it('is finished by the hourly job, once, when nobody runs it again', async () => {
      const f = await fixture();
      await t.db.tenant(f.ws, async (tx) => {
        await rebuildKeys(tx, 'all');
        await tagMember(tx, { memberId: f.target.memberId, tag: 'champion' });
      });
      await expect(
        redactMember(interrupted(), f.ws, { memberId: f.target.memberId, reason: 'request-3' }),
      ).rejects.toThrow(/injected/);

      // It may still be running.
      expect(await finishInterruptedErasures(t.db, [f.ws])).toMatchObject({ finished: 0 });
      expect(await noticesOf(f.ws, f.target.memberId)).toEqual([]);

      expect(await finishInterruptedErasures(t.db, [f.ws], minutesLater(20))).toEqual({
        finished: 1,
        failure: undefined,
      });
      expect(await noticesOf(f.ws, f.target.memberId)).toEqual([[f.target.id]]);
      expect(await keysOf(f.ws, f.target.id)).toBe(0);
      expect(await tagsOf(f.ws, f.target.memberId)).toEqual([]);
      expect(await remaining(f.ws, f.bystander.id)).toBe('1');

      expect(await finishInterruptedErasures(t.db, [f.ws], minutesLater(20))).toEqual({
        finished: 0,
        failure: undefined,
      });
      expect(await erasureRows(f.ws, f.target.memberId)).toBe(2);
    });

    it('is left alone by the hourly job when somebody ran it again meanwhile', async () => {
      const f = await fixture();
      const erase = (db: TenantDb) =>
        redactMember(db, f.ws, { memberId: f.target.memberId, reason: 'request-4' });
      await expect(erase(interrupted())).rejects.toThrow(/injected/);
      // The job has found it, and a person finishes it before the job has the lock.
      let raced = false;
      const racing: TenantDb = {
        ...t.db,
        redactor: async (ws, run) => {
          if (!raced) {
            raced = true;
            await erase(t.db);
          }
          return t.db.redactor(ws, run);
        },
      };
      expect(await finishInterruptedErasures(racing, [f.ws], minutesLater(20))).toEqual({
        finished: 0,
        failure: undefined,
      });
      expect(raced).toBe(true);
      expect(await noticesOf(f.ws, f.target.memberId)).toHaveLength(1);
      expect(await erasureRows(f.ws, f.target.memberId)).toBe(2);
      // Never somebody else, and never a first erasure.
      await expect(
        redactMember(t.db, f.ws, {
          memberId: f.bystander.memberId,
          reason: 'none',
          interruptedBefore: new Date(Date.now() + 60_000),
        }),
      ).rejects.toThrow(/No interrupted erasure/);
      expect(await remaining(f.ws, f.bystander.id)).toBe('1');
    });

    it('waits longer after each time that the hourly job could not finish it', async () => {
      const f = await fixture();
      const run = (at: number) => ({
        ...f,
        memberId: f.target.memberId,
        reason: 'request-5',
        now: new Date(Date.now() - at * 60_000),
      });
      const start = Date.now();
      for (const minutes of [180, 60])
        await expect(redactMember(interrupted(), f.ws, run(minutes))).rejects.toThrow(/injected/);
      // Two hours between the first and the last: an hour later is too early.
      const job = (minutes: number) =>
        finishInterruptedErasures(t.db, [f.ws], { now: () => new Date(start + minutes * 60_000) });
      expect(await job(30)).toMatchObject({ finished: 0 });
      expect(await job(65)).toMatchObject({ finished: 1 });
    });

    it.each([
      ['', false],
      [', though a twin has left its holder since', true],
    ])(
      'reaches the twins and tombstones the interrupted run decided on, and no further%s',
      async (_, split) => {
        const ws = await seedWorkspace(t.system);
        const f = await t.db.tenant(ws, async (tx) => {
          const account = async (externalId: string, name: string) => {
            const connectionId = await seedConnection(tx, 'github');
            const ingestRunId = await seedIngestRun(tx, connectionId);
            await ingest(tx, {
              connectionId,
              ingestRunId,
              activities: [],
              fragments: [
                {
                  source: 'github',
                  connectionId,
                  ingestRunId,
                  externalId,
                  field: 'name',
                  value: name,
                  verified: false,
                  observedAt: at,
                },
              ],
            });
            const [row] = await tx
              .select()
              .from(schema.identities)
              .where(eq(schema.identities.connectionId, connectionId));
            if (!row) throw new Error('Missing account');
            return row;
          };
          const target = await account('X', 'Ada private');
          // A twin that is its holder's only account, and one beside somebody else's.
          const onlyTwin = await account('X', 'Ada private');
          const liveTwin = await account('X', 'Ada private');
          const cy = await account('cy', 'Cy Bystander');
          return { target, onlyTwin, liveTwin, cy, live: cy.memberId };
        });
        // The older member survives the merge, and stays Cy's after the split.
        await t.superuser.query('update members set created_at = $1 where id = $2', [at, f.live]);
        await t.db.tenant(ws, async (tx) => {
          const merged = await mergeMembers(tx, {
            memberId: f.liveTwin.memberId,
            otherMemberId: f.live,
            reason: 'synthetic merge',
          });
          expect(merged.memberId).toBe(f.live);
          await rebuildKeys(tx, 'all');
        });
        await sleep(SKEW_MS + 50);
        await t.db.tenant(ws, async (tx) => {
          await tagMember(tx, { memberId: f.onlyTwin.memberId, tag: 'only-twin' });
          await tagMember(tx, { memberId: f.live, tag: 'while-held' });
        });
        await sleep(SKEW_MS + 50);
        const first = await preview(ws, f.target.memberId);
        expect(first).toMatchObject({ twinIdentities: 2, tombstonedMembers: 1 });
        await expect(
          redactMember(interrupted(), ws, {
            memberId: f.target.memberId,
            reason: 'request-2',
            expectedScopeVersion: first.scopeVersion,
          }),
        ).rejects.toThrow(/injected/);
        expect(await keysOf(ws, f.onlyTwin.id)).toBeGreaterThan(0);
        expect(await noticesOf(ws, f.onlyTwin.memberId)).toEqual([]);
        await sleep(SKEW_MS + 50);
        // Written after the erasure decided, about the live member: it stays.
        await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: f.live, tag: 'since' }));
        if (split) {
          await sleep(SKEW_MS + 50);
          await t.db.tenant(ws, (tx) =>
            splitIdentity(tx, f.liveTwin.id, { by: { type: 'user' }, reason: 'synthetic split' }),
          );
        }

        const resumed = await preview(ws, f.target.memberId);
        expect(resumed).toMatchObject({
          alreadyErased: true,
          twinIdentities: 2,
          // Split off, the twin is alone on a member of its own.
          tombstonedMembers: split ? 2 : 1,
        });
        const done = await redactMember(t.db, ws, {
          memberId: f.target.memberId,
          reason: 'request-2',
          expectedScopeVersion: resumed.scopeVersion,
        });
        expect(done.tombstoned).toContain(f.onlyTwin.memberId);
        expect(done.tombstoned).not.toContain(f.live);
        for (const id of [f.target.id, f.onlyTwin.id, f.liveTwin.id])
          expect(await keysOf(ws, id)).toBe(0);
        expect(await keysOf(ws, f.cy.id)).toBeGreaterThan(0);
        expect(await tagsOf(ws, f.onlyTwin.memberId)).toEqual([]);
        expect(await tagsOf(ws, f.live)).toEqual(['since']);
        const notices = await noticesOf(ws, f.target.memberId);
        expect(notices).toHaveLength(1);
        expect([...(notices[0] ?? [])].sort()).toEqual(
          [f.target.id, f.onlyTwin.id, f.liveTwin.id].sort(),
        );
        expect(await noticesOf(ws, f.onlyTwin.memberId)).toEqual([[f.onlyTwin.id]]);
        expect(
          await count(
            ws,
            sql`select count(*)::int n from audit_events where action = 'member.redacted' and subjects ? 'tombstoneOf'`,
          ),
        ).toBe(split ? 2 : 1);
      },
    );
  });

  it('refuses a member from another workspace', async () => {
    const f = await fixture();
    const other = await seedWorkspace(t.system);
    await expect(preview(other, f.target.memberId)).rejects.toThrow();
    expect(await remaining(f.ws, f.target.id)).toBe('1');
  });
});
