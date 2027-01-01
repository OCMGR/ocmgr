/**
 * A bulk undo, and the undo of the bulk undo.
 *
 * The single-link surface already has its own suite; what is here is only what
 * a *batch* can get wrong, which is a different list:
 *
 * 1. **A batch that cannot be taken back.** The whole reason `group_id` exists.
 *    If undoing the undo does not restore the graph exactly, the big button is
 *    a one-way door with a friendly label.
 * 2. **A count that is not the thing that happens.** The dry run and the real
 *    run go through one filter builder; a test that only checked the real run
 *    would not notice the day they diverge.
 * 3. **A pin overruled in bulk.** A pin is one person's explicit decision, and
 *    the way to lose it is a filter that happens to catch it among four hundred
 *    others.
 * 4. **A filter that reaches into another workspace.** Every read here is under
 *    RLS, so a link id from elsewhere must be invisible rather than forbidden.
 */
import { randomUUID } from 'node:crypto';
import { link, schema } from '@ocmgr/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  AuditGroupNotFoundError,
  bulkUnmerge,
  classifyError,
  countLinks,
  redactMember,
  undoGroup,
} from '../src/index.js';

describe.skipIf(databaseUrl() === null)('bulk unmerge', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });

  /**
   * `pairs` merged accounts on one connection, standing in for a CSV import:
   * one connection's worth of identities, merged by the matcher afterwards.
   */
  async function importOf(
    workspace: string,
    pairs: number,
    overrides: Parameters<typeof linkMeta>[0] = {},
  ) {
    return t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx);
      const made: { a: string; b: string; linkId: string; memberId: string }[] = [];
      for (let i = 0; i < pairs; i += 1) {
        const a = await seedIdentity(tx, connectionId);
        const b = await seedIdentity(tx, connectionId);
        const { linkId } = await link(tx, a.id, b.id, linkMeta(overrides));
        const [row] = await tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, a.id))
          .limit(1);
        made.push({ a: a.id, b: b.id, linkId, memberId: row?.memberId as string });
      }
      return { connectionId, pairs: made };
    });
  }

  it('skips erased links while undoing the rest, with the same dry-run preview', async () => {
    const workspace = await seedWorkspace(t.system);
    const imported = await importOf(workspace, 2);
    const erased = imported.pairs[0];
    if (!erased) throw new Error('missing pair');
    await redactMember(t.db, workspace, { memberId: erased.memberId, reason: 'Erasure request' });
    const options = {
      filter: { connectionId: imported.connectionId },
      by: userActor,
      reason: 'Undo import',
    };
    const dry = await t.db.tenant(workspace, (tx) => bulkUnmerge(tx, { ...options, dryRun: true }));
    expect(dry).toMatchObject({ selected: 2, erased: 1, removed: 0 });
    expect(dry.preview.map((l) => l.linkId)).toEqual([imported.pairs[1]?.linkId]);
    const result = await t.db.tenant(workspace, (tx) => bulkUnmerge(tx, options));
    expect(result).toMatchObject({ selected: 2, erased: 1, removed: 1, separated: 1 });
    expect(result.preview).toEqual(dry.preview);
    expect((await openLinks(workspace, [erased.a, erased.b])).map((l) => l.id)).toEqual([
      erased.linkId,
    ]);
    await t.db.tenant(workspace, (tx) =>
      tx.update(schema.links).set({ pinned: true }).where(eq(schema.links.id, erased.linkId)),
    );
    const pinned = await t.db.tenant(workspace, (tx) =>
      bulkUnmerge(tx, { ...options, dryRun: true }),
    );
    expect(pinned).toMatchObject({ selected: 1, pinned: 1, erased: 0, preview: [] });
    const forced = await t.db.tenant(workspace, (tx) =>
      bulkUnmerge(tx, { ...options, dryRun: true, allowPinned: true }),
    );
    expect(forced).toMatchObject({ selected: 1, pinned: 0, erased: 1, preview: [] });
  });

  const membersOf = (workspace: string, ids: readonly string[]) =>
    t.db.tenant(workspace, (tx) =>
      tx
        .select({ id: schema.identities.id, memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(inArray(schema.identities.id, [...ids])),
    );

  const openLinks = (workspace: string, ids: readonly string[]) =>
    t.db.tenant(workspace, (tx) =>
      tx
        .select({ id: schema.links.id })
        .from(schema.links)
        .where(and(inArray(schema.links.aIdentityId, [...ids]), isNull(schema.links.removedAt))),
    );

  it('undoes a whole import, and the undo of that restores every pre-merge member', async () => {
    const { connectionId, pairs } = await importOf(ws, 4);
    const accounts = pairs.flatMap((p) => [p.a, p.b]);

    const before = await membersOf(ws, accounts);
    expect(new Set(before.map((r) => r.memberId)).size).toBe(4);

    const dry = await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId },
        by: userActor,
        reason: 'that import merged everybody',
        dryRun: true,
      }),
    );
    expect(dry.dryRun).toBe(true);
    expect(dry.selected).toBe(4);
    expect(dry.removed).toBe(0);
    expect(dry.preview).toHaveLength(4);
    expect(dry.groupId).toBeUndefined();
    expect(await t.db.tenant(ws, (tx) => countLinks(tx, { connectionId }))).toBe(4);

    const result = await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId },
        by: userActor,
        reason: 'that import merged everybody',
      }),
    );
    expect(result.selected).toBe(4);
    expect(result.removed).toBe(4);
    expect(result.separated).toBe(4);
    const groupId = result.groupId as string;
    expect(groupId).toBeDefined();

    // Eight people now, and every one of them carries the assertion that stops
    // the next `match --all` putting them straight back.
    const after = await membersOf(ws, accounts);
    expect(new Set(after.map((r) => r.memberId)).size).toBe(8);
    const negatives = await t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.negativeAssertions.id })
        .from(schema.negativeAssertions)
        .where(
          and(
            eq(schema.negativeAssertions.groupId, groupId),
            isNull(schema.negativeAssertions.revokedAt),
          ),
        ),
    );
    expect(negatives).toHaveLength(4);

    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select({ action: schema.auditEvents.action })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.groupId, groupId)),
    );
    expect(rows.filter((r) => r.action === 'link.removed')).toHaveLength(4);

    const undone = await t.db.tenant(ws, (tx) =>
      undoGroup(tx, groupId, { by: userActor, reason: 'wrong call' }),
    );
    const restoredAudit = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.groupId, undone.groupId)),
    );
    expect(
      restoredAudit.filter((r) => ['link.added', 'member.merged'].includes(r.action)),
    ).toHaveLength(8);
    expect(restoredAudit.every((r) => r.reason === 'wrong call')).toBe(true);
    expect(undone.relinked).toBe(4);
    expect(undone.revoked).toBe(4);
    expect(undone.groupId).not.toBe(groupId);
    const restored = await membersOf(ws, accounts);
    expect(new Set(restored.map((r) => r.memberId)).size).toBe(4);
    for (const pair of pairs) {
      const a = restored.find((r) => r.id === pair.a)?.memberId;
      const b = restored.find((r) => r.id === pair.b)?.memberId;
      expect(a).toBe(b);
    }
    expect(await openLinks(ws, accounts)).toHaveLength(4);

    // …and that reversal is itself one named action, so the third click works.
    const again = await t.db.tenant(ws, (tx) =>
      undoGroup(tx, undone.groupId, { by: userActor, reason: 'no, it was right' }),
    );
    expect(again.removed).toBe(4);
    const split = await membersOf(ws, accounts);
    expect(new Set(split.map((r) => r.memberId)).size).toBe(8);
  });

  it('leaves pinned merges alone unless the caller may overrule a person', async () => {
    const { connectionId } = await importOf(ws, 2, { pinned: true });
    const dry = await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId },
        by: userActor,
        reason: 'audit',
        dryRun: true,
      }),
    );
    expect(dry.selected).toBe(2);
    expect(dry.pinned).toBe(2);

    const timid = await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, { filter: { connectionId }, by: userActor, reason: 'audit' }),
    );
    expect(timid.removed).toBe(0);
    expect(timid.pinned).toBe(2);
    expect(await t.db.tenant(ws, (tx) => countLinks(tx, { connectionId }))).toBe(2);

    const force = (dryRun: boolean) =>
      t.db.tenant(ws, (tx) =>
        bulkUnmerge(tx, {
          dryRun,
          filter: { connectionId },
          by: userActor,
          reason: 'the pins were mine and they were wrong',
          allowPinned: true,
        }),
      );
    expect(await force(true)).toMatchObject({ selected: 2, pinned: 0 });
    expect(await force(false)).toMatchObject({ selected: 2, removed: 2, pinned: 0 });
  });

  it('refuses a bulk undo with no reason, as the caller’s USAGE rather than INTERNAL', async () => {
    const { connectionId } = await importOf(ws, 1);
    const refused = await t.db
      .tenant(ws, (tx) =>
        bulkUnmerge(tx, { filter: { connectionId }, by: userActor, reason: '  ' }),
      )
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toMatch(/needs a reason/);
    expect(classifyError(refused).code).toBe('USAGE');
  });

  it('cannot see another workspace’s merges, by filter or by group id', async () => {
    const theirs = await importOf(other, 3);
    const mine = await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId: theirs.connectionId },
        by: userActor,
        reason: 'not mine to undo',
        dryRun: true,
      }),
    );
    expect(mine.selected).toBe(0);

    const theirUndo = await t.db.tenant(other, (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId: theirs.connectionId },
        by: userActor,
        reason: 'ours',
      }),
    );
    await expect(
      t.db.tenant(ws, (tx) => undoGroup(tx, theirUndo.groupId as string, { by: userActor })),
    ).rejects.toThrow(AuditGroupNotFoundError);
  });

  it('skips a pair somebody has since said is not the same person, and restores the rest', async () => {
    const { connectionId, pairs } = await importOf(ws, 3);
    const undo = await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId },
        by: userActor,
        reason: 'undo',
        // So the human decision below is the only assertion in play.
        allowRelink: true,
      }),
    );
    const contested = pairs[0] as (typeof pairs)[number];
    // A person, in the review queue, after the batch: "no, those are two
    // people". That assertion belongs to nobody's group, so the reversal may
    // not revoke it — and the database would refuse the re-merge.
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.negativeAssertions).values({
        aIdentityId: contested.a < contested.b ? contested.a : contested.b,
        bIdentityId: contested.a < contested.b ? contested.b : contested.a,
        authorType: 'user',
        authorId: 'ada@acme.io',
        reason: 'they are two people',
        groupId: randomUUID(),
      }),
    );

    // Contested pairs must be skipped: a trigger refusal would roll back the
    // whole transaction and report INTERNAL on every surface.
    const result = await t.db.tenant(ws, (tx) =>
      undoGroup(tx, undo.groupId as string, { by: userActor }),
    );
    expect(result.relinked).toBe(2);
    expect(result.skipped).toEqual([
      {
        linkId: contested.linkId,
        reason: 'somebody has since said those accounts are not the same person',
      },
    ]);
    const after = await membersOf(
      ws,
      pairs.flatMap((p) => [p.a, p.b]),
    );
    const memberOf = (id: string) => after.find((r) => r.id === id)?.memberId;
    expect(memberOf(contested.a)).not.toBe(memberOf(contested.b));
    for (const pair of pairs.slice(1)) {
      expect(memberOf(pair.a)).toBe(memberOf(pair.b));
    }
  });

  /**
   * Three accounts held in one member by a triangle of links come apart only on
   * the third removal. Asked after each removal, only that last pair looks
   * separated — so two of the three pairs would carry no assertion and the next
   * `match --all` would put them straight back.
   */
  it('asserts the reversal from the end state, so a triangle stays apart', async () => {
    const built = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const a = await seedIdentity(tx, connectionId);
      const b = await seedIdentity(tx, connectionId);
      const c = await seedIdentity(tx, connectionId);
      for (const [x, y] of [
        [a.id, b.id],
        [b.id, c.id],
        [a.id, c.id],
      ] as const) {
        await link(tx, x, y, linkMeta());
      }
      return { connectionId, ids: [a.id, b.id, c.id] as const };
    });

    // One member, three links. Undo the lot, then put it back.
    const undone = await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId: built.connectionId },
        by: userActor,
        reason: 'that import merged everybody',
      }),
    );
    expect(undone.removed).toBe(3);
    const back = await t.db.tenant(ws, (tx) =>
      undoGroup(tx, undone.groupId as string, { by: userActor, reason: 'wrong call' }),
    );
    expect(back.relinked).toBe(3);
    expect(new Set((await membersOf(ws, built.ids)).map((r) => r.memberId)).size).toBe(1);

    // And take the reversal back in turn: all three pairs must be asserted, not
    // just the one whose removal happened to be last.
    const again = await t.db.tenant(ws, (tx) =>
      undoGroup(tx, back.groupId, { by: userActor, reason: 'no, it was right' }),
    );
    expect(again.removed).toBe(3);
    expect(new Set((await membersOf(ws, built.ids)).map((r) => r.memberId)).size).toBe(3);
    const negatives = await t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.negativeAssertions.id })
        .from(schema.negativeAssertions)
        .where(
          and(
            eq(schema.negativeAssertions.groupId, again.groupId),
            isNull(schema.negativeAssertions.revokedAt),
          ),
        ),
    );
    expect(negatives).toHaveLength(3);
  });

  it('previews the merges this run removes, not ones an earlier run took away', async () => {
    const weak = await importOf(ws, 2, { confidence: 0.55 });
    const strong = await t.db.tenant(ws, async (tx) => {
      const made: string[] = [];
      for (let i = 0; i < 2; i += 1) {
        const a = await seedIdentity(tx, weak.connectionId);
        const b = await seedIdentity(tx, weak.connectionId);
        const { linkId } = await link(tx, a.id, b.id, linkMeta({ confidence: 0.95 }));
        made.push(linkId);
      }
      return made;
    });

    // A first pass over the weakest merges only.
    await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId: weak.connectionId, maxConfidence: 0.6 },
        by: userActor,
        reason: 'the weak ones were wrong',
      }),
    );

    // A second, over what is left. The preview is what this run did — the two
    // strong merges — and not the four weakest rows the filter can still see.
    const second = await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId: weak.connectionId },
        by: userActor,
        reason: 'the rest too',
      }),
    );
    expect(second.removed).toBe(2);
    expect(new Set(second.preview.map((l) => l.linkId))).toEqual(new Set(strong));
  });

  it('skips a pair somebody has merged again since', async () => {
    const { connectionId, pairs } = await importOf(ws, 1);
    const pair = pairs[0] as (typeof pairs)[number];
    const undo = await t.db.tenant(ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId },
        by: userActor,
        reason: 'undo',
        // So the pair can be merged again by hand below.
        allowRelink: true,
      }),
    );
    await t.db.tenant(ws, (tx) => link(tx, pair.a, pair.b, linkMeta({ method: 'manual' })));
    const result = await t.db.tenant(ws, (tx) =>
      undoGroup(tx, undo.groupId as string, { by: userActor }),
    );
    expect(result.relinked).toBe(0);
    expect(result.skipped).toEqual([
      { linkId: pair.linkId, reason: 'those accounts are merged again already' },
    ]);
    expect(result.unchanged).toBe(true);
    const retry = await t.db.tenant(ws, (tx) => undoGroup(tx, result.groupId, { by: userActor }));
    expect(retry).toMatchObject({ unchanged: true, removed: 0, relinked: 0, revoked: 0 });
  });
});
