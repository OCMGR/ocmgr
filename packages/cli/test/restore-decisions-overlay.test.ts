/**
 * `ocmgr restore --decisions` against the ways an hourly archive and the
 * database it goes onto can disagree.
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey, createDb, revokeApiKey, schema, type TenantDb } from '@ocmgr/db';
import {
  addNote,
  addToSegment,
  claimInstanceAppTenant,
  createSegment,
  createTag,
  deleteTag,
  findInstanceAppTenant,
  HELD_UNTIL_ACTIVE,
  mergeMembers,
  pendingEnrichment,
  pendingInbound,
  processInbound,
  ROUTING_RECONNECT_ERROR,
  recordInbound,
  redactMember,
  releaseInstanceAppTenants,
  revokeInstanceAppGrant,
  routingJobs,
  segmentHistoryFor,
  setCredentials,
  setCustomField,
  setWorkspaceLogo,
  setWorkspaceSettings,
  tagMember,
  unmergeLink,
  untagMember,
  updateConnection,
  updateNote,
  validateBackfill,
  verifyConnection,
} from '@ocmgr/engine';
import { createVault, rotateMaster, rotateWorkspace } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { writeJourneyProgress } from '../../engine/src/journey-progress.js';
import { backupAndRecord, DECISION_TABLES } from '../src/commands/backup.js';
import { pgRestore, resolveDump } from '../src/commands/restore.js';
import { restoreAnalyticsOwners } from '../src/commands/restore-analytics.js';
import {
  ERASURE_COLUMNS,
  overlayDecisions,
  pgRestoreFor,
} from '../src/commands/restore-decisions.js';
import { connectorForConnection } from '../src/connectors.js';
import { backupTools } from './backup-tools.js';

const tools = backupTools();
/** Backup files are named to the second; two in one second would collide. */
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100));

interface Stage {
  source: TestDatabase;
  sourceUrl: string;
  ws: string;
  /** A full dump of the source, now. */
  nightly(): Promise<string>;
  /** An hourly decisions archive of the source, now. */
  hourly(onlyTables?: readonly string[]): Promise<string>;
  /** A fresh database holding `dump`, restored as `ocmgr restore` does. */
  restore(dump: string): Promise<{ url: string; db: TenantDb; pool: pg.Pool }>;
  overlay(
    into: string,
    archive: string,
    options?: Parameters<typeof overlayDecisions>[3],
  ): ReturnType<typeof overlayDecisions>;
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function urlOf(name: string): string {
  const url = new URL(databaseUrl() as string);
  url.pathname = `/${name}`;
  return url.toString();
}

async function stage(): Promise<Stage> {
  const source = await freshDatabase();
  cleanups.push(() => source.close());
  const dir = await mkdtemp(join(tmpdir(), 'ocmgr-overlay-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const sourceUrl = urlOf(source.name);
  const ws = await seedWorkspace(source.system);
  const backup = async (decisions: boolean, onlyTables: readonly string[] = DECISION_TABLES) => {
    await nextSecond();
    const outcome = await backupAndRecord(
      sourceUrl,
      { dir, recipient: null, s3: null, ...(decisions ? { decisions: true, onlyTables } : {}) },
      {},
    );
    if (outcome.result === null) throw new Error('backup was not created');
    return outcome.result.path;
  };
  return {
    source,
    sourceUrl,
    ws,
    nightly: () => backup(false),
    hourly: (onlyTables) => backup(true, onlyTables),
    async restore(dump) {
      const name = `cf_overlay_${randomBytes(6).toString('hex')}`;
      await source.superuser.query(`create database "${name}"`);
      cleanups.push(() => source.superuser.query(`drop database if exists "${name}" with (force)`));
      const url = urlOf(name);
      await pgRestore(url, await resolveDump(dump, {}), null);
      // As the command does: a later migration replaces views as their owner.
      await restoreAnalyticsOwners(url);
      const pool = new pg.Pool({ connectionString: url, max: 2 });
      // The cleanup drops this database `with (force)`, which terminates any
      // idle client the pool has not closed yet: an expected error, and
      // without a listener an unhandled one that fails the whole CI shard.
      pool.on('error', () => {});
      cleanups.push(() => pool.end());
      return { url, db: createDb(pool), pool };
    },
    async overlay(into, archive, options) {
      return overlayDecisions(into, await resolveDump(archive, {}), null, options);
    },
  };
}

describe.skipIf(databaseUrl() === null || !tools.all)('restore --decisions hazards', () => {
  it('keeps retained ciphertext readable across master and workspace key rotations', async () => {
    const s = await stage();
    const original = `first:${randomBytes(32).toString('base64')}`;
    const rotated = `second:${randomBytes(32).toString('base64')},${original}`;
    const secret = randomBytes(24);
    const addCredential = (db: TenantDb, keys: string) =>
      db.tenant(s.ws, async (tx) => {
        const id = await seedConnection(tx);
        const vault = await createVault({ masterKeys: keys }).forWorkspace(tx);
        await tx
          .update(schema.connections)
          .set({
            credentialsEnc: vault.encrypt('connections', 'credentials_enc', id, secret),
          })
          .where(eq(schema.connections.id, id));
        return id;
      });
    const connection = await addCredential(s.source.db, original);
    const connectionsOnly = await s.nightly();
    await s.source.db.tenant(s.ws, async (tx) => {
      const vault = await createVault({ masterKeys: original }).forWorkspace(tx);
      await tx.insert(schema.routineDestinations).values({
        id: 'proof',
        url: 'https://routine.example',
        topics: ['member.created'],
        tokenEnc: vault.encrypt('routine_destinations', 'token_enc', 'proof', secret),
      });
    });
    const withRoutine = await s.nightly();
    await rotateMaster(s.source.db, rotated);
    const rewrapped = await s.hourly();
    await s.source.db.tenant(s.ws, (tx) => rotateWorkspace(tx, rotated));
    await s.source.db.tenant(s.ws, (tx) =>
      tx.insert(schema.tags).values({ name: 'After rotation' }),
    );
    const newDek = await s.hourly();

    const routineTarget = await s.restore(withRoutine);
    await s.overlay(routineTarget.url, rewrapped); // Master rewrap preserves the routine token.
    for (const dryRun of [true, false]) {
      await expect(s.overlay(routineTarget.url, newDek, { dryRun })).rejects.toThrow(
        'routine_destinations',
      );
      const tag = await routineTarget.pool.query(
        "select 1 from tags where name = 'After rotation'",
      );
      expect(tag.rows).toEqual([]);
      await routineTarget.db.tenant(s.ws, async (tx) => {
        const vault = await createVault({ masterKeys: rotated }).forWorkspace(tx);
        const [routine] = await tx.select().from(schema.routineDestinations);
        if (!routine) throw new Error('Missing restored routine');
        expect(
          vault
            .decrypt('routine_destinations', 'token_enc', 'proof', routine.tokenEnc)
            .equals(secret),
        ).toBe(true);
      });
    }

    const targetOnly = await s.restore(connectionsOnly);
    await addCredential(targetOnly.db, original);
    await expect(s.overlay(targetOnly.url, newDek)).rejects.toThrow('connections');

    const covered = await s.restore(connectionsOnly);
    await s.overlay(covered.url, newDek); // Every ciphertext present here was replaced.
    const again = await s.overlay(covered.url, newDek);
    expect(again.tables.every((t) => t.inserted === 0 && t.updated === 0)).toBe(true);
    await covered.db.tenant(s.ws, async (tx) => {
      const vault = await createVault({ masterKeys: rotated }).forWorkspace(tx);
      const [conn] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, connection));
      if (!conn?.credentialsEnc) throw new Error('Missing restored connection credential');
      expect(
        vault
          .decrypt('connections', 'credentials_enc', connection, conn.credentialsEnc)
          .equals(secret),
      ).toBe(true);
    });
  }, 300_000);

  it('maps retained decisions through more than 64 real merges to the active survivor', async () => {
    const s = await stage();
    const seeded = await s.source.db.tenant(s.ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:zoom' } })
        .where(eq(schema.connections.id, connection));
      const accounts = [];
      for (let i = 0; i < 67; i++) {
        accounts.push(
          await seedIdentity(tx, connection, {
            memberCreatedAt: new Date(Date.UTC(2020, 0, 67 - i)),
          }),
        );
      }
      const first = accounts[0];
      if (!first) throw new Error('missing merge fixture');
      const segment = await createSegment(tx, { name: 'Historical attendees' });
      await addToSegment(tx, { segment: segment.id, memberIds: [first.memberId] });
      const [membership] = await tx.select().from(schema.segmentMemberships);
      if (!membership) throw new Error('missing membership fixture');
      let survivor = first.memberId;
      for (const account of accounts.slice(1)) {
        const merged = await mergeMembers(tx, {
          memberId: survivor,
          otherMemberId: account.memberId,
          reason: 'repeat registration',
        });
        expect(merged.memberId).toBe(account.memberId);
        survivor = account.memberId;
      }
      // A decision still naming the first of them, as an archive taken before
      // a rebuild chose another survivor would.
      const tag = await createTag(tx, { name: 'Left behind' });
      await tx.insert(schema.memberTags).values({ memberId: first.memberId, tagId: tag.id });
      return { first: first.memberId, survivor, membership: membership.id, segment: segment.id };
    });
    const otherWorkspace = await seedWorkspace(s.source.system);
    const bystander = await s.source.db.tenant(otherWorkspace, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const note = await addNote(
        tx,
        {
          targetType: 'member',
          targetId: member.memberId,
          body: 'Other workspace',
          requestId: 'bystander',
        },
        { type: 'user' },
      );
      return { member: member.memberId, note: note.id };
    });
    // Merges retain closed history against its original member. This is a
    // normal archive reference, not a fabricated stale note or broken chain.
    const history = await s.source.superuser.query(
      'select member_id, left_at from segment_memberships where id = $1',
      [seeded.membership],
    );
    expect(history.rows[0].member_id).toBe(seeded.first);
    expect(history.rows[0].left_at).not.toBeNull();
    const nightly = await s.nightly();
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await s.overlay(target.url, hourly);
    const restored = await target.pool.query(
      'select mt.member_id, m.status from member_tags mt join members m on m.id = mt.member_id',
    );
    expect(restored.rows).toContainEqual({ member_id: seeded.survivor, status: 'active' });
    // What already happened stays with the member it happened to, as it does
    // in the database the archive came from.
    const membership =
      'select member_id, left_at, left_reason from segment_memberships where id = $1';
    expect((await target.pool.query(membership, [seeded.membership])).rows).toEqual(
      (await s.source.superuser.query(membership, [seeded.membership])).rows,
    );
    const historyOf = (db: typeof target.db) =>
      db.tenant(s.ws, (tx) => segmentHistoryFor(tx, seeded.segment, { limit: 500 }));
    const historyPage = await historyOf(target.db);
    expect(historyPage.transitions.length).toBeGreaterThan(0);
    expect(historyPage.transitions).toEqual((await historyOf(s.source.db)).transitions);
    expect(
      (await target.pool.query('select member_id, body from notes where id = $1', [bystander.note]))
        .rows,
    ).toEqual([{ member_id: bystander.member, body: 'Other workspace' }]);
    const second = await s.overlay(target.url, hourly);
    expect(second.tables.filter((t) => t.inserted + t.updated > 0).map((t) => t.table)).toEqual([]);
  }, 300_000);

