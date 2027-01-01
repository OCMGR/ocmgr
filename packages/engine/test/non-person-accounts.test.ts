import type { SegmentFilter } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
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
import { getDigest } from '../src/digest.js';
import { ingest } from '../src/ingest.js';
import { listMembers } from '../src/members-list.js';
import { classifyNonPersonAccounts, clearNonPersonAccount } from '../src/non-person-accounts.js';
import { getPresenceSummary } from '../src/presence-summary.js';
import { listActivity } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import {
  assertDmDestinationIsTeam,
  slackUserIdForEmail,
  teamSlackUserIds,
} from '../src/routing/destinations.js';
import { refreshSegment, segmentMembershipCounts } from '../src/segment-membership.js';
import { listSegments } from '../src/segment-store.js';
import { previewSegment } from '../src/segment-surface.js';
import { createSegment } from '../src/segments.js';
import { importSlackExportBatch } from '../src/slack-export-upload.js';
import { isOutsideCommunitySql, teamMemberIds } from '../src/team-state.js';

const at = '2026-10-01T10:00:00.000Z';
const actor = { type: 'user' as const };

describe.skipIf(databaseUrl() === null)('accounts Slack says are not people', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /** A browser-upload export connection with legacy imported accounts. */
  const fixture = async (accounts: string[]) => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connection = await run(async (tx) => {
      const id = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'slack-export', browserUpload: true, teamId: 'TTEST' } })
        .where(eq(schema.connections.id, id));
      return id;
    });
    const imported = (connectionId: string, externalIds: string[]) =>
      run(async (tx) => {
        const ingestRunId = await seedIngestRun(tx, connectionId);
        await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: externalIds.map((externalId) => ({
            source: 'slack' as const,
            connectionId,
            externalId,
            field: 'name' as const,
            value: `Account ${externalId}`,
            verified: false,
            observedAt: at,
            ingestRunId,
          })),
          activities: externalIds.map((externalId) => ({
            source: 'slack' as const,
            connectionId,
            externalId: `msg:C1:${externalId}`,
            identityExternalId: externalId,
            type: 'message',
            occurredAt: at,
            payload: { channel: 'C1' },
            ingestRunId,
          })),
        });
        for (const identity of await tx.select().from(schema.identities)) {
          if (identity.memberId) continue;
          const [member] = await tx.insert(schema.members).values({}).returning();
          if (!member) throw new Error('missing member');
          await tx
            .update(schema.identities)
            .set({ memberId: member.id })
            .where(eq(schema.identities.id, identity.id));
        }
      });
    await imported(connection, accounts);
    const memberOf = async (externalId: string) => {
      const [row] = await run((tx) =>
        tx.select().from(schema.identities).where(eq(schema.identities.externalId, externalId)),
      );
      if (!row?.memberId) throw new Error(`no member for ${externalId}`);
      return row.memberId;
    };
    const merge = async (keep: string, other: string) => {
      const member = await memberOf(keep);
      await run((tx) =>
        tx
          .update(schema.identities)
          .set({ memberId: member })
          .where(eq(schema.identities.externalId, other)),
      );
    };
    const users = (records: Record<string, unknown>[], connectionId = connection) =>
      run((tx) =>
        importSlackExportBatch(
          tx,
          {
            id: connectionId,
            batchId:
              `${connectionId.replaceAll('-', '')}${String(Math.random()).slice(2, 12).padEnd(32, '0')}`
                .slice(0, 64)
                .replace(/[^a-f0-9]/g, 'a'),
            observedAt: at,
            kind: 'users',
            usersComplete: true,
            records,
          },
          actor,
        ),
      );
    const classify = (options: { dryRun?: boolean; includeCleared?: boolean } = {}) =>
      run((tx) => classifyNonPersonAccounts(tx, { ...options, by: actor }));
    const community = async () =>
      new Set(
        (await run((tx) => listMembers(tx, { team: false, limit: 100 }))).members.map(
          (m) => m.memberId,
        ),
      );
    const analytics = async () =>
      Number(
        (
          await runQuery(t.db, ws, {
            sql: 'select count(*)::int as n from analytics.members where not is_team',
          })
        ).rows[0]?.n,
      );
    const analyticsTeam = async (member: string) =>
      (
        await runQuery(t.db, ws, {
          sql: 'select is_team from analytics.members where member_id = $1::uuid',
          params: { 1: member },
        })
      ).rows[0]?.is_team;
    return {
      ws,
      run,
      connection,
      imported,
      memberOf,
      merge,
      users,
      classify,
      community,
      analytics,
      analyticsTeam,
    };
  };

  it('counts nothing and writes nothing on a dry run, then excludes exactly that many', async () => {
    const f = await fixture(['UBOT', 'UAPP', 'UHUMAN']);
    await f.users([
      { id: 'UBOT', is_bot: true },
      { id: 'USLACKBOT', is_bot: false },
      { id: 'UHUMAN', is_bot: false },
    ]);
    const bot = await f.memberOf('UBOT');
    const human = await f.memberOf('UHUMAN');
    const observations = () => f.run((tx) => tx.select().from(schema.observations));
    const activity = () => f.run((tx) => tx.select().from(schema.activityEvents));
    const beforeObservations = await observations();
    const beforeActivity = await activity();
    expect((await f.community()).has(bot)).toBe(true);
    expect(await f.analytics()).toBe(3);

    const dry = await f.classify({ dryRun: true });
    expect(dry).toMatchObject({
      dryRun: true,
      evidencedAccounts: 2,
      classifiedAccounts: 1,
      alreadyClassifiedAccounts: 0,
      excludedMembers: 1,
      mixedMembers: 0,
    });
    expect((await f.community()).has(bot)).toBe(true);
    const audits = () =>
      f.run((tx) => tx.select().from(schema.auditEvents).where(sql`action like 'non_person.%'`));
    expect(await audits()).toEqual([]);

    const real = await f.classify();
    expect(real).toMatchObject({ dryRun: false, classifiedAccounts: 1, excludedMembers: 1 });
    const left = await f.community();
    expect(left.has(bot)).toBe(false);
    expect(left.has(human)).toBe(true);
    // UAPP is not named by Slack: an account with no word stays in the community.
    expect(left.has(await f.memberOf('UAPP'))).toBe(true);
    expect(await f.analytics()).toBe(2);
    // Not staff: findable among everyone, and not in the team-only view.
    expect((await f.run((tx) => teamMemberIds(tx, [bot, human]))).has(bot)).toBe(false);
    const listed = async (team?: boolean) =>
      (
        await f.run((tx) =>
          listMembers(tx, { limit: 100, ...(team === undefined ? {} : { team }) }),
        )
      ).members.map((m) => m.memberId);
    expect(await listed()).toContain(bot);
    expect(await listed(true)).not.toContain(bot);
    expect(await observations()).toEqual(beforeObservations);
    expect(await activity()).toEqual(beforeActivity);
    expect(await audits()).toMatchObject([
      { action: 'non_person.classified', subjects: { memberId: bot } },
    ]);

    expect(await f.classify()).toMatchObject({
      classifiedAccounts: 0,
      alreadyClassifiedAccounts: 1,
    });
  });

  it('only takes Slack saying is_bot, so an app user and an old export row stay in', async () => {
    const f = await fixture(['UAPPUSER', 'UOLD']);
    await f.users([{ id: 'UAPPUSER', is_bot: false, is_app_user: true }]);
    // A legacy classification without a reason cannot identify its cause.
    await f.run((tx) =>
      tx.insert(schema.pieceStore).values({
        connectionId: f.connection,
        key: 'slack-export:non-person:UOLD',
        value: true,
      }),
    );
    const result = await f.classify();
    expect(result).toMatchObject({ evidencedAccounts: 0, classifiedAccounts: 0 });
    expect(result.connectionsWithoutEvidence).toEqual([f.connection]);
    expect((await f.community()).has(await f.memberOf('UAPPUSER'))).toBe(true);
    expect((await f.community()).has(await f.memberOf('UOLD'))).toBe(true);
  });

  it('flags a member with a bot account and a human one, and changes neither', async () => {
    const f = await fixture(['UBOT', 'UHUMAN']);
    await f.users([
      { id: 'UBOT', is_bot: true },
      { id: 'UHUMAN', is_bot: false },
    ]);
    await f.merge('UHUMAN', 'UBOT');
    const member = await f.memberOf('UHUMAN');
    const result = await f.classify();
    expect(result).toMatchObject({
      classifiedAccounts: 0,
      excludedMembers: 0,
      mixedMembers: 1,
      mixedMemberIds: [member],
    });
    expect((await f.community()).has(member)).toBe(true);
    expect(await f.analyticsTeam(member)).toBe(false);
  });

  it('counts a member again if a merge gives a classified bot a human account', async () => {
    const f = await fixture(['UBOT', 'UHUMAN']);
    await f.users([{ id: 'UBOT', is_bot: true }]);
    await f.classify();
    const bot = await f.memberOf('UBOT');
    expect((await f.community()).has(bot)).toBe(false);
    await f.merge('UBOT', 'UHUMAN');
    expect((await f.community()).has(bot)).toBe(true);
    expect(await f.analyticsTeam(bot)).toBe(false);
    expect((await f.run((tx) => teamMemberIds(tx, [bot]))).has(bot)).toBe(false);
    expect(await f.classify()).toMatchObject({ mixedMembers: 1, mixedMemberIds: [bot] });
  });

  it('excludes a bot with accounts on two Slack connections', async () => {
    const f = await fixture(['UBOT']);
    const second = await f.run(async (tx) => {
      const id = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'slack-export', browserUpload: true, teamId: 'TTWO' } })
        .where(eq(schema.connections.id, id));
      return id;
    });
    await f.imported(second, ['UBOT2']);
    await f.merge('UBOT', 'UBOT2');
    await f.users([{ id: 'UBOT', is_bot: true }]);
    await f.users([{ id: 'UBOT2', is_bot: true }], second);
    expect(await f.classify()).toMatchObject({ classifiedAccounts: 2, excludedMembers: 1 });
    expect((await f.community()).has(await f.memberOf('UBOT'))).toBe(false);
  });

  it('reverses for one member, a re-run respects that, and it can be applied again', async () => {
    const f = await fixture(['UBOT']);
    await f.users([{ id: 'UBOT', is_bot: true }]);
    await f.classify();
    const bot = await f.memberOf('UBOT');
    expect(
      await f.run((tx) =>
        clearNonPersonAccount(tx, { memberId: bot, reason: 'It is Ada', by: actor }),
      ),
    ).toMatchObject({ memberId: bot, clearedAccounts: 1 });
    expect((await f.community()).has(bot)).toBe(true);
    expect(await f.classify()).toMatchObject({
      classifiedAccounts: 0,
      clearedByPersonAccounts: 1,
      excludedMembers: 0,
    });
    expect((await f.community()).has(bot)).toBe(true);
    expect(await f.classify({ includeCleared: true })).toMatchObject({ classifiedAccounts: 1 });
    expect((await f.community()).has(bot)).toBe(false);
    const audits = await f.run((tx) =>
      tx.select().from(schema.auditEvents).where(sql`action like 'non_person.%'`),
    );
    expect(audits.map((a) => a.action)).toEqual([
      'non_person.classified',
      'non_person.cleared',
      'non_person.classified',
    ]);
  });

  it('does not reverse a classification when an older human roster is retried', async () => {
    const f = await fixture(['UBOT']);
    const old = {
      id: f.connection,
      batchId: 'c'.repeat(64),
      observedAt: at,
      kind: 'users' as const,
      usersComplete: true as const,
      records: [{ id: 'UBOT', is_bot: false }],
    };
    const upload = () => f.run((tx) => importSlackExportBatch(tx, old, actor));
    const first = await upload();
    await f.users([{ id: 'UBOT', is_bot: true }]);
    expect(await f.classify()).toMatchObject({ classifiedAccounts: 1 });
    expect(await upload()).toEqual({ ...first, duplicate: true });
    expect((await f.community()).has(await f.memberOf('UBOT'))).toBe(false);
    expect(await f.classify()).toMatchObject({ alreadyClassifiedAccounts: 1 });
    expect(
      await f.run((tx) =>
        tx.select().from(schema.auditEvents).where(sql`action = 'non_person.reversed'`),
      ),
    ).toHaveLength(0);
  });

  it('lets a later export saying this is a person undo it without a re-run', async () => {
    const f = await fixture(['UBOT']);
    await f.users([{ id: 'UBOT', is_bot: true }]);
    await f.classify();
    const bot = await f.memberOf('UBOT');
    await f.users([{ id: 'UBOT', is_bot: false }]);
    expect((await f.community()).has(bot)).toBe(true);
    // It changed who counts, so it is on the record, as the system's doing.
    expect(
      await f.run((tx) =>
        tx.select().from(schema.auditEvents).where(sql`action = 'non_person.reversed'`),
      ),
    ).toMatchObject([{ actorType: 'system', actorId: null, subjects: { memberId: bot } }]);
    // Saying so again is no second change.
    await f.users([{ id: 'UBOT', is_bot: false }]);
    expect(
      await f.run((tx) =>
        tx.select().from(schema.auditEvents).where(sql`action = 'non_person.reversed'`),
      ),
    ).toHaveLength(1);
    expect(await f.classify()).toMatchObject({ evidencedAccounts: 0, classifiedAccounts: 0 });
    // Said a bot again: that is not a person's decision, so a re-run applies.
    await f.users([{ id: 'UBOT', is_bot: true }]);
    expect(await f.classify()).toMatchObject({ classifiedAccounts: 1 });
    expect((await f.community()).has(bot)).toBe(false);
  });

  it('takes the same word from the path import and the Slack API through a page', async () => {
    const f = await fixture(['UBOT', 'UHUMAN']);
    await f.run(async (tx) =>
      ingest(tx, {
        connectionId: f.connection,
        ingestRunId: await seedIngestRun(tx, f.connection),
        fragments: [],
        activities: [],
        nonPersonAccounts: { bots: ['UBOT'], people: ['UHUMAN'], observedAt: at },
      } as Parameters<typeof ingest>[1]),
    );
    expect(await f.classify()).toMatchObject({ evidencedAccounts: 1, classifiedAccounts: 1 });
  });

  it('erases the reason a person gave for clearing, with the member', async () => {
    const f = await fixture(['UBOT']);
    await f.users([{ id: 'UBOT', is_bot: true }]);
    await f.classify();
    const bot = await f.memberOf('UBOT');
    await f.run((tx) =>
      clearNonPersonAccount(tx, { memberId: bot, reason: 'This is Ada Lovelace', by: actor }),
    );
    const row = async () =>
      (
        await f.run((tx) =>
          tx.select().from(schema.auditEvents).where(sql`action = 'non_person.cleared'`),
        )
      )[0];
    expect(await row()).toMatchObject({ reason: 'This is Ada Lovelace' });
    expect(JSON.stringify((await row())?.after ?? null)).not.toContain('Ada');
    await redactMember(t.db, f.ws, { memberId: bot, reason: 'Synthetic' });
    expect(await row()).toMatchObject({ reason: null });
    expect((await row())?.after ?? null).toBeNull();
  });

  it('erases the classification with the member, and isolates it by workspace', async () => {
    const f = await fixture(['UBOT']);
    await f.users([{ id: 'UBOT', is_bot: true }]);
    await f.classify();
    const rows = () => f.run((tx) => tx.select().from(schema.nonPersonAccounts));
    expect(await rows()).toHaveLength(1);
    const other = await seedWorkspace(t.system);
    expect(await t.db.tenant(other, (tx) => tx.select().from(schema.nonPersonAccounts))).toEqual(
      [],
    );
    await expect(f.run((tx) => tx.delete(schema.nonPersonAccounts))).rejects.toThrow();
    await redactMember(t.db, f.ws, { memberId: await f.memberOf('UBOT'), reason: 'Synthetic' });
    expect(await rows()).toMatchObject([
      { externalId: null, evidence: null, classifiedAt: null, redactedAt: expect.any(Date) },
    ]);
    // A later list naming the erased account does not bring it back.
    await f.users([{ id: 'UBOT', is_bot: true }]);
    expect(await rows()).toHaveLength(1);
  });

  it('keeps a classified bot out of what means staff, and analytics altogether', async () => {
    const f = await fixture(['UBOT', 'UHUMAN']);
    await f.users([{ id: 'UBOT', is_bot: true }]);
    await f.classify();
    const bot = await f.memberOf('UBOT');
    const human = await f.memberOf('UHUMAN');
    // A filter on who is staff finds staff, and a bot is not.
    const staffFilter = await f.run((tx) =>
      previewSegment(
        tx,
        { filter: { field: 'contact.is_team', op: 'is', value: true } },
        { team: true },
      ),
    );
    expect(staffFilter.count).toBe(0);
    expect(await f.analyticsTeam(bot)).toBeUndefined();
    expect(await f.analyticsTeam(human)).toBe(false);
    const activity = await runQuery(t.db, f.ws, {
      sql: 'select count(distinct member_id)::int as n from analytics.activity',
    });
    expect(activity.rows[0]?.n).toBe(1);
    // A segment's excluded-staff number is staff, whichever way it reads.
    const preview = await f.run((tx) =>
      previewSegment(tx, { filter: { field: 'contact.is_team', op: 'is', value: false } }),
    );
    expect(preview).toMatchObject({ count: 1, teamExcluded: 0 });
  });

  it('never lets a rule or a card reach a classified bot, by id or by address', async () => {
    const f = await fixture(['UBOT', 'UTEAM']);
    await f.run(async (tx) => {
      const ingestRunId = await seedIngestRun(tx, f.connection);
      await ingest(tx, {
        connectionId: f.connection,
        ingestRunId,
        fragments: [
          ['UBOT', 'bot@example.test'],
          ['UTEAM', 'staff@example.test'],
        ].flatMap(([externalId, value]) =>
          externalId && value
            ? [
                {
                  source: 'slack' as const,
                  connectionId: f.connection,
                  externalId,
                  field: 'email' as const,
                  value,
                  verified: false,
                  observedAt: at,
                  ingestRunId,
                },
              ]
            : [],
        ),
        activities: [],
      });
      const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!tag) throw new Error('missing tag');
      await tx
        .insert(schema.memberTags)
        .values({ memberId: await f.memberOf('UTEAM'), tagId: tag.id });
    });
    await f.users([{ id: 'UBOT', is_bot: true }]);
    await f.classify();
    await expect(
      f.run((tx) => assertDmDestinationIsTeam(tx, f.connection, 'UBOT')),
    ).rejects.toThrow();
    await expect(
      f.run((tx) => assertDmDestinationIsTeam(tx, f.connection, 'UTEAM')),
    ).resolves.not.toThrow();
    expect(await f.run((tx) => teamSlackUserIds(tx, f.connection, ['UBOT', 'UTEAM']))).toEqual(
      new Set(['UTEAM']),
    );
    expect(
      await f.run((tx) => slackUserIdForEmail(tx, f.connection, 'bot@example.test')),
    ).toBeUndefined();
    expect(await f.run((tx) => slackUserIdForEmail(tx, f.connection, 'staff@example.test'))).toBe(
      'UTEAM',
    );
  });

  it('keeps a classified bot out of presence cohorts, and their filters say the same', async () => {
    const f = await fixture(['UBOT', 'UHUMAN']);
    await f.users([{ id: 'UBOT', is_bot: true }]);
    await f.classify();
    const bot = await f.memberOf('UBOT');
    const human = await f.memberOf('UHUMAN');
    await f.run(async (tx) => {
      await tx.insert(schema.presenceSources).values({ connectionId: f.connection, mode: 'push' });
      const accounts = await tx.select().from(schema.identities);
      for (const account of accounts)
        await tx.insert(schema.presenceDays).values(
          Array.from({ length: 10 }, (_, n) => ({
            connectionId: f.connection,
            identityId: account.id,
            day: new Date(Date.now() - (n + 1) * 86400_000).toISOString().slice(0, 10),
            basis: 'daily_active' as const,
          })),
        );
    });
    const summary = await f.run((tx) => getPresenceSummary(tx, {}));
    expect(summary.cohorts.regulars.count).toBe(1);
    expect(summary.cohorts.regulars.sample.map((row) => row.memberId)).toEqual([human]);
    expect(summary.people).toBe(1);
    // Not staff, so not the number said to be staff.
    expect(summary.teamExcluded).toBe(0);
    const preview = await f.run((tx) =>
      previewSegment(tx, { filter: summary.cohorts.regulars.filter }, { team: true }),
    );
    expect(preview.count).toBe(1);
    const everyone = await f.run((tx) => getPresenceSummary(tx, { includeTeam: true }));
    expect(everyone.cohorts.regulars.count).toBe(2);
    expect(everyone.cohorts.regulars.sample.map((row) => row.memberId)).toContain(bot);
  });

  it('does not mark a classified bot needing a reply or making a first contribution', async () => {
    const f = await fixture(['UBOT', 'UHUMAN']);
    await f.run(async (tx) => {
      const accounts = await tx.select().from(schema.identities);
      for (const account of accounts)
        await tx.insert(schema.activityEvents).values({
          connectionId: f.connection,
          identityId: account.id,
          externalId: `question:${account.externalId}`,
          type: 'question',
          occurredAt: new Date(at),
          threadRef: `thread:${account.externalId}`,
          ref: 'https://example.test/question',
        });
    });
    await f.users([{ id: 'UBOT', is_bot: true }]);
    const marks = async () => {
      const page = await f.run((tx) => listActivity(tx, { limit: 50, include: ['status'] }));
      const question = (member: string) =>
        page.events.find((event) => event.memberId === member && event.type === 'question');
      return {
        bot: question(await f.memberOf('UBOT')),
        human: question(await f.memberOf('UHUMAN')),
      };
    };
    expect((await marks()).bot?.needsReply).toBe(true);
    await f.classify();
    const after = await marks();
    expect(after.bot).toBeDefined();
    expect(after.bot?.needsReply).toBe(false);
    expect(after.bot?.firstContribution ?? false).toBe(false);
    expect(after.human?.needsReply).toBe(true);
    const filtered = await f.run((tx) => listActivity(tx, { limit: 50, needsReply: true }));
    expect(filtered.events.map((event) => event.memberId)).toEqual([await f.memberOf('UHUMAN')]);
  });

  it('says staff when it says how many staff a segment leaves out, everywhere it is read', async () => {
    const f = await fixture(['USTAFF1', 'USTAFF2', 'USTAFF3', 'UBOT1', 'UBOT2', 'UHUMAN']);
    await f.users([
      { id: 'UBOT1', is_bot: true },
      { id: 'UBOT2', is_bot: true },
    ]);
    await f.classify();
    const filter: SegmentFilter = { field: 'contact.sources', op: 'any_of', value: ['slack'] };
    const segment = await f.run(async (tx) => {
      const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!tag) throw new Error('missing tag');
      for (const account of ['USTAFF1', 'USTAFF2', 'USTAFF3'])
        await tx
          .insert(schema.memberTags)
          .values({ memberId: await f.memberOf(account), tagId: tag.id });
      const created = await createSegment(tx, {
        name: 'Everyone in Slack',
        definition: { filter },
        actor,
      });
      await refreshSegment(tx, created.id);
      return created.id;
    });
    const preview = await f.run((tx) => previewSegment(tx, { filter }));
    expect(preview).toMatchObject({ count: 1, teamExcluded: 3 });
    for (const page of [
      await f.run((tx) => listSegments(tx, { details: false })),
      await f.run((tx) => listSegments(tx)),
    ])
      expect(page.segments[0]).toMatchObject({ memberCount: 1, teamExcluded: 3 });
    expect(await f.run((tx) => segmentMembershipCounts(tx, segment))).toMatchObject({
      memberCount: 1,
      teamExcluded: 3,
    });
    const digest = await getDigest(
      {
        run: f.run,
        connections: async () => [],
      },
      { sections: ['kpis'] },
    );
    expect(digest.team_excluded).toBe(3);
  });

  it('adds nothing to a community statement of a workspace with none, and stays correct', async () => {
    const f = await fixture(['UBOT']);
    const text = (settings: Parameters<typeof isOutsideCommunitySql>[0]) =>
      new PgDialect().sqlToQuery(isOutsideCommunitySql(settings)).sql;
    const { getWorkspaceSettings } = await import('../src/team-state.js');
    expect(text(await f.run((tx) => getWorkspaceSettings(tx)))).not.toContain(
      'non_person_accounts',
    );
    await f.users([{ id: 'UBOT', is_bot: true }]);
    await f.classify();
    expect(text(await f.run((tx) => getWorkspaceSettings(tx)))).toContain('non_person_accounts');
  });
});
