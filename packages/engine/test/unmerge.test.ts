/**
 * The unmerge surface's safety properties (ADR 0016).
 *
 * `listLinks` and `listAudit` are reads and the round-trip suites already cover
 * what they return. What is here is the four ways this surface can be wrong in
 * a way nobody notices:
 *
 * 1. **An undo that does not stay undone.** Nothing in the matcher looks at
 *    removed links — `match` reads `negative_assertions` and nothing else — so
 *    an undo that records nothing is re-created by the next run and the person
 *    who did it is never told.
 * 2. **A pinned merge undone by an integration.** A pin is what somebody
 *    reached for when the matcher kept getting a pair wrong. The database only
 *    defends it against `system` and `import` actors, and every REST call is an
 *    `api` actor.
 * 3. **A split that happens to the wrong member.** The route is
 *    `POST /v1/members/{id}/split`; the address has to be the thing that
 *    changes.
 * 4. **A caller's typo reported as a bug in ocmgr.** A bad cursor or a
 *    `since` that is not a date must not produce a 500 with a stack in the log.
 */
import { link, schema } from '@ocmgr/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  bulkUnmerge,
  classifyError,
  explainMember,
  IdentityNotFoundError,
  LinkNotFoundError,
  listAudit,
  listLinks,
  PinnedLinkError,
  splitMemberIdentity,
  unmergeLink,
} from '../src/index.js';

