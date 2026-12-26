/**
 * Tags, segments and custom fields (ADR 0023).
 *
 * The claims worth pinning are the ones that decided the storage design, not
 * the CRUD:
 *
 * - a label is **not** an observation, so it writes no blocking key and cannot
 *   pull two accounts together — the one property that made a `custom:<key>`
 *   observation the wrong shape;
 * - a merge **unions** labels onto the survivor, and a split records what the
 *   new member did not inherit, because members are not stable and "nothing
 *   happens" would lose a customer's tags on the first automatic merge;
 * - erasure takes the custom values with the observation values.
 */
import type { ObservationField } from '@ocmgr/core';
import { schema, splitIdentity } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  addToSegment,
  classifyError,
  createSegment,
  createTag,
  deleteTag,
  getMember,
  getSegment,
  getTag,
  ingest,
  listCustomFields,
  listMembers,
  listTags,
  memberLabels,
  rebuildKeys,
  recomputeProfiles,
  SegmentNotFoundError,
  searchMemberIds,
  segmentStatus,
  setCustomField,
  tagMember,
  untagMember,
  updateSegment,
  updateTag,
} from '../src/index.js';
import { listOrganisations, tagOrganisation, tagOrganisations } from '../src/organisations.js';
import { encodeCursor } from '../src/query-helpers.js';
import { redactMember } from '../src/redact.js';

const T0 = '2026-09-01T00:00:00.000Z';