  it('refuses a cyclic merge history before applying any archived decision', async () => {
    const s = await stage();
    const seeded = await s.source.db.tenant(s.ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const tag = await createTag(tx, { name: 'Before archive' });
      return { a, b, tag: tag.id };
    });
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, (tx) =>
      tx.update(schema.tags).set({ name: 'Archived change' }).where(eq(schema.tags.id, seeded.tag)),
    );
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    // A corrupt target can contain a multi-member cycle even though the
    // schema refuses self-links. Restoration must fail before any overlay.
    await target.pool.query(
      `update members set status = 'tombstone',
      merged_into = case when id = $1 then $2::uuid else $1::uuid end
      where id = any($3::uuid[])`,
      [seeded.a.memberId, seeded.b.memberId, [seeded.a.memberId, seeded.b.memberId]],
    );
    await expect(s.overlay(target.url, hourly)).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringContaining('no terminal member'),
    });
    expect(
      (await target.pool.query('select name from tags where id = $1', [seeded.tag])).rows,
    ).toEqual([{ name: 'Before archive' }]);
  }, 300_000);

  it('recovers Bob’s original member id after restoring an Ada–Bob decision (PR77 M1)', async () => {
    const s = await stage();
    const people = await s.source.db.tenant(s.ws, async (tx) => {
      const c = await seedConnection(tx);
      const ada = await seedIdentity(tx, c, { activity: 3 });
      const bob = await seedIdentity(tx, c);
      const cy = await seedIdentity(tx, c);
      return { ada, bob, cy };
    });
    const { ada, bob, cy } = people;
    const nightly = await s.nightly();
    const first = await s.source.db.tenant(s.ws, (tx) =>
      mergeMembers(tx, {
        memberId: ada.memberId,
        otherMemberId: bob.memberId,
        reason: 'Ada and Bob',
      }),
    );
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await s.overlay(target.url, hourly);
    await target.db.tenant(s.ws, async (tx) => {
      expect(await memberOf(tx, bob.id)).toBe(ada.memberId);
      expect(
        await tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'member.merged')),
      ).toEqual([]);
      const merged = await mergeMembers(tx, {
        memberId: cy.memberId,
        otherMemberId: bob.memberId,
        reason: 'Cy is Bob',
      });
      const [edge] = await tx
        .select()
        .from(schema.links)
        .where(eq(schema.links.id, merged.linkId as string));
      expect([edge?.aIdentityId, edge?.bIdentityId].sort()).toEqual([bob.id, cy.id].sort());
      await unmergeLink(tx, first.linkId as string, {
        by: { type: 'user' },
        allowPinned: true,
        reason: 'Ada is not Bob',
      });
      expect(await memberOf(tx, cy.id)).toBe(await memberOf(tx, bob.id));
      expect(await memberOf(tx, cy.id)).not.toBe(await memberOf(tx, ada.id));
    });
  }, 300_000);

  it('stages a target migrated past the archive: an added NOT NULL DEFAULT column keeps its value (M2)', async () => {
    const s = await stage();
    const tag = await s.source.db.tenant(s.ws, async (tx) => {
      const [row] = await tx.insert(schema.tags).values({ name: 'Before' }).returning();
      return row?.id as string;
    });
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, (tx) =>
      tx.update(schema.tags).set({ name: 'After' }).where(eq(schema.tags.id, tag)),
    );
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    // The app migrates a restored nightly before it serves: a column the
    // archive has never heard of, NOT NULL with a default.
    await target.pool.query('alter table tags add column al_rank int not null default 7');
    await target.pool.query('update tags set al_rank = 9');
    // A small archive can exit before the staging transaction starts. Force
    // that ordering independently of the database's speed.
    const query = pg.Client.prototype.query;
    const delayedSetup = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const result = Reflect.apply(query, this, args);
      if (args[0] !== 'set local row_security = off') return result;
      return Promise.resolve(result).then(async (value) => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return value;
      });
    } as typeof query);
    let result: Awaited<ReturnType<Stage['overlay']>>;
    try {
      result = await s.overlay(target.url, hourly);
    } finally {
      delayedSetup.mockRestore();
    }
    expect(result.tables.find((t) => t.table === 'tags')).toMatchObject({ updated: 1 });
    const { rows } = await target.pool.query('select name, al_rank from tags where id = $1', [tag]);
    expect(rows).toEqual([{ name: 'After', al_rank: 9 }]);
  }, 60_000);

  it('moves journey runs with the accounts a restored unmerge separates', async () => {
    const s = await stage();
    const pair = await s.source.db.tenant(s.ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      await tx.execute(
        sql`update connections set config='{"connector":"tightknit"}' where id=${connection}`,
      );
      const a = await seedIdentity(tx, connection, { externalId: 'prof_SAMPLE000001' });
      const b = await seedIdentity(tx, connection, { externalId: 'prof_SAMPLE000002' });
      const { linkId } = await mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
      });
      const at = '2026-12-01T08:00:00Z';
      const journeyId = 'jour_SAMPLE000001';
      await writeJourneyProgress(tx, connection, 'tightknit', {
        journeys: [{ id: journeyId, name: 'Onboarding', milestones: [] }],
        journeyProgress: ['prof_SAMPLE000001', 'prof_SAMPLE000002'].map((externalId) => ({
          journeyId,
          externalId,
          at,
        })),
        journeysThrough: at,
      });
      return { a: a.id, b: b.id, linkId: linkId as string };
    });
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, (tx) =>
      unmergeLink(tx, pair.linkId, {
        by: { type: 'user', id: 'reviewer' },
        allowPinned: true,
        reason: 'Different people',
      }),
    );
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    const holders = async () =>
      (
        await target.pool.query<{ member_id: string }>(
          'select distinct member_id from community_action_subjects',
        )
      ).rows.map((r) => r.member_id);
    expect(await holders()).toHaveLength(1);
    await s.overlay(target.url, hourly);
    const members = await target.db.tenant(s.ws, async (tx) => [
      await memberOf(tx, pair.a),
      await memberOf(tx, pair.b),
    ]);
    expect(new Set(members).size).toBe(2);
    expect(new Set(await holders())).toEqual(new Set(members));

    // A database from before journeys were stored has none to move.
    const older = await s.restore(nightly);
    await older.pool.query('drop table provider_workflows');
    expect((await s.overlay(older.url, hourly)).membership).toEqual([
      expect.objectContaining({ repointed: 1 }),
    ]);
  }, 300_000);

  it('rebuilds member assignments on a re-run after a rebuild that failed once (M3)', async () => {
    const s = await stage();
    const pair = await s.source.db.tenant(s.ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection, { activity: 2 });
      const b = await seedIdentity(tx, connection, { activity: 1 });
      return { a: a.id, b: b.id };
    });
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, (tx) => linkPair(tx, pair.a, pair.b));
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    // The overlay commits the link, then the rebuild fails (a dropped
    // connection, a statement timeout).
    await expect(
      s.overlay(target.url, hourly, {
        rebuildMemberCache: async () => {
          throw new Error('connection reset');
        },
      }),
    ).rejects.toThrow('connection reset');
    const members = () =>
      target.db.tenant(s.ws, async (tx) => [
        await memberOf(tx, pair.a),
        await memberOf(tx, pair.b),
      ]);
    const [a, b] = await members();
    expect(a).not.toBe(b);
    // Nothing is left for this run to change, and it still rebuilds.
    const again = await s.overlay(target.url, hourly);
    expect(again.tables.find((t) => t.table === 'links')).toMatchObject({
      inserted: 0,
      updated: 0,
    });
    expect(again.membership).toEqual([
      expect.objectContaining({ workspaceId: s.ws, repointed: 1 }),
    ]);
    const [a2, b2] = await members();
    expect(a2).toBe(b2);
    // And a third run finds nothing to repoint.
    expect((await s.overlay(target.url, hourly)).membership).toEqual([
      expect.objectContaining({ workspaceId: s.ws, repointed: 0 }),
    ]);
  }, 300_000);

  /**
   * A re-run must be a no-op even when the rebuild picks a different survivor.
   * The source merges A into B and moves A's tag and note to B; the restored
   * nightly holds only A's activity, so the rebuild keeps A and tombstones B.
   * Reapplying the archive's member ids would move the note and tag back to
   * a tombstone nothing reads.
   */
  it('changes nothing on a second run after the rebuild chose another survivor (M1)', async () => {
    const s = await stage();
    const seeded = await s.source.db.tenant(s.ws, async (tx) => {
      const c = await seedConnection(tx);
      const a = await seedIdentity(tx, c, { activity: 2 });
      const b = await seedIdentity(tx, c, { activity: 1 });
      await createTag(tx, { name: 'champion' });
      await tagMember(tx, { memberId: a.memberId, tag: 'champion' });
      const note = await addNote(
        tx,
        { targetType: 'member', targetId: a.memberId, body: 'met at conf', requestId: 'r1' },
        { type: 'user', id: 'u1' },
      );
      const segment = await createSegment(tx, { name: 'Regulars' });
      await addToSegment(tx, { segment: segment.id, memberIds: [a.memberId, b.memberId] });
      return { c, a, b, note: note.id };
    });
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, async (tx) => {
      await tx.insert(schema.activityEvents).values(
        Array.from({ length: 5 }, (_, i) => ({
          connectionId: seeded.c,
          externalId: `late-${i}`,
          identityId: seeded.b.id,
          type: 'message',
          occurredAt: new Date(),
        })),
      );
      await linkPair(tx, seeded.a.id, seeded.b.id);
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await s.overlay(target.url, hourly);
    const state = async () => ({
      survivor: await target.db.tenant(s.ws, (tx) => memberOf(tx, seeded.a.id)),
      notes: (
        await target.pool.query<{ member_id: string; status: string }>(
          'select n.member_id, m.status from notes n join members m on m.id = n.member_id',
        )
      ).rows,
      tags: (
        await target.pool.query<{ member_id: string; status: string }>(
          'select t.member_id, m.status from member_tags t join members m on m.id = t.member_id',
        )
      ).rows,
      memberships: (
        await target.pool.query<{ member_id: string; left_at: Date | null }>(
          'select id, member_id, left_at from segment_memberships order by id',
        )
      ).rows,
    });
    const first = await state();
    expect(first.notes).toEqual([{ member_id: first.survivor, status: 'active' }]);
    expect(first.tags).toEqual([{ member_id: first.survivor, status: 'active' }]);
    expect(first.memberships.filter((row) => row.left_at === null)).toMatchObject([
      { member_id: first.survivor },
    ]);

    const second = await s.overlay(target.url, hourly);
    // Both were added to the segment by hand, moments apart. The survivor's row
    // may take the archive's time, which changes nobody's membership.
    const changed = second.tables.filter((t) => t.inserted + t.updated > 0).map((t) => t.table);
    expect(changed.filter((table) => table !== 'segment_members')).toEqual([]);
    expect(await state()).toEqual(first);
  }, 300_000);

  /** Every label and note as text: whose member shows it, or waits with it, and what it says. */
  const labelsOf = async (pool: pg.Pool) =>
    (
      await pool.query<{ row: string }>(`
        select concat_ws(' ', kind, at, says, origin) as row from (
          select 'tag' as kind, member_id as at, 'shows' as says, origin_identity_id as origin from member_tags
          union all select 'value', member_id, value, origin_identity_id from member_custom_values
          union all select 'note', member_id, body, origin_identity_id from notes
          union all select 'waits', member_id, label ->> 'value', origin_identity_id from label_duplicates
        ) x order by 1`)
    ).rows.map((r) => r.row);

  /** Two people with the same labels, written at one time each. */
  async function pair(s: Stage) {
    return s.source.db.tenant(s.ws, async (tx) => {
      const c = await seedConnection(tx);
      const a = await seedIdentity(tx, c, { activity: 2 });
      const b = await seedIdentity(tx, c, { activity: 1 });
      for (const [who, city] of [
        [a, 'London'],
        [b, 'Paris'],
      ] as const) {
        await tagMember(tx, { memberId: who.memberId, tag: 'champion' });
        await setCustomField(tx, { memberId: who.memberId, field: 'city', value: city });
        await addNote(
          tx,
          { targetType: 'member', targetId: who.memberId, body: `about ${city}`, requestId: city },
          { type: 'user', id: 'u1' },
        );
      }
      return { c, a, b };
    });
  }
  const undoOf = (s: { db: TenantDb }, ws: string, linkId: string) =>
    s.db.tenant(ws, (tx) =>
      unmergeLink(tx, linkId, {
        by: { type: 'user', id: 'u1' },
        reason: 'two people',
        allowPinned: true,
        allowRelink: true,
      }),
    );

  it.each(['archive', 'other'] as const)(
    'keeps whose each label is through a merge after the nightly, twice: %s survivor',
    async (survivor) => {
      const s = await stage();
      const { c, a, b } = await pair(s);
      const nightly = await s.nightly();
      if (survivor === 'other')
        await s.source.db.tenant(s.ws, (tx) =>
          tx.insert(schema.activityEvents).values(
            Array.from({ length: 5 }, (_, i) => ({
              connectionId: c,
              externalId: `late-${i}`,
              identityId: b.id,
              type: 'message',
              occurredAt: new Date(),
            })),
          ),
        );
      const linkId = await s.source.db.tenant(
        s.ws,
        async (tx) =>
          (
            await mergeMembers(tx, {
              memberId: a.memberId,
              otherMemberId: b.memberId,
              reason: 'same',
              actor: { type: 'user', id: 'u1' },
            })
          ).linkId as string,
      );
      const hourly = await s.hourly();
      const target = await s.restore(nightly);
      await s.overlay(target.url, hourly);
      const first = await labelsOf(target.pool);
      // One value and one tag of each person, and nothing twice.
      expect(first.filter((row) => /London|Paris/.test(row))).toHaveLength(4);
      expect(first).toHaveLength(6);
      const again = await s.overlay(target.url, hourly);
      expect(await labelsOf(target.pool)).toEqual(first);
      expect(again.tables.filter((t) => t.inserted > 0)).toEqual([]);
      await undoOf(target, s.ws, linkId);
      for (const [who, city] of [
        [a, 'London'],
        [b, 'Paris'],
      ] as const) {
        const at = await target.db.tenant(s.ws, (tx) => memberOf(tx, who.id));
        const mine = (await labelsOf(target.pool)).filter((row) => row.includes(at));
        expect(mine.map((row) => row.split(' ')[0]).sort()).toEqual(['note', 'tag', 'value']);
        expect(mine.filter((row) => row.includes(city))).toHaveLength(2);
      }
    },
    300_000,
  );

  it('does not bring back a value that was replaced after a merge', async () => {
    const s = await stage();
    const { a, b } = await pair(s);
    await s.source.db.tenant(s.ws, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`select id from custom_fields`);
      await tx.execute(sql`delete from member_custom_values
        where member_id = ${a.memberId}::uuid and field_id = ${rows[0]?.id}::uuid`);
    });
    const nightly = await s.nightly();
    const linkId = await s.source.db.tenant(s.ws, async (tx) => {
      const { linkId } = await mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'same',
        actor: { type: 'user', id: 'u1' },
      });
      await setCustomField(tx, { memberId: a.memberId, field: 'city', value: 'Rome' });
      return linkId as string;
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await s.overlay(target.url, hourly);
    const cities = async () =>
      (await labelsOf(target.pool)).filter((row) => /^(value|waits .* [LPR])/.test(row));
    expect(await cities()).toHaveLength(1);
    await undoOf(target, s.ws, linkId);
    expect(await cities()).toEqual([expect.stringContaining('Rome')]);
  }, 300_000);

  it('gives labels back when the merge was undone after the nightly', async () => {
    const s = await stage();
    const { a, b } = await pair(s);
    const linkId = await s.source.db.tenant(
      s.ws,
      async (tx) =>
        (
          await mergeMembers(tx, {
            memberId: a.memberId,
            otherMemberId: b.memberId,
            reason: 'same',
            actor: { type: 'user', id: 'u1' },
          })
        ).linkId as string,
    );
    const nightly = await s.nightly();
    await undoOf(s.source, s.ws, linkId);
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await s.overlay(target.url, hourly);
    const first = await labelsOf(target.pool);
    const at = await target.db.tenant(s.ws, (tx) => memberOf(tx, b.id));
    expect(at).not.toBe(a.memberId);
    expect(first.filter((row) => row.includes(at)).map((row) => row.split(' ')[0])).toEqual([
      'note',
      'tag',
      'value',
    ]);
    await s.overlay(target.url, hourly);
    expect(await labelsOf(target.pool)).toEqual(first);
  }, 300_000);

  it('leaves the value of another person that has the time of a replaced one', async () => {
    const s = await stage();
    const { c, a, b } = await pair(s);
    const cy = await s.source.db.tenant(s.ws, async (tx) => {
      const who = await seedIdentity(tx, c, { activity: 0 });
      await setCustomField(tx, { memberId: who.memberId, field: 'city', value: 'Oslo' });
      // One import wrote all of them.
      await tx.execute(
        sql`update member_custom_values set created_at = '2026-01-01', updated_at = '2026-01-01'`,
      );
      return who;
    });
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, async (tx) => {
      await mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'same',
        actor: { type: 'user', id: 'u1' },
      });
      await setCustomField(tx, { memberId: a.memberId, field: 'city', value: 'Rome' });
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await s.overlay(target.url, hourly);
    expect(await labelsOf(target.pool)).toContainEqual(
      expect.stringContaining(`value ${cy.memberId} Oslo`),
    );
  }, 300_000);

  it('does not leave a value behind itself when it came into view after the nightly', async () => {
    const s = await stage();
    const { c, a, b } = await pair(s);
    const cy = await s.source.db.tenant(s.ws, async (tx) => {
      const who = await seedIdentity(tx, c, { activity: 0 });
      await setCustomField(tx, { memberId: who.memberId, field: 'team', value: 'blue' });
      await setCustomField(tx, { memberId: b.memberId, field: 'team', value: 'red' });
      return who;
    });
    const merge = (otherMemberId: string) =>
      s.source.db.tenant(
        s.ws,
        async (tx) =>
          (
            await mergeMembers(tx, {
              memberId: a.memberId,
              otherMemberId,
              reason: 'same',
              actor: { type: 'user', id: 'u1' },
            })
          ).linkId as string,
      );
    const first = await merge(b.memberId);
    await merge(cy.memberId);
    const nightly = await s.nightly();
    // Red goes back to its person, and blue shows.
    await undoOf(s.source, s.ws, first);
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await s.overlay(target.url, hourly);
    const blue = async () => (await labelsOf(target.pool)).filter((row) => row.includes('blue'));
    expect(await blue()).toEqual([expect.stringContaining(`value ${a.memberId} blue`)]);
    await s.overlay(target.url, hourly);
    expect(await blue()).toHaveLength(1);
  }, 300_000);

  it('has a waiting value once when the merge was undone and made again after the nightly', async () => {
    const s = await stage();
    const { a, b } = await pair(s);
    const merge = () =>
      s.source.db.tenant(
        s.ws,
        async (tx) =>
          (
            await mergeMembers(tx, {
              memberId: await memberOf(tx, a.id),
              otherMemberId: await memberOf(tx, b.id),
              reason: 'same',
              actor: { type: 'user', id: 'u1' },
            })
          ).linkId as string,
      );
    const first = await merge();
    const nightly = await s.nightly();
    await undoOf(s.source, s.ws, first);
    await merge();
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    for (let run = 0; run < 2; run++) {
      await s.overlay(target.url, hourly);
      const rows = await labelsOf(target.pool);
      expect(rows.filter((row) => /^(value|waits) .*(London|Paris)/.test(row))).toHaveLength(2);
      expect(rows).toHaveLength(6);
    }
  }, 300_000);

  it('leaves out the labels of an account that the nightly never had', async () => {
    const s = await stage();
    const { c, a } = await pair(s);
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, async (tx) => {
      const late = await seedIdentity(tx, c, { activity: 0 });
      await tagMember(tx, { memberId: late.memberId, tag: 'late' });
      await addNote(
        tx,
        { targetType: 'member', targetId: late.memberId, body: 'about late', requestId: 'late' },
        { type: 'user', id: 'u1' },
      );
      await mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: late.memberId,
        reason: 'same',
        actor: { type: 'user', id: 'u1' },
      });
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    const report = await s.overlay(target.url, hourly);
    expect((await labelsOf(target.pool)).join()).not.toContain('late');
    for (const table of ['member_tags', 'notes'])
      expect(report.tables.find((t) => t.table === table)).toMatchObject({ skipped: 1 });
  }, 300_000);

  it('brings a nightly from the release before to this schema first', async () => {
    const s = await stage();
    const { a, b } = await pair(s);
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, (tx) =>
      mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'same',
        actor: { type: 'user', id: 'u1' },
      }),
    );
    const logo = Buffer.from('uploaded that afternoon');
    await s.source.db.tenant(s.ws, (tx) => setWorkspaceLogo(tx, logo));
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await target.pool.query('drop table label_duplicates');
    await target.pool.query('drop table data_checks');
    await target.pool.query('drop table workspace_logos');
    for (const table of ['member_tags', 'segment_members', 'member_custom_values', 'notes'])
      await target.pool.query(
        `alter table ${table} drop column origin_identity_id, drop column origin_member_id`,
      );
    await target.pool.query('alter table member_custom_values drop column items');
    await target.pool.query(
      'alter table inbound_events drop column outages, drop column failed_at',
    );
    await target.pool.query('alter table ops.hosting_state drop column ends_at');
    await target.pool.query(`drop policy agent_feedback_retention on agent_feedback;
      drop policy agent_feedback_retention_read_bound on agent_feedback;
      drop policy agent_feedback_retention_delete_bound on agent_feedback;
      drop trigger agent_feedback_no_update on agent_feedback;
      drop trigger agent_feedback_no_delete on agent_feedback;
      create trigger agent_feedback_immutable before update or delete on agent_feedback
        for each row execute function history_immutable()`);
    await target.pool.query(`delete from drizzle.__drizzle_migrations
      where created_at >= 1798697345493`);
    await s.overlay(target.url, hourly);
    expect(await labelsOf(target.pool)).toHaveLength(6);
    const logos = await target.pool.query('select source, image from workspace_logos');
    expect(logos.rows).toEqual([{ source: 'upload', image: logo }]);
  }, 300_000);

  it('restores a transferred installation and its renewed grant cutoff before routing', async () => {
    const s = await stage();
    const newWorkspace = await seedWorkspace(s.source.system);
    const kind = 'github';
    const tenantId = '1001';
    const confirmed = new Date('2026-01-02T00:00:00Z');
    const before = await s.source.db.tenant(s.ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      await claimInstanceAppTenant(tx, { kind, tenantId, connectionId });
      return connectionId;
    });
    const nightly = await s.nightly();
    const notification = {
      kind,
      tenantId,
      action: 'connection.app_uninstalled',
      signedEventKey: 'processed-fixture',
      now: confirmed,
    } as const;
    const consumed = await s.source.db.tenant(s.ws, (tx) =>
      revokeInstanceAppGrant(tx, { ...notification, connectionId: before }),
    );
    expect(consumed).toBe(true);
    const after = await s.source.db.tenant(newWorkspace, async (tx) => {
      const connectionId = await seedConnection(tx);
      await claimInstanceAppTenant(tx, {
        kind,
        tenantId,
        connectionId,
        grantCheckStartedAt: confirmed,
      });
      return connectionId;
    });
    const hourly = await s.hourly();
    const oldFormat = await s.hourly(
      DECISION_TABLES.filter((t) => t !== 'instance_app_installations'),
    );
    const withoutReceipts = await s.hourly(
      DECISION_TABLES.filter((t) => t !== 'instance_app_lifecycle_receipts'),
    );
    const target = await s.restore(nightly);
    const owner = () => target.db.sweeper((tx) => findInstanceAppTenant(tx, kind, tenantId));
    for (const dryRun of [true, false]) {
      await expect(s.overlay(target.url, oldFormat, { dryRun })).rejects.toThrow(
        'installation owners',
      );
      await expect(s.overlay(target.url, withoutReceipts, { dryRun })).rejects.toThrow(
        'provider lifecycle receipts',
      );
      expect(await owner()).toEqual({ workspaceId: s.ws, connectionId: before });
    }
    const archive = await resolveDump(hourly, {});
    if (!archive.manifest) throw new Error('Missing test manifest');
    const rows = { ...archive.manifest.rows, instance_app_lifecycle_receipts: 2 };
    await expect(
      overlayDecisions(target.url, { ...archive, manifest: { ...archive.manifest, rows } }, null),
    ).rejects.toThrow('provider lifecycle receipts');
    await s.overlay(target.url, hourly, { dryRun: true });
    expect(await owner()).toEqual({ workspaceId: s.ws, connectionId: before });
    await s.overlay(target.url, hourly);
    expect(await owner()).toEqual({ workspaceId: newWorkspace, connectionId: after });
    const repeated = await s.overlay(target.url, hourly);
    expect(repeated.tables.every((t) => t.inserted + t.updated === 0)).toBe(true);
    expect(
      await target.db.tenant(newWorkspace, (tx) =>
        revokeInstanceAppGrant(tx, { ...notification, connectionId: after }),
      ),
    ).toBe(false);
    expect(
      await target.db.tenant(newWorkspace, (tx) =>
        revokeInstanceAppGrant(tx, {
          kind,
          tenantId,
          connectionId: after,
          action: 'connection.app_uninstalled',
          signedEventKey: 'older-fixture',
          eventSecond: confirmed.getTime() / 1000 - 1,
          now: new Date(),
        }),
      ),
    ).toBe(false);
    expect(await owner()).toEqual({ workspaceId: newWorkspace, connectionId: after });
    await target.db.tenant(s.ws, (tx) =>
      claimInstanceAppTenant(tx, { kind, tenantId: 'target-only', connectionId: before }),
    );
    await expect(s.overlay(target.url, hourly)).rejects.toThrow('installation owners');
  }, 300_000);

  it('allows a legacy archive when its shared snapshot proves no missing installation history', async () => {
    const s = await stage();
    const oldTables = DECISION_TABLES.filter(
      (t) => t !== 'instance_app_installations' && t !== 'instance_app_lifecycle_receipts',
    );
    const empty = await s.hourly(oldTables);
    const connectionId = await s.source.db.tenant(s.ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      await claimInstanceAppTenant(tx, { kind: 'slack', tenantId: 'T1', connectionId });
      await releaseInstanceAppTenants(tx, { connectionId });
      return connectionId;
    });
    const nightly = await s.nightly();
    const compatible = await s.hourly(oldTables);
    const target = await s.restore(nightly);
    await expect(s.overlay(target.url, empty)).rejects.toThrow('installation owners');
    await s.overlay(target.url, compatible);
    const source = await resolveDump(compatible, {});
    if (!source.manifest) throw new Error('Missing test manifest');
    await expect(
      overlayDecisions(
        target.url,
        { ...source, manifest: { ...source.manifest, snapshot: false } },
        null,
      ),
    ).rejects.toThrow('installation owners');
    expect(
      (
        await target.pool.query(
          'select released_at from instance_app_installations where connection_id=$1',
          [connectionId],
        )
      ).rows[0]?.released_at,
    ).toBeInstanceOf(Date);
  }, 300_000);

  it('refuses the overlay when a lifecycle receipt belongs to a post-nightly workspace', async () => {
    const s = await stage();
    const nightly = await s.nightly();
    const ws = await seedWorkspace(s.source.system);
    await s.source.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const claim = { kind: 'github', tenantId: '1002', connectionId } as const;
      await claimInstanceAppTenant(tx, claim);
      await revokeInstanceAppGrant(tx, {
        ...claim,
        action: 'connection.app_uninstalled',
        signedEventKey: 'new-workspace-fixture',
        now: new Date(),
      });
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    for (const dryRun of [true, false]) {
      await expect(s.overlay(target.url, hourly, { dryRun })).rejects.toThrow(
        'provider lifecycle receipts',
      );
    }
  }, 300_000);

  it('restores the verification that belongs to the hourly grant and settings', async () => {
    const s = await stage();
    vi.stubEnv('OCMGR_MASTER_KEYS', `review:${randomBytes(32).toString('base64')}`);
    const [replaced, checked] = await s.source.db.tenant(s.ws, async (tx) => {
      const ids = [await seedConnection(tx), await seedConnection(tx)] as const;
      for (const id of ids) {
        await setCredentials(tx, id, { token: 'nightly-fixture' });
        await tx
          .update(schema.connections)
          .set({
            config: { org: 'before' },
            lastVerifyAt: new Date(),
            lastVerifyOk: true,
            lastVerifyDetail: { ok: true, message: 'Nightly check', details: {} },
          })
          .where(eq(schema.connections.id, id));
      }
      return ids;
    });
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, async (tx) => {
      await setCredentials(tx, replaced, { token: 'hourly-fixture' });
      await tx
        .update(schema.connections)
        .set({
          config: { org: 'after' },
          lastVerifyAt: new Date(),
          lastVerifyOk: false,
          lastVerifyDetail: { ok: false, message: 'Hourly check failed', details: {} },
        })
        .where(eq(schema.connections.id, checked));
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await s.overlay(target.url, hourly);
    const [row] = await target.db.tenant(s.ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, replaced)),
    );
    expect(row).toMatchObject({ lastVerifyAt: null, lastVerifyOk: null, lastVerifyDetail: null });
    await expect(
      validateBackfill((fn) => target.db.tenant(s.ws, fn), { id: checked }, connectorForConnection),
    ).rejects.toThrow('Hourly check failed');
  }, 300_000);

  it('returns only resumed inbound receipts to the worker after an hourly restore', async () => {
    const s = await stage();
    const paused = async () => {
      const result = await s.source.db.tenant(s.ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        await tx
          .update(schema.connections)
          .set({ status: 'paused', config: { org: 'fixture' } })
          .where(eq(schema.connections.id, connectionId));
        const receipt = await recordInbound(tx, {
          connectionId,
          verified: true,
          raw: Buffer.from('{}'),
        });
        return { connectionId, id: receipt.inbound_event_id };
      });
      await processInbound(s.source.db, s.ws, result.id);
      return result;
    };
    const resumed = await paused();
    const failedAfterResume = await paused();
    await paused();
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, async (tx) => {
      for (const { connectionId } of [resumed, failedAfterResume])
        await updateConnection(tx, {
          connectionId,
          status: 'active',
          config: {},
          connectorFor: connectorForConnection,
        });
      await tx
        .update(schema.connections)
        .set({ status: 'error' })
        .where(eq(schema.connections.id, failedAfterResume.connectionId));
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    const due = () => target.db.sweeper((tx) => pendingInbound(tx));
    await s.overlay(target.url, hourly, { dryRun: true });
    expect(await due()).toEqual([]);
    await s.overlay(target.url, hourly);
    const expected = [resumed, failedAfterResume].map(({ id }) => ({ workspaceId: s.ws, id }));
    expect(await due()).toEqual(expected);
    await s.overlay(target.url, hourly);
    expect(await due()).toEqual(expected);
  }, 300_000);

  it('recovers parked enrichment and Slack cards when the hourly source can run again', async () => {
    const s = await stage();
    const { slack, provider, memberId, live, retired, rule } = await s.source.db.tenant(
      s.ws,
      async (tx) => {
        const slack = await seedConnection(tx, 'slack');
        const source = await seedConnection(tx);
        const provider = await seedConnection(tx, 'enrichment');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'enrichment', provider: 'pdl' }, status: 'paused' })
          .where(eq(schema.connections.id, provider));
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'slack' }, status: 'needs_reauth' })
          .where(eq(schema.connections.id, slack));
        const person = await seedIdentity(tx, source);
        const manual = await seedIdentity(tx, source);
        await tx.insert(schema.enrichmentRequests).values([
          {
            memberId: person.memberId,
            nextAttemptAt: HELD_UNTIL_ACTIVE,
            lastStatus: 'busy',
          },
          {
            memberId: manual.memberId,
            manual: true,
            nextAttemptAt: HELD_UNTIL_ACTIVE,
            lastStatus: 'busy',
          },
        ]);
        const [activity] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId: source,
            identityId: person.id,
            externalId: 'recovery-fixture',
            type: 'issue_opened',
            occurredAt: new Date(),
            ref: 'issue:1',
            payload: {},
          })
          .returning();
        if (!activity) throw new Error('Missing fixture activity');
        const card = async (name: string) => {
          const [rule] = await tx
            .insert(schema.routingRules)
            .values({
              sourceKind: 'github',
              name,
              destinationConnectionId: slack,
              destinationChannelId: 'C123',
            })
            .returning();
          if (!rule) throw new Error('Missing fixture rule');
          const [delivery] = await tx
            .insert(schema.deliveries)
            .values({
              activityId: activity.id,
              ruleId: rule.id,
              error: ROUTING_RECONNECT_ERROR,
            })
            .returning();
          if (!delivery) throw new Error('Missing fixture delivery');
          return { card: delivery.id, rule: rule.id };
        };
        const live = await card('Live rule');
        const retired = await card('Later retired rule');
        return {
          slack,
          provider,
          memberId: person.memberId,
          live: live.card,
          retired: retired.card,
          rule: retired.rule,
        };
      },
    );
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, async (tx) => {
      await tx
        .update(schema.connections)
        .set({ status: 'active', lastVerifyDetail: { details: { chatWrite: true } } })
        .where(eq(schema.connections.id, slack));
      await tx
        .update(schema.connections)
        .set({ status: 'active' })
        .where(eq(schema.connections.id, provider));
      await tx
        .update(schema.routingRules)
        .set({ enabled: false })
        .where(eq(schema.routingRules.id, rule));
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    const due = () => target.db.sweeper((tx) => pendingEnrichment(tx));
    await s.overlay(target.url, hourly, { dryRun: true });
    expect(await due()).toEqual([]);
    const restored = await s.overlay(target.url, hourly);
    expect(await due()).toEqual([{ workspaceId: s.ws, memberId }]);
    expect(restored.next).toContain(`ocmgr connection verify ${slack} --workspace ${s.ws} --json`);
    expect(
      (await s.overlay(target.url, hourly)).tables.every((t) => !t.inserted && !t.updated),
    ).toBe(true);
    const enqueue = vi.fn();
    const worker = routingJobs({ posterFor: async () => ({ skip: 'fixture' }) });
    await worker.segmentSweep.run({ workspaceId: s.ws }, {
      db: target.db,
      log: () => {},
      now: () => new Date(),
      enqueue,
    } as never);
    expect(enqueue.mock.calls.map((call) => call[1].deliveryId)).toEqual([live]);
    expect(
      (
        await verifyConnection((fn) => target.db.tenant(s.ws, fn), slack, {
          publicUrl: 'http://localhost',
          credentialsFor: () => ({ token: 'fixture' }),
          connectorFor: (row) => ({
            ...connectorForConnection(row),
            verify: async () => ({
              ok: true,
              message: 'Fixture check',
              details: { chatWrite: true },
            }),
          }),
        })
      ).ok,
    ).toBe(true);
    const [settled] = await target.db.tenant(s.ws, (tx) =>
      tx.select().from(schema.deliveries).where(eq(schema.deliveries.id, retired)),
    );
    expect(settled).toMatchObject({ status: 'skipped' });
  }, 300_000);

  it('leaves progress cursors to the nightly they describe (L4)', async () => {
    const s = await stage();
    const connection = await s.source.db.tenant(s.ws, (tx) => seedConnection(tx));
    const [sink] = await s.source.db.tenant(s.ws, (tx) =>
      tx
        .insert(schema.sinks)
        .values({
          kind: 'analytics',
          subject: 'activity',
          mapping: 'amplitude',
          mappingVersion: 1,
          name: 'Analytics',
          connectionId: connection,
        })
        .returning({ id: schema.sinks.id }),
    );
    if (!sink) throw new Error('Missing fixture sink');
    const nightly = await s.nightly();
    // After the nightly: an ingest walked on, and somebody renamed the source.
    await s.source.db.tenant(s.ws, async (tx) => {
      const [run] = await tx
        .insert(schema.ingestRuns)
        .values({ connectionId: connection, kind: 'backfill' })
        .returning();
      await tx
        .update(schema.connections)
        .set({
          name: 'Renamed after the nightly',
          backfillCursor: { page: 5 },
          cursorRunId: run?.id as string,
          lastSuccessAt: new Date(),
        })
        .where(eq(schema.connections.id, connection));
      await tx
        .update(schema.sinks)
        .set({
          name: 'Renamed analytics',
          backfillCursor: 'last-page',
          backfillStartedAt: new Date(),
          backfillCompletedAt: new Date(),
          receiptsPrunedThrough: new Date(),
          sweptThroughSeq: '42',
          activityExpiryPosition: { at: new Date().toISOString(), id: crypto.randomUUID() },
          sweptTopics: ['member.redacted'],
        })
        .where(eq(schema.sinks.id, sink.id));
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await s.overlay(target.url, hourly);
    const { rows } = await target.pool.query(
      'select name, backfill_cursor, cursor_run_id, last_success_at from connections where id = $1',
      [connection],
    );
    // The cursor describes pages the nightly does not hold, and its run is not
    // there at all: the connection is restored, the progress is not.
    expect(rows).toEqual([
      {
        name: 'Renamed after the nightly',
        backfill_cursor: null,
        cursor_run_id: null,
        last_success_at: null,
      },
    ]);
    expect(
      (
        await target.pool.query(
          'select name, backfill_cursor, backfill_started_at, backfill_completed_at, receipts_pruned_through, swept_through_seq, swept_topics, activity_expiry_position from sinks where id = $1',
          [sink.id],
        )
      ).rows,
    ).toEqual([
      {
        name: 'Renamed analytics',
        backfill_cursor: null,
        backfill_started_at: null,
        backfill_completed_at: null,
        receipts_pruned_through: null,
        swept_through_seq: null,
        swept_topics: null,
        activity_expiry_position: null,
      },
    ]);
  }, 300_000);

  /**
   * The overlay applies only to a database entirely older than the archive.
   * Any newer audit row or outbound event must cause a refusal, with no
   * override and no writes. Comparing individual rows cannot establish that
   * the whole database is safe to overlay.
   */
  async function refusedAfter(
    change: (s: Stage) => Promise<unknown>,
    setup: (s: Stage) => Promise<unknown> = async () => {},
  ) {
    const s = await stage();
    await setup(s);
    const hourly = await s.hourly();
    await nextSecond();
    await change(s);
    const before = await snapshot(s.source.superuser);
    await expect(s.overlay(s.sourceUrl, hourly)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/after the archive was taken at/),
    });
    expect(await snapshot(s.source.superuser)).toEqual(before);
    return s;
  }

  /** Every decision table, as text, to show a refusal wrote nothing. */
  async function snapshot(client: pg.Pool): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {};
    for (const table of DECISION_TABLES)
      out[table] = (
        await client.query<{ row: string }>(`select t::text as row from ${table} t order by 1`)
      ).rows.map((r) => r.row);
    return out;
  }

  /** One member with a connection, in the stage's workspace. */
  const someone = (s: Stage) =>
    s.source.db.tenant(s.ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));

  it('refuses after an untag, which leaves no stamp behind (S1, M1)', async () => {
    let member = '';
    await refusedAfter(
      (s) =>
        s.source.db.tenant(s.ws, (tx) => untagMember(tx, { memberId: member, tag: 'champion' })),
      async (s) => {
        member = (await someone(s)).memberId;
        await s.source.db.tenant(s.ws, async (tx) => {
          await createTag(tx, { name: 'champion' });
          await tagMember(tx, { memberId: member, tag: 'champion' });
        });
      },
    );
  }, 300_000);

  it('refuses after an erasure, which leaves a review item with no tombstone (S2, H1)', async () => {
    let item = '';
    let member = '';
    const s = await refusedAfter(
      (s) =>
        redactMember(s.source.db, s.ws, { memberId: member, reason: 'erasure' }).then(() => {}),
      async (s) => {
        await s.source.db.tenant(s.ws, async (tx) => {
          const c = await seedConnection(tx);
          const a = await seedIdentity(tx, c);
          const b = await seedIdentity(tx, c);
          member = a.memberId;
          const [row] = await tx
            .insert(schema.reviewItems)
            .values({
              aIdentityId: a.id < b.id ? a.id : b.id,
              bIdentityId: a.id < b.id ? b.id : a.id,
              score: 0.7,
              logit: 0.8,
              breakdown: { email: 'erase-me@private.example' },
              evidence: ['verified email erase-me@private.example on a and b'],
            })
            .returning();
          item = row?.id as string;
        });
      },
    );
    const { rows } = await s.source.superuser.query(
      'select status, evidence::text from review_items where id = $1',
      [item],
    );
    expect(JSON.stringify(rows)).not.toContain('erase-me@private.example');
  }, 300_000);

  it('refuses after a custom value is cleared, a hard delete (S4, M1)', async () => {
    let member = '';
    await refusedAfter(
      (s) =>
        s.source.db
          .tenant(s.ws, (tx) =>
            setCustomField(tx, { memberId: member, field: 'phone', value: null }),
          )
          .then(() => {}),
      async (s) => {
        member = (await someone(s)).memberId;
        await s.source.db.tenant(s.ws, (tx) =>
          setCustomField(tx, { memberId: member, field: 'phone', value: '+44 7700 900123' }),
        );
      },
    );
  }, 300_000);

  it('refuses after a merge and the survivor’s erasure (S5, H1)', async () => {
    let a = '';
    let b = '';
    const s = await refusedAfter(
      async (s) => {
        const merged = await s.source.db.tenant(s.ws, (tx) =>
          mergeMembers(tx, { memberId: b, otherMemberId: a, reason: 'same person' }),
        );
        await redactMember(s.source.db, s.ws, { memberId: merged.memberId, reason: 'erasure' });
      },
      async (s) => {
        await s.source.db.tenant(s.ws, async (tx) => {
          const c = await seedConnection(tx);
          a = (await seedIdentity(tx, c)).memberId;
          b = (await seedIdentity(tx, c)).memberId;
          await setCustomField(tx, { memberId: a, field: 'phone', value: '+44 7700 900123' });
          await createTag(tx, { name: 'champion' });
          await tagMember(tx, { memberId: a, tag: 'champion' });
        });
      },
    );
    const { rows } = await s.source.superuser.query('select value from member_custom_values');
    expect(JSON.stringify(rows)).not.toContain('+44 7700 900123');
  }, 300_000);

  it('refuses after a key is revoked and an assertion is overruled by a merge (H1)', async () => {
    let key = '';
    let pair: [string, string] = ['', ''];
    await refusedAfter(
      (s) =>
        s.source.db.tenant(s.ws, async (tx) => {
          await revokeApiKey(tx, key);
          await mergeMembers(tx, {
            memberId: pair[0],
            otherMemberId: pair[1],
            reason: 'same person after all',
            overrideAssertion: true,
          });
        }),
      (s) =>
        s.source.db.tenant(s.ws, async (tx) => {
          const c = await seedConnection(tx);
          const x = await seedIdentity(tx, c);
          const y = await seedIdentity(tx, c);
          pair = [x.memberId, y.memberId];
          key = (
            await createApiKey(tx, {
              name: 'admin key',
              scopes: ['admin'],
              createdBy: { type: 'system' },
            })
          ).id;
          await tx.insert(schema.negativeAssertions).values({
            aIdentityId: x.id < y.id ? x.id : y.id,
            bIdentityId: x.id < y.id ? y.id : x.id,
            authorType: 'user',
            groupId: crypto.randomUUID(),
          });
        }),
    );
  }, 300_000);

  it('refuses after the team domains change, which decides who is team', async () => {
    await refusedAfter(
      (s) =>
        s.source.db.tenant(s.ws, (tx) =>
          setWorkspaceSettings(tx, { teamDomains: ['acme.com', 'agency.io'] }),
        ),
      (s) =>
        s.source.db.tenant(s.ws, async (tx) => {
          await setWorkspaceSettings(tx, { teamDomains: ['acme.com'] });
          await seedIdentity(tx, await seedConnection(tx));
        }),
    );
  }, 300_000);

  it('puts back a tag re-created between the nightly and the archive (S3, M2)', async () => {
    const s = await stage();
    const member = (await someone(s)).memberId;
    await s.source.db.tenant(s.ws, async (tx) => {
      await createTag(tx, { name: 'champion' });
      await deleteTag(tx, { tag: 'champion' } as never);
    });
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, async (tx) => {
      await createTag(tx, { name: 'champion' });
      await tagMember(tx, { memberId: member, tag: 'champion' });
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await s.overlay(target.url, hourly);
    const { rows } = await target.pool.query<{ deleted_at: Date | null; tagged: number }>(
      `select t.deleted_at, (select count(*)::int from member_tags m where m.tag_id = t.id) as tagged
         from tags t where t.name = 'champion'`,
    );
    // The archive wins: the tag is live again and the member carries it.
    expect(rows).toEqual([{ deleted_at: null, tagged: 1 }]);
  }, 300_000);

  it('refuses an archive with no manifest to say when it was taken', async () => {
    const s = await stage();
    const hourly = await s.hourly();
    const target = await s.restore(await s.nightly());
    await expect(
      overlayDecisions(target.url, { ...(await resolveDump(hourly, {})), manifest: null }, null),
    ).rejects.toMatchObject({ code: 'CONFIG', message: expect.stringMatching(/no manifest/) });
  }, 300_000);

  /**
   * Defence in depth for erasure, independently of the precondition: a row
   * about an erased member or identity, or a member merged into one, is never
   * written, whatever the archive holds. The erasure here is backdated so the
   * precondition passes and the filter is what is tested.
   */
  it('never writes a row about an erased person, however the archive came to hold it (H1)', async () => {
    const s = await stage();
    const f = await s.source.db.tenant(s.ws, async (tx) => {
      const c = await seedConnection(tx);
      return {
        a: await seedIdentity(tx, c),
        b: await seedIdentity(tx, c),
        c: await seedIdentity(tx, c),
      };
    });
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, async (tx) => {
      await createTag(tx, { name: 'champion' });
      await tagMember(tx, { memberId: f.a.memberId, tag: 'champion' });
      await tagMember(tx, { memberId: f.b.memberId, tag: 'champion' });
      await tagMember(tx, { memberId: f.c.memberId, tag: 'champion' });
      await setCustomField(tx, {
        memberId: f.a.memberId,
        field: 'phone',
        value: '+44 7700 900123',
      });
      await tx.insert(schema.reviewItems).values({
        aIdentityId: f.a.id < f.c.id ? f.a.id : f.c.id,
        bIdentityId: f.a.id < f.c.id ? f.c.id : f.a.id,
        score: 0.7,
        logit: 0.8,
        breakdown: { email: 'erase-me@private.example' },
        evidence: ['verified email erase-me@private.example'],
      });
    });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    // In the target: a erased an hour before the archive, and b merged into a.
    await target.pool.query(
      `insert into audit_events (workspace_id, actor_type, action, subjects, created_at)
       values ($1, 'system', 'member.redacted', $2::jsonb, now() - interval '1 hour')`,
      [s.ws, JSON.stringify({ memberId: f.a.memberId, identityIds: [f.a.id] })],
    );
    await target.pool.query(
      `update members set merged_into = $1, status = 'tombstone' where id = $2`,
      [f.a.memberId, f.b.memberId],
    );
    const result = await s.overlay(target.url, hourly);
    const row = (table: string) => result.tables.find((t) => t.table === table);
    // b's tag is read as a's (b was merged into a), the two become one row,
    // and that row is about an erased member.
    expect(row('member_tags')).toMatchObject({ inserted: 1, erased: 1 });
    expect(row('member_custom_values')).toMatchObject({ inserted: 0, erased: 1 });
    expect(row('review_items')).toMatchObject({ inserted: 0, erased: 1 });
    const { rows } = await target.pool.query<{ member_id: string }>(
      'select member_id from member_tags',
    );
    expect(rows.map((r) => r.member_id)).toEqual([f.c.memberId]);
    expect((await target.pool.query('select 1 from member_custom_values')).rows).toEqual([]);
    expect((await target.pool.query('select 1 from review_items')).rows).toEqual([]);
  }, 300_000);

  it('filters every member and identity column of every decision table (H1)', async () => {
    const s = await stage();
    // A column on a decision table that names a member or an identity, by a
    // foreign key or by its name. Each must be in ERASURE_COLUMNS, or an
    // erased person's rows in it would come back from an archive.
    const { rows } = await s.source.superuser.query<{
      table: string;
      column: string;
      kind: string;
    }>(
      `select distinct c.table_name as table, c.column_name as column,
              case when c.column_name = 'origin_member_id' then 'writtenOn'
                   when coalesce(p.relname, '') = 'identities' or c.column_name ~ 'identity_ids?$'
                   then 'identities' else 'members' end as kind
         from information_schema.columns c
         left join pg_attribute a on a.attrelid = to_regclass('public.' || c.table_name)
              and a.attname = c.column_name
         left join pg_constraint k on k.conrelid = a.attrelid and k.contype = 'f'
              and a.attnum = any(k.conkey) and c.column_name <> 'workspace_id'
         left join pg_class p on p.oid = k.confrelid
        where c.table_schema = 'public' and c.table_name = any($1::text[])
          and (p.relname in ('members', 'identities')
               or c.column_name ~ '(member|identity)_ids?$')
        order by 1, 2`,
      [[...DECISION_TABLES]],
    );
    expect(rows.length).toBeGreaterThan(0);
    const missing = rows
      .filter(
        (r) =>
          !(
            ERASURE_COLUMNS[r.table]?.[r.kind as 'members' | 'identities' | 'writtenOn'] ?? []
          ).includes(r.column),
      )
      .map((r) => `${r.table}.${r.column} (${r.kind})`);
    expect(missing, 'add these to ERASURE_COLUMNS in restore-decisions.ts').toEqual([]);
    // And nothing listed there is stale.
    const listed = Object.entries(ERASURE_COLUMNS).flatMap(([table, kinds]) =>
      [...(kinds.members ?? []), ...(kinds.identities ?? []), ...(kinds.writtenOn ?? [])].map(
        (c) => `${table}.${c}`,
      ),
    );
    expect(listed.sort()).toEqual(rows.map((r) => `${r.table}.${r.column}`).sort());
  }, 300_000);

  it('applies an erasure of note revisions made between the nightly and the archive (M1)', async () => {
    const s = await stage();
    const author = { type: 'user' as const, id: 'author' };
    const { member, note } = await s.source.db.tenant(s.ws, async (tx) => {
      const connection = await seedConnection(tx);
      const who = await seedIdentity(tx, connection);
      const added = await addNote(
        tx,
        {
          targetType: 'member',
          targetId: who.memberId,
          body: 'First draft',
          requestId: crypto.randomUUID(),
        },
        author,
      );
      const id = added.id;
      await updateNote(tx, { note_id: id, body: 'Second draft' }, author);
      return { member: who.memberId, note: id };
    });
    const nightly = await s.nightly();
    await redactMember(s.source.db, s.ws, { memberId: member, reason: 'erasure request' });
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    const bodies = async () =>
      (
        await target.pool.query<{ body: string | null }>(
          'select body from note_revisions where note_id = $1',
          [note],
        )
      ).rows.map((r) => r.body);
    expect(await bodies()).toEqual(['First draft']);
    await s.overlay(target.url, hourly);
    expect(await bodies()).toEqual([null]);
    const { rows } = await target.pool.query('select body, redacted_at from notes where id = $1', [
      note,
    ]);
    expect(rows[0]).toMatchObject({ body: null });
    expect(rows[0]?.redacted_at).not.toBeNull();
  }, 300_000);

  it('names the table when a guard trigger refuses a row, as a CONFIG error (M1)', async () => {
    const s = await stage();
    const tag = await s.source.db.tenant(s.ws, async (tx) => {
      const [row] = await tx.insert(schema.tags).values({ name: 'Before' }).returning();
      return row?.id as string;
    });
    const nightly = await s.nightly();
    await s.source.db.tenant(s.ws, (tx) =>
      tx.update(schema.tags).set({ name: 'After' }).where(eq(schema.tags.id, tag)),
    );
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    await target.pool.query(`
      create function al_refuse() returns trigger language plpgsql as $$
      begin raise exception 'tag % is frozen', old.id; end $$;
      create trigger al_refuse before update on tags for each row execute function al_refuse();`);
    await expect(s.overlay(target.url, hourly)).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringMatching(new RegExp(`^tags: tag ${tag} is frozen`)),
    });
  }, 300_000);

  it('lists rows removed since the nightly by key, and the follow-up per workspace (L5)', async () => {
    const s = await stage();
    const { member, tag } = await s.source.db.tenant(s.ws, async (tx) => {
      const connection = await seedConnection(tx);
      const who = await seedIdentity(tx, connection);
      const [row] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      await tx
        .insert(schema.memberTags)
        .values({ memberId: who.memberId, tagId: row?.id as string });
      return { member: who.memberId, tag: row?.id as string };
    });
    const nightly = await s.nightly();
    // Taken off somebody after the nightly: the archive cannot say so.
    await s.source.db.tenant(s.ws, (tx) =>
      tx.delete(schema.memberTags).where(eq(schema.memberTags.tagId, tag)),
    );
    const hourly = await s.hourly();
    const target = await s.restore(nightly);
    const result = await s.overlay(target.url, hourly);
    expect(result.tables.find((t) => t.table === 'member_tags')).toMatchObject({
      notInArchive: 1,
      notInArchiveKeys: [{ workspace_id: s.ws, member_id: member, tag_id: tag }],
    });
    expect(result.workspaces).toEqual([s.ws]);
    // `profiles rebuild` refuses to run without a workspace.
    expect(result.next).toEqual([`ocmgr profiles rebuild --workspace ${s.ws} --json`]);
  }, 300_000);
});