describe.skipIf(databaseUrl() === null)('unmerge', () => {
  let t: TestDatabase;
  let ws: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });

  /** Two accounts, merged. Returns both identity ids and the link's id. */
  async function mergedPair(overrides: Parameters<typeof linkMeta>[0] = {}) {
    return t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const a = await seedIdentity(tx, connectionId);
      const b = await seedIdentity(tx, connectionId);
      const { linkId } = await link(tx, a.id, b.id, linkMeta(overrides));
      return { a: a.id, b: b.id, linkId };
    });
  }

  const activeNegatives = (a: string, b: string) => {
    const [x, y] = a < b ? [a, b] : [b, a];
    return t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.negativeAssertions.id })
        .from(schema.negativeAssertions)
        .where(
          and(
            eq(schema.negativeAssertions.aIdentityId, x as string),
            eq(schema.negativeAssertions.bIdentityId, y as string),
            isNull(schema.negativeAssertions.revokedAt),
          ),
        ),
    );
  };

  it('lists and undoes only merges within the requested microsecond bounds', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx);
      const a = await seedIdentity(tx, connectionId);
      const b = await seedIdentity(tx, connectionId);
      const c = await seedIdentity(tx, connectionId);
      const meta = linkMeta({ now: new Date('2026-10-01T00:00:00.123Z') });
      await link(tx, a.id, b.id, meta);
      await link(tx, a.id, c.id, meta);

      const before = '2026-10-01T00:00:00.123001Z';
      const at = '2026-10-01T00:00:00.123002Z';
      const after = '2026-10-01T00:00:00.123003Z';
      const [edge] = await tx
        .insert(schema.links)
        .values({
          id: '00000000-0000-4000-8000-000000000001',
          aIdentityId: b.id < c.id ? b.id : c.id,
          bIdentityId: b.id < c.id ? c.id : b.id,
          method: 'manual',
          confidence: 1,
          createdByType: 'user',
          createdAt: sql`${at}::timestamptz`,
        })
        .returning({ id: schema.links.id });
      if (!edge) throw new Error('Missing precise link');
      await tx.insert(schema.auditEvents).values({
        action: 'link.added',
        actorType: 'user',
        subjects: { linkId: edge.id },
        createdAt: sql`${at}::timestamptz`,
      });
      expect((await listLinks(tx, { until: before })).total).toBe(2);
      expect((await listLinks(tx, { since: after })).total).toBe(0);
      expect((await listLinks(tx, { since: '2026-10-01T00:00:00.123002001Z' })).total).toBe(0);
      expect((await listLinks(tx, { until: '2026-10-01T00:00:00.123001999Z' })).total).toBe(2);
      const exact = await listLinks(tx, { since: at, until: at });
      expect(exact.links).toMatchObject([{ linkId: edge.id, createdAt: at }]);
      const history = await explainMember(tx, a.memberId);
      expect(history.links.at(-1)).toMatchObject({ linkId: edge.id, createdAt: at });
      const [closed] = await tx
        .insert(schema.links)
        .values({
          aIdentityId: b.id < c.id ? b.id : c.id,
          bIdentityId: b.id < c.id ? c.id : b.id,
          method: 'manual',
          confidence: 1,
          createdByType: 'user',
          createdAt: sql`${before}::timestamptz`,
          removedAt: sql`${after}::timestamptz`,
          removedByType: 'user',
        })
        .returning({ id: schema.links.id });
      expect(
        (await explainMember(tx, a.memberId)).links.find((l) => l.linkId === closed?.id),
      ).toMatchObject({
        createdAt: before,
        removedAt: after,
      });
      const audit = await listAudit(tx, { action: 'link.added', since: before });
      expect(audit.events).toMatchObject([{ subjects: { linkId: edge.id }, createdAt: at }]);
      expect((await listAudit(tx, { action: 'link.added', since: after })).total).toBe(0);

      const options = {
        filter: { since: before, until: after },
        by: userActor,
        reason: 'Undo the selected merge',
      };
      const preview = await bulkUnmerge(tx, { ...options, dryRun: true });
      expect(preview.preview.map((row) => row.linkId)).toEqual([edge.id]);
      expect(await bulkUnmerge(tx, options)).toMatchObject({ selected: 1, removed: 1 });
      expect((await listLinks(tx)).total).toBe(2);

      // 1 October reads as 10 January if a client parses SQL DMY as MDY.
      await tx.execute(sql`set local DateStyle = 'SQL, DMY'`);
      await tx.execute(sql`set local time zone 'Asia/Kathmandu'`);
      const removed = { linkId: closed?.id, createdAt: before, removedAt: after };
      expect(
        (await listLinks(tx, { includeRemoved: true, since: before, until: before })).links,
      ).toMatchObject([removed]);
      expect((await explainMember(tx, a.memberId)).links).toContainEqual(
        expect.objectContaining(removed),
      );
      expect((await listAudit(tx, { action: 'link.added', since: before })).events).toMatchObject([
        { createdAt: at },
      ]);
    });
  });

  it('reads the merge reason and keeps it distinct from the later undo reason', async () => {
    const { linkId } = await mergedPair({ evidence: { reason: 'Confirmed ada@example.org' } });
    const mergeReason = 'Confirmed a***@example.org';
    const removalReason = 'Belongs to b***@example.org';
    const before = await t.db.tenant(ws, (tx) => listLinks(tx));
    const row = before.links.find((l) => l.linkId === linkId);
    if (!row) throw new Error('missing link');
    expect(row).toMatchObject({ reason: mergeReason, mergeReason });
    expect(
      (await t.db.tenant(ws, (tx) => explainMember(tx, row.memberId))).links.find(
        (l) => l.linkId === linkId,
      ),
    ).toMatchObject({ mergeReason });
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, linkId, { by: userActor, reason: 'Belongs to bob@example.org' }),
    );
    const after = await t.db.tenant(ws, (tx) => listLinks(tx, { includeRemoved: true }));
    const reasons = { mergeReason, removalReason, reason: removalReason };
    expect(after.links.find((l) => l.linkId === linkId)).toMatchObject(reasons);
    const history = await t.db.tenant(ws, (tx) => explainMember(tx, row.memberId));
    expect(history.links.find((l) => l.linkId === linkId)).toMatchObject(reasons);
    const audit = await t.db.tenant(ws, (tx) => listAudit(tx, { action: 'link.removed' }));
    expect(audit.events.find((r) => r.subjects.linkId === linkId)?.reason).toBe(removalReason);
  });

  it('records that the pair is not the same person, so the next match run cannot re-merge it', async () => {
    const { a, b, linkId } = await mergedPair();
    const result = await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, linkId, { by: userActor, reason: 'different people' }),
    );
    expect(result.removed).toBe(true);
    expect(result.members).toHaveLength(2);
    expect(result.negativeGroupId).toBeDefined();
    expect(await activeNegatives(a, b)).toHaveLength(1);

    // The database itself refuses the re-link: it does not depend on the
    // matcher remembering to ask.
    await expectDbError(
      t.db.tenant(ws, (tx) => link(tx, a, b, linkMeta())),
      /contradicted by active negative assertion/,
    );
  });

  it('allowRelink leaves the pair open to being merged again', async () => {
    const { a, b, linkId } = await mergedPair();
    const result = await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, linkId, { by: userActor, reason: 'thin evidence', allowRelink: true }),
    );
    expect(result.negativeGroupId).toBeUndefined();
    expect(await activeNegatives(a, b)).toHaveLength(0);
    // The matcher may propose it again, which is what the flag asked for.
    await expect(t.db.tenant(ws, (tx) => link(tx, a, b, linkMeta()))).resolves.toBeDefined();
  });

  /**
   * The dangerous case, and the reason the assertion is conditional.
   * `links_reject_negated` compares *members*, so an assertion between two
   * identities that are still one member reads as "this member is not itself"
   * and would refuse every future link into it. A removal that did not separate
   * anybody therefore asserts nothing — which is also the honest answer, since
   * the graph still says they are one person.
   *
   * `links_open_pair_key` allows one open link per pair, so the second path has
   * to go the long way round: a—b, a—c, b—c, then undo a—b.
   */
  it('asserts nothing when other links still hold the pair together', async () => {
    const { a, b, linkId } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const x = await seedIdentity(tx, connectionId);
      const y = await seedIdentity(tx, connectionId);
      const z = await seedIdentity(tx, connectionId);
      const first = await link(tx, x.id, y.id, linkMeta());
      await link(tx, x.id, z.id, linkMeta({ method: 'probabilistic', confidence: 0.8 }));
      await link(tx, y.id, z.id, linkMeta({ method: 'probabilistic', confidence: 0.8 }));
      return { a: x.id, b: y.id, linkId: first.linkId };
    });
    const result = await t.db.tenant(ws, (tx) => unmergeLink(tx, linkId, { by: userActor }));
    expect(result.members).toHaveLength(1);
    expect(result.negativeGroupId).toBeUndefined();
    expect(await activeNegatives(a, b)).toHaveLength(0);
  });

  it('undoing an already-undone merge writes nothing a second time', async () => {
    const { a, b, linkId } = await mergedPair();
    await t.db.tenant(ws, (tx) => unmergeLink(tx, linkId, { by: userActor }));
    const again = await t.db.tenant(ws, (tx) => unmergeLink(tx, linkId, { by: userActor }));
    expect(again.removed).toBe(false);
    expect(again.negativeGroupId).toBeUndefined();
    expect(await activeNegatives(a, b)).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // Pinned merges
  // -------------------------------------------------------------------------

  it('refuses to undo a pinned merge without the admin capability', async () => {
    const { linkId } = await mergedPair({ pinned: true });
    await expect(
      t.db.tenant(ws, (tx) => unmergeLink(tx, linkId, { by: userActor, reason: 'nope' })),
    ).rejects.toBeInstanceOf(PinnedLinkError);
    // And it is still standing: the refusal is before the write.
    const { links } = await t.db.tenant(ws, (tx) => listLinks(tx));
    expect(links.find((l) => l.linkId === linkId)?.removedAt).toBeUndefined();
  });

  it('refuses to undo a pinned merge with the capability but no reason', async () => {
    const { linkId } = await mergedPair({ pinned: true });
    await expect(
      t.db.tenant(ws, (tx) => unmergeLink(tx, linkId, { by: userActor, allowPinned: true })),
    ).rejects.toBeInstanceOf(PinnedLinkError);
    await expect(
      t.db.tenant(ws, (tx) =>
        unmergeLink(tx, linkId, { by: userActor, allowPinned: true, reason: '   ' }),
      ),
    ).rejects.toBeInstanceOf(PinnedLinkError);
  });

  it('undoes a pinned merge with both, and says so in the audit row', async () => {
    const { linkId } = await mergedPair({ pinned: true });
    const result = await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, linkId, { by: userActor, allowPinned: true, reason: 'the pin was wrong' }),
    );
    expect(result.removed).toBe(true);
    const { links } = await t.db.tenant(ws, (tx) => listLinks(tx, { includeRemoved: true }));
    const row = links.find((l) => l.linkId === linkId);
    expect(row?.reason).toBe('the pin was wrong');
    expect(row?.removedBy).toMatchObject({ type: 'user' });
  });

  it('a split will not sweep away a pinned merge either', async () => {
    const { a, linkId } = await mergedPair({ pinned: true });
    await expect(
      t.db.tenant(ws, (tx) => splitMemberIdentity(tx, a, { by: userActor })),
    ).rejects.toBeInstanceOf(PinnedLinkError);
    const { links } = await t.db.tenant(ws, (tx) => listLinks(tx));
    expect(links.some((l) => l.linkId === linkId)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // The address is the thing that changes
  // -------------------------------------------------------------------------

  it('will not split an account out of a member the caller did not name', async () => {
    const { a } = await mergedPair();
    const other = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      return seedIdentity(tx, connectionId);
    });
    // `POST /v1/members/{other}/split` naming an identity of somebody else.
    await expect(
      t.db.tenant(ws, (tx) =>
        splitMemberIdentity(tx, a, { by: userActor, expectMemberId: other.memberId }),
      ),
    ).rejects.toBeInstanceOf(IdentityNotFoundError);
  });

  it('splits when the member in the path really holds the account', async () => {
    const { a, b } = await mergedPair();
    const memberId = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, a));
      return row?.memberId as string;
    });
    const result = await t.db.tenant(ws, (tx) =>
      splitMemberIdentity(tx, a, { by: userActor, expectMemberId: memberId }),
    );
    expect(result.fromMemberId).toBe(memberId);
    expect(result.linksRemoved).toBe(1);
    // They really are two people now. Which of the two keeps the old member id
    // is the cluster algorithm's business (the higher-activity component claims
    // it); that they are no longer the same member is this call's promise.
    const [ma, mb] = await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ id: schema.identities.id, memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(inArray(schema.identities.id, [a, b]));
      return [rows.find((r) => r.id === a)?.memberId, rows.find((r) => r.id === b)?.memberId];
    });
    expect(ma).not.toBe(mb);
    // Without `never_again` nothing was asserted about the pair.
    expect(result.negativeGroupId).toBeUndefined();
    expect(await activeNegatives(a, b)).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // What a caller's mistake is called
  // -------------------------------------------------------------------------

  it('an id this workspace does not have is NOT_FOUND, never INTERNAL', async () => {
    const nowhere = '00000000-0000-4000-8000-000000000000';
    const link404 = await t.db
      .tenant(ws, (tx) => unmergeLink(tx, nowhere, { by: userActor }))
      .catch((e: unknown) => e);
    expect(link404).toBeInstanceOf(LinkNotFoundError);
    expect(classifyError(link404).code).toBe('NOT_FOUND');

    const identity404 = await t.db
      .tenant(ws, (tx) => splitMemberIdentity(tx, nowhere, { by: userActor }))
      .catch((e: unknown) => e);
    expect(identity404).toBeInstanceOf(IdentityNotFoundError);
    expect(classifyError(identity404).code).toBe('NOT_FOUND');
  });

  it('a `since` that is not a date, and a forged cursor, are USAGE', async () => {
    const bad = await t.db
      .tenant(ws, (tx) => listLinks(tx, { since: 'last tuesday' }))
      .catch((e: unknown) => e);
    expect(classifyError(bad).code).toBe('USAGE');

    const forged = await t.db
      .tenant(ws, (tx) => listLinks(tx, { cursor: 'not-a-cursor' }))
      .catch((e: unknown) => e);
    const classified = classifyError(forged);
    expect(classified.code).toBe('USAGE');
    // And it does not echo the string a stranger sent back at them.
    expect(classified.message).not.toContain('not-a-cursor');
  });
});