describe.skipIf(databaseUrl() === null)('labels', () => {
  let t: TestDatabase;
  let ws: string;
  let connectionId: string;
  let runId: string;
  /** Two identities on two members, both with the same name and no email. */
  let ada: { identityId: string; memberId: string };
  let grace: { identityId: string; memberId: string };
  /** The member the merge left holding both sets of labels. */
  let survivorId: string;

  it('pages old and new tag types together, including from unfiltered offsets', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      await tx.insert(schema.tags).values([
        { name: 'A', entityTypes: ['member'] },
        { name: 'B', entityTypes: ['company'] },
        { name: 'C', entityTypes: ['activity'] },
        { name: 'D', entityTypes: ['contact'] },
        { name: 'E', entityTypes: ['organisation'] },
        { name: 'F', entityTypes: ['organization'] },
      ]);
      for (const entityType of ['member', 'contact', 'company', 'organisation', 'organization']) {
        const names = ['member', 'contact'].includes(entityType) ? ['A', 'D'] : ['B', 'E', 'F'];
        const options = { entityType, limit: 1 };
        let cursor: string | undefined;
        for (const name of names) {
          const page = await listTags(tx, { ...options, ...(cursor ? { cursor } : {}) });
          expect(page.total).toBe(names.length);
          expect(page.tags.map((tag) => tag.name)).toEqual([name]);
          cursor = page.nextCursor;
        }
        expect(cursor).toBeUndefined();
        const resumed = await listTags(tx, {
          ...options,
          legacyUnfilteredCursor: true,
          cursor: encodeCursor(3),
        });
        expect(resumed.tags.map((tag) => tag.name)).toEqual([names[1]]);
        expect(resumed.total).toBe(names.length);
      }
    });
  });

  it('finds staff, classified bots and staff-only companies from their tag assignment counts', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'slack');
      const [staff, bot] = await tx.insert(schema.members).values([{}, {}]).returning();
      if (!staff || !bot) throw new Error('Missing members');
      await tx.insert(schema.identities).values(
        [staff, bot].map((member) => ({
          connectionId,
          sourceKind: 'slack' as const,
          memberId: member.id,
          externalId: member.id,
        })),
      );
      await tx.insert(schema.nonPersonAccounts).values({
        connectionId,
        externalId: bot.id,
        evidence: 'bot',
        evidenceAt: new Date(),
        classifiedAt: new Date(),
      });
      await tagMember(tx, { memberId: staff.id, tag: 'team' });
      const label = 'speaker';
      for (const member of [staff, bot]) await tagMember(tx, { memberId: member.id, tag: label });
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:staff.test',
          kind: 'email_domain',
          domain: 'staff.test',
          name: 'Staff',
          memberCount: 1,
        })
        .returning();
      if (!org) throw new Error('Missing company');
      await tx
        .insert(schema.organisationMembers)
        .values({ memberId: staff.id, organisationId: org.id });
      await tagOrganisation(tx, { organisation: org.id, tag: label });
      const tags = (await listTags(tx)).tags;
      expect(tags.find((t) => t.name === 'team')?.memberCount).toBe(1);
      expect(tags.find((t) => t.name === label)).toMatchObject({
        memberCount: 2,
        organisationCount: 1,
      });
      expect((await listMembers(tx, { tags: ['team'] })).members.map((m) => m.memberId)).toEqual([
        staff.id,
      ]);
      expect(
        (await listMembers(tx, { tags: [label] })).members.map((m) => m.memberId).sort(),
      ).toEqual([staff.id, bot.id].sort());
      expect((await listMembers(tx, { tags: [label], team: false })).members).toHaveLength(0);
      expect(
        (
          await listOrganisations(tx, {
            tags: [label],
            team: true,
            minMembers: 0,
            corporateOnly: false,
          })
        ).organisations.map((o) => o.id),
      ).toEqual([org.id]);
      expect(
        (await listOrganisations(tx, { tags: [label], team: false, minMembers: 0 })).total,
      ).toBe(0);
    });
  });

  it('counts organisation assignments independently and lists archived tags only on request', async () => {
    await t.db.tenant(ws, async (tx) => {
      const tag = await createTag(tx, { name: 'organisation-count-check' });
      const [org] = await tx
        .insert(schema.organisations)
        .values({ workspaceId: ws, key: 'domain:count.test', kind: 'email_domain', name: 'Count' })
        .returning();
      if (!org) throw new Error('Missing organisation');
      await tx
        .insert(schema.organisationTags)
        .values({ workspaceId: ws, organisationId: org.id, tagId: tag.id });
      const before = await listTags(tx, { query: tag.name });
      expect(before.tags[0]).toMatchObject({ memberCount: 0, organisationCount: 1 });
      await deleteTag(tx, { tag: tag.id });
      expect((await listTags(tx, { query: tag.name })).tags).toEqual([]);
      expect((await listTags(tx, { query: tag.name, includeDeleted: true })).tags[0]).toMatchObject(
        { id: tag.id, organisationCount: 0, deletedAt: expect.any(String) },
      );
    });
  });
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      connectionId = await seedConnection(tx, 'github');
      runId = await seedIngestRun(tx, connectionId);
      const fragment = (externalId: string, field: ObservationField, value: string) => ({
        source: 'github' as const,
        connectionId,
        externalId,
        field,
        value,
        verified: false,
        observedAt: T0,
        ingestRunId: runId,
      });
      const result = await ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: [
          fragment('ada', 'name', 'Ada Lovelace'),
          fragment('ada', 'handle', 'ada'),
          fragment('grace', 'name', 'Grace Hopper'),
          fragment('grace', 'handle', 'grace'),
        ],
        activities: [],
      });
      await rebuildKeys(tx, result.touchedIdentityIds);
      const byExternal = await tx
        .select({
          id: schema.identities.id,
          memberId: schema.identities.memberId,
          externalId: schema.identities.externalId,
        })
        .from(schema.identities);
      const pick = (externalId: string) => {
        const row = byExternal.find((r) => r.externalId === externalId);
        if (row === undefined) throw new Error(`no identity ${externalId}`);
        return { identityId: row.id, memberId: row.memberId };
      };
      ada = pick('ada');
      grace = pick('grace');
      await recomputeProfiles(tx, [ada.memberId, grace.memberId]);
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  it('distinguishes new, reused and archived tag definitions', async () => {
    await t.db.tenant(ws, async (tx) => {
      const first = await createTag(tx, { name: 'Definition lifecycle' });
      expect(first.created).toBe(true);
      expect((await createTag(tx, { name: first.name })).created).toBe(false);
      await deleteTag(tx, { tag: first.id });
      const archived = await getTag(tx, first.id);
      expect(archived.archivedAt).toBe(archived.deletedAt);
      expect(archived.archivedAt).toEqual(expect.any(String));
    });
  });

  it('a tag is created by name, idempotently, and lands on the member', async () => {
    const [first, second] = await t.db.tenant(ws, async (tx) => [
      await tagMember(tx, { memberId: ada.memberId, tag: 'Champion', actor: userActor }),
      // Same tag, different case, and the member already has it: one tag, one
      // assignment, and `created: false` so a caller can tell.
      await tagMember(tx, { memberId: ada.memberId, tag: 'champion', actor: userActor }),
    ]);
    expect(first?.created).toBe(true);
    expect(second?.created).toBe(false);
    expect(second?.tagId).toBe(first?.tagId);
    expect(first?.name).toBe('Champion');

    const listed = await t.db.tenant(ws, (tx) => listTags(tx));
    expect(listed.tags.map((x) => `${x.name}:${x.memberCount}`)).toEqual(['Champion:1']);
  });

  it('refuses a blank tag name or field key as USAGE, and stores no empty name', async () => {
    const refusal = (run: Parameters<typeof t.db.tenant>[1]) =>
      t.db.tenant(ws, run).then(
        () => undefined,
        (err: unknown) => err,
      );
    const created = await refusal((tx) => createTag(tx, { name: '   ' }));
    expect(classifyError(created).code).toBe('USAGE');
    const field = await refusal((tx) =>
      setCustomField(tx, { memberId: ada.memberId, field: ' ', value: 'x' }),
    );
    expect(classifyError(field).code).toBe('USAGE');
    // Tagging an organisation creates a tag whose name is new, so it owes the
    // same refusal, single and bulk.
    const onOrganisation = await refusal((tx) =>
      tagOrganisation(tx, { organisation: 'domain:nobody.example', tag: '  ' }),
    );
    expect(classifyError(onOrganisation).code).toBe('USAGE');
    const onOrganisations = await refusal((tx) =>
      tagOrganisations(tx, { organisations: ['domain:nobody.example'], tag: ' ' }),
    );
    expect(classifyError(onOrganisations).code).toBe('USAGE');
    await t.db.tenant(ws, (tx) => createTag(tx, { name: 'rename-blank-check' }));
    const renamed = await refusal((tx) => updateTag(tx, { tag: 'rename-blank-check', name: '  ' }));
    expect(classifyError(renamed).code).toBe('USAGE');
    await t.db.tenant(ws, async (tx) => {
      expect((await getTag(tx, 'rename-blank-check')).name).toBe('rename-blank-check');
      await deleteTag(tx, { tag: 'rename-blank-check' });
    });
    // Segments must also reject blank names on both creation and rename.
    const segment = await refusal((tx) => createSegment(tx, { name: '  ' }));
    expect(classifyError(segment).code).toBe('USAGE');
    await t.db.tenant(ws, (tx) => createSegment(tx, { name: 'rename-blank-segment' }));
    const renamedSegment = await refusal((tx) =>
      updateSegment(tx, { segment: 'rename-blank-segment', name: ' ' }),
    );
    expect(classifyError(renamedSegment).code).toBe('USAGE');
    await t.db.tenant(ws, async (tx) => {
      expect((await getSegment(tx, 'rename-blank-segment')).name).toBe('rename-blank-segment');
    });
  });

  /**
   * The property the whole storage decision rests on. A tag is the community's
   * opinion; if it produced a blocking key or an observation it would be
   * evidence, and two people tagged "champion" would start proposing themselves
   * to each other in the review queue.
   */
  it('writes no observation and no blocking key, so tags can never match people', async () => {
    const before = await t.db.tenant(ws, async (tx) => ({
      observations: (await tx.select().from(schema.observations)).length,
      keys: (await tx.select().from(schema.identityKeys)).length,
    }));
    await t.db.tenant(ws, async (tx) => {
      await tagMember(tx, { memberId: grace.memberId, tag: 'champion', actor: userActor });
      await setCustomField(tx, { memberId: grace.memberId, field: 'language', value: 'COBOL' });
    });
    const after = await t.db.tenant(ws, async (tx) => ({
      observations: (await tx.select().from(schema.observations)).length,
      keys: (await tx.select().from(schema.identityKeys)).length,
    }));
    expect(after).toEqual(before);
  });

  it('attributes a tag rename to the person who made it, not the system', async () => {
    await t.db.tenant(ws, async (tx) => {
      const tag = await createTag(tx, { name: 'rename-actor-check', actor: userActor });
      await updateTag(tx, { tag: tag.id, name: 'renamed-actor-check', actor: userActor });
      const rows = await tx
        .select({ actorType: schema.auditEvents.actorType, actorId: schema.auditEvents.actorId })
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'tag.updated'),
            sql`${schema.auditEvents.subjects}->>'tagId' = ${tag.id}`,
          ),
        );
      expect(rows).toEqual([{ actorType: 'user', actorId: 'u1' }]);
      // Later tests list every live tag; leave none of this one's behind.
      await deleteTag(tx, { tag: tag.id });
    });
  });

  it('untagging removes the assignment and leaves the tag defined', async () => {
    const removed = await t.db.tenant(ws, (tx) =>
      untagMember(tx, { memberId: grace.memberId, tag: 'champion' }),
    );
    expect(removed.removed).toBe(true);
    const again = await t.db.tenant(ws, (tx) =>
      untagMember(tx, { memberId: grace.memberId, tag: 'champion' }),
    );
    expect(again.removed).toBe(false);
    const listed = await t.db.tenant(ws, (tx) => listTags(tx));
    expect(listed.tags.map((x) => x.name)).toEqual(['Champion']);
  });

  it('a custom field is defined on first use and replaced on the next write', async () => {
    const first = await t.db.tenant(ws, (tx) =>
      setCustomField(tx, {
        memberId: ada.memberId,
        field: '12345',
        value: 'Ada',
        name: 'Preferred name',
      }),
    );
    expect(first.replaced).toBe(false);
    const second = await t.db.tenant(ws, (tx) =>
      setCustomField(tx, { memberId: ada.memberId, field: '12345', value: 'Ada L' }),
    );
    expect(second.replaced).toBe(true);
    expect(second.previousValue).toBe('Ada');
    // The definition is not re-created and keeps the name it was given.
    const { fields } = await t.db.tenant(ws, (tx) => listCustomFields(tx));
    expect(fields.filter((f) => f.key === '12345').map((f) => f.name)).toEqual(['Preferred name']);

    const cleared = await t.db.tenant(ws, (tx) =>
      setCustomField(tx, { memberId: ada.memberId, field: '12345', value: null }),
    );
    expect(cleared.value).toBeNull();
    const labels = await t.db.tenant(ws, (tx) => memberLabels(tx, [ada.memberId]));
    expect(labels.get(ada.memberId)?.customFields.map((f) => f.key)).not.toContain('12345');
  });

  it('a segment is a saved filter unioned with an explicit list', async () => {
    await t.db.tenant(ws, async (tx) => {
      await createSegment(tx, {
        name: 'Advocates',
        definition: { tags: ['champion'] },
        actor: userActor,
      });
      await addToSegment(tx, {
        segment: 'Advocates',
        memberIds: [grace.memberId],
        actor: userActor,
      });
    });
    const status = await t.db.tenant(ws, (tx) => segmentStatus(tx, 'Advocates'));
    // Ada from the filter (she is tagged), Grace from the explicit add.
    expect(status.memberCount).toBe(2);
    expect(status.explicitCount).toBe(1);
    expect(status.filterCount).toBe(1);
    await expect(t.db.tenant(ws, (tx) => segmentStatus(tx, 'Nobody'))).rejects.toBeInstanceOf(
      SegmentNotFoundError,
    );
  });

  it('the tag filter is a filter and nothing more: it reaches search, not scoring', async () => {
    const ids = await t.db.tenant(ws, (tx) => searchMemberIds(tx, { tags: ['champion'] }));
    expect(ids).toEqual([ada.memberId]);
    const none = await t.db.tenant(ws, (tx) => searchMemberIds(tx, { tags: ['no-such-tag'] }));
    expect(none).toEqual([]);
  });

  it('get_member carries tags always and custom values only when asked', async () => {
    const compact = await t.db.tenant(ws, (tx) => getMember(tx, ada.memberId));
    expect(compact.tags).toEqual(['Champion']);
    expect(compact.tagAssignments).toEqual([
      { name: 'Champion', addedAt: expect.any(String), addedBy: { type: 'user' } },
    ]);
    expect(compact.tagAssignments.map((a) => a.name)).toEqual(compact.tags);
    expect(compact.customFields).toBeUndefined();
    await t.db.tenant(ws, (tx) =>
      setCustomField(tx, { memberId: ada.memberId, field: 'language', value: 'Analytical' }),
    );
    const full = await t.db.tenant(ws, (tx) => getMember(tx, ada.memberId, { fields: ['custom'] }));
    expect(full.customFields?.map((f) => `${f.key}=${f.value ?? ''}`)).toContain(
      'language=Analytical',
    );
  });

  it('tag assignments retain timestamps, map actor types and never expose actor ids', async () => {
    await t.db.tenant(ws, async (tx) => {
      const [m] = await tx.insert(schema.members).values({}).returning();
      if (!m) throw new Error('missing member');
      expect((await getMember(tx, m.id)).tagAssignments).toEqual([]);
      for (const type of ['api', 'import', 'system', 'user'] as const) {
        await tagMember(tx, {
          memberId: m.id,
          tag: `assignment-${type}`,
          actor: { type, id: 'private@example.com' },
        });
      }
      const first = await getMember(tx, m.id);
      expect(first.tagAssignments.map((a) => a.name)).toEqual(first.tags);
      expect(first.tagAssignments.map((a) => a.addedBy?.type)).toEqual([
        'api_key',
        'system',
        'system',
        'user',
      ]);
      expect(JSON.stringify(first.tagAssignments)).not.toContain('private');
      await tagMember(tx, { memberId: m.id, tag: 'assignment-user', actor: { type: 'system' } });
      expect((await getMember(tx, m.id)).tagAssignments).toEqual(first.tagAssignments);
      await untagMember(tx, { memberId: m.id, tag: 'assignment-api' });
      expect((await getMember(tx, m.id)).tagAssignments.map((a) => a.name)).not.toContain(
        'assignment-api',
      );
      const otherWorkspace = await seedWorkspace(t.system);
      expect(
        await t.db
          .tenant(otherWorkspace, (otherTx) => getMember(otherTx, m.id))
          .catch((e: unknown) => classifyError(e).code),
      ).toBe('NOT_FOUND');
    });
  });

  it('a merge unions the two members’ labels onto the survivor', async () => {
    await t.db.tenant(ws, async (tx) => {
      await tagMember(tx, { memberId: grace.memberId, tag: 'speaker', actor: userActor });
      await setCustomField(tx, { memberId: grace.memberId, field: 'language', value: 'COBOL' });
      await linkPair(tx, ada.identityId, grace.identityId);
    });
    survivorId = await t.db.tenant(ws, (tx) => memberOf(tx, ada.identityId));
    // Which of the two survives is the matcher's call (activity, then age), so
    // the assertion is about the union, not about who won.
    const survivorHeld = survivorId === ada.memberId ? 'Analytical' : 'COBOL';
    const labels = await t.db.tenant(ws, (tx) => memberLabels(tx, [survivorId]));
    expect(
      labels
        .get(survivorId)
        ?.tags.map((x) => x.name)
        .sort(),
    ).toEqual(['Champion', 'speaker']);
    // Both members held `language`; the survivor's value stands and the loser's
    // goes on the audit row rather than over the top of it.
    expect(labels.get(survivorId)?.customFields.find((f) => f.key === 'language')?.value).toBe(
      survivorHeld,
    );
    const audit = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.labels_adopted')),
    );
    expect(audit).toHaveLength(1);
    const kept = (audit[0]?.after as { kept?: { from: string; to: string }[] } | undefined)?.kept;
    expect(kept).toHaveLength(1);
    // Each entry names its move, so erasing one member of a batch removes only
    // its own entries.
    expect(kept?.[0]?.to).toBe(survivorId);
    expect([ada.memberId, grace.memberId]).toContain(kept?.[0]?.from);
    expect(labels.get(survivorId)?.segments.map((s) => s.name)).toEqual(['Advocates']);
  });

  it('a split leaves the labels where they were and says so in the audit trail', async () => {
    await t.db.tenant(ws, (tx) =>
      splitIdentity(tx, grace.identityId, { by: userActor, reason: 'not the same person' }),
    );
    const { held, empty } = await t.db.tenant(ws, async (tx) => {
      const a = await memberOf(tx, ada.identityId);
      const b = await memberOf(tx, grace.identityId);
      expect(a).not.toBe(b);
      const labels = await memberLabels(tx, [a, b]);
      // One of the two is the member that kept its id and its labels; the other
      // is the one this split created.
      return a === survivorId
        ? { held: labels.get(a), empty: labels.get(b) }
        : { held: labels.get(b), empty: labels.get(a) };
    });
    expect(held?.tags.map((x) => x.name).sort()).toEqual(['Champion', 'speaker']);
    expect(empty?.tags).toEqual([]);
    expect(empty?.customFields).toEqual([]);
    const audit = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.labels_not_carried')),
    );
    expect(audit).toHaveLength(1);
    expect((audit[0]?.after as { tags: string[] } | undefined)?.tags.sort()).toEqual([
      'Champion',
      'speaker',
    ]);
  });

  it('deleting a tag drops every assignment and keeps the record that it existed', async () => {
    const result = await t.db.tenant(ws, (tx) =>
      deleteTag(tx, { tag: 'speaker', actor: userActor }),
    );
    expect(result.members).toBe(1);
    await expect(t.db.tenant(ws, (tx) => deleteTag(tx, { tag: result.id }))).rejects.toThrow(
      /no tag/i,
    );
    const visible = await t.db.tenant(ws, (tx) => listTags(tx));
    expect(visible.tags.map((x) => x.name)).not.toContain('speaker');
    const all = await t.db.tenant(ws, (tx) => listTags(tx, { includeDeleted: true }));
    expect(all.tags.map((x) => x.name)).toContain('speaker');
    // Re-creating the name revives the same row, so audit rows naming it resolve.
    const revived = await t.db.tenant(ws, (tx) => createTag(tx, { name: 'speaker' }));
    expect(revived.deletedAt).toBeUndefined();
  });

  it('erasure takes the labels with the values', async () => {
    const memberId = survivorId;
    const before = (await t.db.tenant(ws, (tx) => memberLabels(tx, [memberId]))).get(memberId);
    expect((before?.tags.length ?? 0) + (before?.customFields.length ?? 0)).toBeGreaterThan(0);
    const result = await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
    const labels = await t.db.tenant(ws, (tx) => memberLabels(tx, [memberId]));
    expect(labels.get(memberId)).toEqual({ tags: [], segments: [], customFields: [] });
    // Every label must leave the erased member: erase their own labels and
    // restore those belonging to the other person before the split. The
    // matcher decides which side keeps the id.
    const [restored] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ after: schema.auditEvents.after })
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'member.labels_adopted'),
            // Dated under the erasure's second transaction's lock.
            sql`${schema.auditEvents.createdAt} >= ${result.redactedAt}::timestamptz`,
            sql`${schema.auditEvents.subjects} @> ${JSON.stringify({ moves: [{ from: memberId }] })}::jsonb`,
          ),
        ),
    );
    const given = (restored?.after ?? {}) as { tags?: number; customValues?: number };
    expect(result.tags + (given.tags ?? 0)).toBe(before?.tags.length);
    expect(result.customValues + (given.customValues ?? 0)).toBe(before?.customFields.length);
    // The definitions belong to the workspace, not to the erased person.
    const { fields } = await t.db.tenant(ws, (tx) => listCustomFields(tx));
    expect(fields.map((f) => f.key)).toContain('language');
  });
});