/**
 * The overlay needs a pg_restore at least as new as the archive. Ubuntu's
 * pg_wrapper can select an older installed client when no server is named,
 * so the overlay locates a suitable binary or reports the versions and what
 * to install, including pg_restore's own error.
 */
describe.skipIf(databaseUrl() === null || !tools.all)('restore --decisions client tools', () => {
  /** A directory whose only pg_restore says it is 16 and reads nothing. */
  async function oldClient(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-pg16-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'pg_restore');
    await writeFile(
      path,
      `#!/bin/sh
for a in "$@"; do [ "$a" = --version ] && { echo "pg_restore (PostgreSQL) 16.15"; exit 0; }; done
echo "pg_restore: error: unsupported version (1.16) in file header" >&2
exit 1
`,
    );
    await chmod(path, 0o755);
    return dir;
  }

  it('refuses up front, naming both versions, when no installed pg_restore is new enough', async () => {
    const dir = await oldClient();
    const saved = process.env.PATH;
    process.env.PATH = `${dir}:/usr/bin:/bin`;
    try {
      await expect(pgRestoreFor(99)).rejects.toMatchObject({
        code: 'CONFIG',
        message: 'pg_restore is 16 and the archive was written by PostgreSQL 99',
        hint: expect.stringMatching(/postgresql-client-99/),
      });
    } finally {
      process.env.PATH = saved;
    }
  });

  it('uses the pg_restore on PATH when it is new enough', async () => {
    await expect(pgRestoreFor(1)).resolves.toBe('pg_restore');
  });

  it('puts pg_restore’s own error in the message, not only an exit code', async () => {
    const s = await stage();
    const target = await s.restore(await s.nightly());
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-junk-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const junk = join(dir, 'ocmgr-decisions-junk.dump');
    await writeFile(junk, 'not an archive');
    await expect(
      overlayDecisions(
        target.url,
        {
          path: junk,
          origin: junk,
          manifest: null,
          encrypted: false,
          authenticated: false,
          cleanup: async () => {},
        },
        null,
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringMatching(/^pg_restore could not read .*: pg_restore: error: /),
    });
  }, 300_000);
});
