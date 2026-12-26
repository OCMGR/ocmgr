/**
 * The organisation life cycle, as events.
 *
 * Organisation sinks keep records in somebody's CRM, so changes must reach
 * them to keep those records accurate. A rebuild that changes something says
 * which fields changed, a rebuild that changes nothing says nothing at all,
 * and an organisation nobody is left in is announced as dissolved.
 *
 * Dissolution happens when members leave, the last corporate address gives
 * way to a freemail one, or erasure removes a member through the incremental
 * path. A tagged organisation is kept and published at zero instead.
 *
 * Nothing here deletes from `outbound_events` — no tenant transaction can, and
 * that is the point of the table — so each rebuild is read as the *new* rows
 * since the last look.
 */
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  type SeededIdentity,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createTag, deleteTag, tagMember, updateTag } from '../src/labels.js';
import {
  rebuildOrganisations,
  recordOrganisationEnrichment,
  refreshOrganisationsFor,
  tagOrganisation,
  untagOrganisation,
} from '../src/organisations.js';
import { refreshDerivedProfiles } from '../src/profile-derived.js';
import { markDerivedDirty } from '../src/profile-dirty.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { refreshSegment } from '../src/segment-membership.js';
import { createSegment, segmentStatus } from '../src/segments.js';
import { observeGithubMembership } from './github-membership-fixture.js';

interface Recorded {
  topic: string;
  payload: Record<string, unknown>;
}

/**
 * Everything `organisation.*` recorded since the last call.
 *
 * By id rather than by count: every row a rebuild writes shares one
 * `created_at` (it is the transaction's clock) and `id` is a v4 uuid, so there
 * is no column these rows sort by that says which arrived first.
 */
async function organisationEvents(tx: TenantTx, seen: Set<string>): Promise<Recorded[]> {
  const rows = await tx.execute<{ id: string; topic: string; payload: Record<string, unknown> }>(
    sql`select id, topic, payload from outbound_events where topic like 'organisation.%'`,
  );
  const fresh: Recorded[] = [];
  for (const row of rows.rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    fresh.push({ topic: row.topic, payload: row.payload });
  }
  return fresh;
}

function watcher(tx: TenantTx) {
  const seen = new Set<string>();
  return (): Promise<Recorded[]> => organisationEvents(tx, seen);
}

/**
 * The same, for a test whose writes have to be *committed* between looks.
 *
 * Two of the dissolutions below cannot happen inside one open transaction: a
 * redaction runs as another role, and the rows it edits are rows this
 * transaction would still be holding.
 */
function committedWatcher(db: TenantDb, ws: string) {
  const seen = new Set<string>();
  return (): Promise<Recorded[]> => db.tenant(ws, (tx) => organisationEvents(tx, seen));
}

const of = (rows: readonly Recorded[], topic: string): Recorded[] =>
  rows.filter((r) => r.topic === topic);

/** One member with a corporate address, so the domain derivation finds them. */
async function seedAt(
  tx: TenantTx,
  connectionId: string,
  runId: string,
  address: string,
): Promise<SeededIdentity> {
  const identity = await seedIdentity(tx, connectionId);
  await observe(tx, identity.id, runId, address);
  return identity;
}

/** One more address on an identity that already exists. */
async function observe(
  tx: TenantTx,
  identityId: string,
  runId: string,
  address: string,
): Promise<void> {
  await tx.insert(schema.observations).values({
    identityId,
    ingestRunId: runId,
    field: 'email',
    value: address,
    valueNorm: address.toLowerCase(),
    verified: true,
    observedAt: new Date(),
  });
}

describe.skipIf(databaseUrl() === null)('organisation life-cycle events', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('aggregates a shared organisation once across full profile batches', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ config: { org: 'batch-org' } })
        .where(eq(schema.connections.id, connection));
      await seedIdentity(tx, connection);
      await observeGithubMembership(tx, connection);
      await rebuildOrganisations(tx);
      const since = watcher(tx);
      await since();
      for (let i = 0; i < 101; i++) await seedIdentity(tx, connection);
      await observeGithubMembership(tx, connection);
      await recomputeProfiles(tx, 'all');
      const updates = of(await since(), 'organisation.updated');
      expect(updates).toHaveLength(1);
      expect(updates[0]?.payload.members).toBe(102);
    });
  });

  it('announces a creation once, and says nothing when a rebuild changes nothing', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const since = watcher(tx);
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      await seedAt(tx, connection, runId, 'ada@acme.io');
      await rebuildOrganisations(tx);
      const first = await since();
      expect(of(first, 'organisation.created').length).toBe(1);
      expect(of(first, 'organisation.updated')).toEqual([]);

      await rebuildOrganisations(tx);
      // The whole point of the diff: `refreshOrganisationsFor` runs on every
      // profile recompute, and an event per organisation per recompute would be
      // a CRM upsert per organisation per recompute.
      expect(await since()).toEqual([]);
    });
  });

  it('names the fields that changed when the headcount or the name moves', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const since = watcher(tx);
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      await seedAt(tx, connection, runId, 'ada@acme.io');
      await rebuildOrganisations(tx);
      await since();

      await seedAt(tx, connection, runId, 'grace@acme.io');
      await rebuildOrganisations(tx);
      const second = await since();
      const [updated] = of(second, 'organisation.updated');
      expect(updated, 'a second person at Acme changed the community headcount').toBeDefined();
      expect(updated?.payload.changed).toContain('members');
      expect(updated?.payload.members).toBe(2);
      // `employees` is a headcount and comes from a BYO enrichment provider or
      // from nowhere; null is "nobody has told us", never zero.
      expect(updated?.payload.employees).toBeNull();
      expect(of(second, 'organisation.created')).toEqual([]);

      await tx
        .update(schema.organisations)
        .set({ name: 'Acme Corporation' })
        .where(eq(schema.organisations.key, 'domain:acme.io'));
      await rebuildOrganisations(tx);
      const [renamed] = of(await since(), 'organisation.updated');
      // The rebuild recomputes the name from the domain, so a hand edit is
      // reverted — and the revert is itself a change a mapping would send.
      expect(renamed?.payload.changed).toContain('name');
    });
  });

  it.each(['scoped rebuild', 'profile recompute', 'deferred refresh'])(
    'updates a coworker’s search segment and its referrer after a name correction (%s)',
    async (path) => {
      const ws = await seedWorkspaceWithPersonalData(t.system);
      const { ada, grace, segments } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const run = await seedIngestRun(tx, connection);
        const ada = await seedAt(tx, connection, run, 'ada@acme.io');
        const grace = await seedAt(tx, connection, run, 'grace@acme.io');
        await rebuildOrganisations(tx);
        await tx.execute(
          sql`update organisations set name = 'Old name' where key = 'domain:acme.io'`,
        );
        const search = await createSegment(tx, {
          name: 'Acme people',
          definition: { filter: { field: 'contact.search', op: 'contains', value: 'acme' } },
        });
        const outer = await createSegment(tx, {
          name: 'Referrer',
          definition: { filter: { field: 'contact.segments', op: 'any_of', value: [search.id] } },
        });
        if (path === 'deferred refresh') await markDerivedDirty(tx, [grace.memberId]);
        return { ada, grace, segments: [search.id, outer.id].sort() };
      });
      const memberships = () =>
        t.db.tenant(ws, async (tx) =>
          (
            await tx.execute<{ segment_id: string }>(sql`
            select segment_id from segment_memberships
            where member_id = ${ada.memberId}::uuid and left_at is null order by segment_id
          `)
          ).rows.map((row) => row.segment_id),
        );
      expect(await memberships()).toEqual([]);
      if (path === 'deferred refresh') {
        await t.db.tenant(ws, refreshDerivedProfiles);
        const queued = await t.db.tenant(ws, (tx) =>
          tx.execute<{ id: string }>(sql`
            select id from segments where evaluated_at is null and refresh_queued_at is not null order by id
          `),
        );
        expect(queued.rows.map((row) => row.id)).toEqual(segments);
        for (const id of segments) await t.db.tenant(ws, (tx) => refreshSegment(tx, id));
      } else if (path === 'profile recompute') {
        await t.db.tenant(ws, (tx) => recomputeProfiles(tx, [grace.memberId]));
      } else {
        await t.db.tenant(ws, (tx) => refreshOrganisationsFor(tx, [grace.memberId]));
      }
      expect(await memberships()).toEqual(segments);
    },
  );

  it('keeps search segments current when only the coworker count changes', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      await seedAt(tx, connection, run, 'ada@acme.io');
      await rebuildOrganisations(tx);
      await createSegment(tx, { name: 'Acme people', definition: { query: 'acme' } });
      const grace = await seedAt(tx, connection, run, 'grace@acme.io');
      await markDerivedDirty(tx, [grace.memberId]);
    });
    await t.db.tenant(ws, refreshDerivedProfiles);
    await t.db.tenant(ws, async (tx) => {
      const [org] = await tx.select().from(schema.organisations);
      expect(org?.memberCount).toBe(2);
      const [search] = await tx.select().from(schema.segments);
      expect(search?.evaluatedAt).toBeInstanceOf(Date);
      expect(search?.refreshQueuedAt).toBeNull();
    });
  });

  it('announces a dissolution when the last member leaves', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const since = watcher(tx);
      // The GitHub derivation, because it is the one a test can take away:
      // observations are append-only, so an address cannot be un-said here.
      const connection = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ config: { org: 'acme-labs' } })
        .where(eq(schema.connections.id, connection));
      await seedIdentity(tx, connection);
      await observeGithubMembership(tx, connection);
      await rebuildOrganisations(tx);
      await since();

      await tx
        .update(schema.connections)
        .set({ config: {} })
        .where(eq(schema.connections.id, connection));
      await rebuildOrganisations(tx);

      const fresh = await since();
      const [dissolved] = of(fresh, 'organisation.dissolved');
      expect(dissolved, 'nothing derives acme-labs any more').toBeDefined();
      expect(dissolved?.payload.key).toBe('github:acme-labs');
      expect(dissolved?.payload.reason).toBe('no_members');
      // No `organisation.redacted` and no `organisation.merged`: an
      // organisation is derived from its people, so it ends when they are gone.
      expect(of(fresh, 'organisation.updated')).toEqual([]);
    });
  });

  it('announces a dissolution when the last corporate address gives way to freemail', async () => {
    /*
     * `isFreemailDomain` is what makes an employer an employer — gmail.com is
     * not one — so a member whose work address stops counting and whose
     * personal one does not works for nobody, and Acme stops being derived.
     *
     * Observations are append-only, so the way an address stops counting is a
     * redaction — and only `ocmgr_redactor` may write one, which is the handle
     * used here. Erasing *one* of a member's addresses is not something a
     * product path does; erasing all of them is the test below. So the one
     * address is redacted by hand, and the hand is checked against
     * `redactMember`: it changes the same columns on this row as the product's
     * erasure changes on an observation of its own. A
     * redaction that grew a column the derivation reads would otherwise leave
     * this test passing against a shape the product no longer writes.
     */
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const since = committedWatcher(t.db, ws);
    const observation = (id: string) =>
      t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .select()
          .from(schema.observations)
          .where(eq(schema.observations.id, id));
        return row as Record<string, unknown>;
      });
    const changed = (before: Record<string, unknown>, after: Record<string, unknown>) =>
      Object.keys(before)
        .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
        .sort();
    const { work, control, bob } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      const ada = await seedAt(tx, connection, runId, 'ada@acme.io');
      await observe(tx, ada.id, runId, 'ada@gmail.com');
      // Somebody else, on freemail only, for `redactMember` to erase.
      const other = await seedAt(tx, connection, runId, 'bob@gmail.com');
      await rebuildOrganisations(tx);
      const address = async (value: string) => {
        const [row] = await tx
          .select({ id: schema.observations.id })
          .from(schema.observations)
          .where(eq(schema.observations.valueNorm, value));
        return row?.id as string;
      };
      return {
        work: await address('ada@acme.io'),
        control: await address('bob@gmail.com'),
        bob: other.memberId,
      };
    });
    expect(
      of(await since(), 'organisation.created').map((e) => e.payload.key),
      'one employer, and it is not Gmail',
    ).toEqual(['domain:acme.io']);

    const controlBefore = await observation(control);
    await redactMember(t.db, ws, { memberId: bob, reason: 'erasure' });
    const erased = changed(controlBefore, await observation(control));

    const workBefore = await observation(work);
    await t.db.redactor(ws, (tx) =>
      tx.execute(
        sql`update observations set value = null, value_norm = null, redacted_at = now()
            where id = ${work}::uuid`,
      ),
    );
    expect(erased, 'what the product’s erasure changes on an observation').toEqual([
      'redactedAt',
      'value',
      'valueNorm',
    ]);
    expect(
      changed(workBefore, await observation(work)),
      'the hand-written redaction is the product’s, column for column',
    ).toEqual(erased);
    await t.db.tenant(ws, (tx) => rebuildOrganisations(tx));

    const fresh = await since();
    const [dissolved] = of(fresh, 'organisation.dissolved');
    expect(dissolved, 'the only address left is freemail').toBeDefined();
    expect(dissolved?.payload.key).toBe('domain:acme.io');
    expect(dissolved?.payload.reason).toBe('no_members');
    expect(of(fresh, 'organisation.created'), 'and no organisation called Gmail').toEqual([]);
  });

  it('announces a dissolution when the incremental rebuild stops producing it', async () => {
    /*
     * Erasure, which is the product path that takes an address away, and the
     * *incremental* rebuild rather than the whole-workspace one:
     * `redactMember` calls `refreshOrganisationsFor` for the person it erased,
     * because an `organisation_members` row that outlives the address it was
     * derived from is the aggregate still saying what the graph no longer does.
     * One member's worth of scope, and the dissolution still has to be announced
     * — the Company record over there is the reason.
     */
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const since = committedWatcher(t.db, ws);
    const member = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      const ada = await seedAt(tx, connection, runId, 'ada@acme.io');
      await rebuildOrganisations(tx);
      return ada.memberId;
    });
    const [created] = of(await since(), 'organisation.created');
    expect(created?.payload.key).toBe('domain:acme.io');
    await redactMember(t.db, ws, { memberId: member, reason: 'erasure' });

    const [dissolved] = of(await since(), 'organisation.dissolved');
    expect(dissolved, 'nothing derives acme.io any more').toBeDefined();
    expect(dissolved?.payload.organisation_id).toBe(created?.payload.organisation_id);
    expect(dissolved?.payload).not.toHaveProperty('key');
    expect(dissolved?.payload.reason).toBe('no_members');
    expect(
      await t.db.tenant(ws, (tx) => tx.select().from(schema.organisations)),
      'and the row is gone: nobody tagged it',
    ).toEqual([]);
  });

  it('announces a tag put on or taken off one organisation, and moves its people', async () => {
    /*
     * `tags` is a field an organisation sink maps, and `organisation.tags` one
     * a member filter reads. Both bulk and single-organisation tagging must
     * notify sinks and refresh segments. Reusing a deleted label must restore
     * its row rather than insert a second row for a unique name.
     */
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const since = watcher(tx);
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      const ada = await seedAt(tx, connection, runId, 'ada@acme.io');
      await rebuildOrganisations(tx);
      await createTag(tx, { name: 'customer' });
      await createSegment(tx, {
        name: 'Customers',
        definition: {
          filter: { field: 'organisation.tags', op: 'any_of', value: ['customer'] },
        },
      });
      await deleteTag(tx, { tag: 'customer' });
      await since();
      const status = async () => (await segmentStatus(tx, 'Customers')).memberCount;
      expect(await status()).toBe(0);

      await tagOrganisation(tx, { organisation: 'domain:acme.io', tag: 'customer' });
      const tagged = of(await since(), 'organisation.updated');
      expect(tagged.map((e) => [e.payload.key, e.payload.changed])).toEqual([
        ['domain:acme.io', ['tags']],
      ]);
      expect(await status(), 'the segment moved when the tag did').toBe(1);
      expect((await tx.select().from(schema.segmentMemberships)).map((r) => r.memberId)).toContain(
        ada.memberId,
      );

      await untagOrganisation(tx, { organisation: 'domain:acme.io', tag: 'customer' });
      expect(of(await since(), 'organisation.updated').map((e) => e.payload.changed)).toEqual([
        ['tags'],
      ]);
      expect(await status()).toBe(0);

      /*
       * Deleting the tag takes it off every organisation at once, and owes
       * the sink an update. Its saved reference is now broken, so membership
       * stays unchanged until the filter can compile again.
       */
      await tagOrganisation(tx, { organisation: 'domain:acme.io', tag: 'customer' });
      await since();
      expect(await status()).toBe(1);
      await deleteTag(tx, { tag: 'customer' });
      expect(
        of(await since(), 'organisation.updated').map((e) => [e.payload.key, e.payload.changed]),
      ).toEqual([['domain:acme.io', ['tags']]]);
      expect(await status(), 'deleting the tag preserves broken-filter membership').toBe(1);
      expect((await segmentStatus(tx, 'Customers')).broken).toBe(true);

      /*
       * A saved filter pins the tag id, so a rename keeps membership —
       * through an organisation and directly alike.
       */
      await tagOrganisation(tx, { organisation: 'domain:acme.io', tag: 'customer' });
      expect(await status()).toBe(1);
      await since();
      await updateTag(tx, { tag: 'customer', name: 'client' });
      expect(
        of(await since(), 'organisation.updated').map((e) => [e.payload.key, e.payload.changed]),
        'a sink mapping the tag names hears the rename',
      ).toEqual([['domain:acme.io', ['tags']]]);
      expect(await status(), 'renaming the tag keeps the segment membership').toBe(1);
      await updateTag(tx, { tag: 'client', name: 'customer' });
      expect(await status(), 'and renaming it back keeps it too').toBe(1);

      await createTag(tx, { name: 'vip' });
      await createSegment(tx, {
        name: 'VIPs',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['vip'] } },
      });
      await tagMember(tx, { memberId: ada.memberId, tag: 'vip' });
      const vips = async () => (await segmentStatus(tx, 'VIPs')).memberCount;
      expect(await vips()).toBe(1);
      const tagsUpdated = async (): Promise<number> => {
        const [row] = (
          await tx.execute<{ n: number }>(sql`
            select count(*)::int as n from outbound_events
            where topic = 'member.updated'
              and payload->>'member_id' = ${ada.memberId}
              and payload->'changed' ? 'tags'`)
        ).rows;
        return row?.n ?? 0;
      };
      const beforeRename = await tagsUpdated();
      await updateTag(tx, { tag: 'vip', name: 'very important' });
      expect(await vips(), 'a member tag rename keeps the segment membership').toBe(1);
      expect(await tagsUpdated(), 'and the carrier says its tags changed').toBe(beforeRename + 1);
      await deleteTag(tx, { tag: 'very important' });
      expect(await vips(), 'deleting the member tag preserves broken-filter membership').toBe(1);
      expect((await segmentStatus(tx, 'VIPs')).broken).toBe(true);
      expect(await tagsUpdated(), 'as does a carrier whose tag was deleted').toBe(beforeRename + 2);
    });
  });

  it('keeps a tagged organisation at zero rather than dissolving it', async () => {
    /*
     * A tag is somebody's own decision, so the rebuild spares a tagged row
     * nobody is left in — which means the dissolution never fires and what a
     * sink receives is `organisation.updated` with `members: 0`.
     * That is the accurate answer rather than a gap: the row is still one this
     * workspace decided to track, its key is still valid, and zero people from
     * this community work there.
     */
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const since = watcher(tx);
      const connection = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ config: { org: 'acme-labs' } })
        .where(eq(schema.connections.id, connection));
      await seedIdentity(tx, connection);
      await observeGithubMembership(tx, connection);
      await rebuildOrganisations(tx);
      await tagOrganisation(tx, { organisation: 'github:acme-labs', tag: 'customer' });
      await since();

      await tx
        .update(schema.connections)
        .set({ config: {} })
        .where(eq(schema.connections.id, connection));
      await rebuildOrganisations(tx);

      const fresh = await since();
      expect(of(fresh, 'organisation.dissolved'), 'somebody tagged it').toEqual([]);
      const [updated] = of(fresh, 'organisation.updated');
      expect(updated?.payload.key).toBe('github:acme-labs');
      expect(updated?.payload.members, 'nobody from this community works there').toBe(0);
      expect(updated?.payload.changed).toContain('members');
      expect(
        await tx.select().from(schema.organisations),
        'and the row itself is still here',
      ).toHaveLength(1);
    });
  });

  it('keeps a tagged organisation at zero through the incremental path too', async () => {
    /*
     * The same answer through `refreshOrganisationsFor`, which is the path that
     * actually runs: the whole-workspace rebuild is a command somebody types,
     * and a profile recompute calls the scoped one after every merge. Its
     * `scopeCounts` is the keys this rebuild derives *or* the organisations
     * these members were in before, so a row that just lost its last member is
     * in scope — and `redactMember` is the product path that empties one.
     *
     * The other half of the assertion is `sourceCounts`. Step 3 writes it from
     * the same grouped relation as `member_count`, so a tagged row left holding
     * `{"github": 1}` under a headcount of zero is `ocmgr organisations` and
     * the organisations screen's chips saying two contradictory things about the
     * same company.
     */
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const since = committedWatcher(t.db, ws);
    const member = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      const ada = await seedAt(tx, connection, runId, 'ada@acme.io');
      await rebuildOrganisations(tx);
      await tagOrganisation(tx, { organisation: 'domain:acme.io', tag: 'customer' });
      await recordOrganisationEnrichment(tx, {
        domain: 'acme.io',
        memberId: ada.memberId,
        employees: 1200,
      });
      return ada.memberId;
    });
    await since();

    await redactMember(t.db, ws, { memberId: member, reason: 'erasure' });

    const fresh = await since();
    expect(of(fresh, 'organisation.dissolved'), 'somebody tagged it').toEqual([]);
    const [updated] = of(fresh, 'organisation.updated');
    expect(updated?.payload).not.toHaveProperty('key');
    expect(updated?.payload.members, 'nobody from this community works there').toBe(0);
    // The headcount a provider reported is a fact about the company, not about
    // this community, so the zero goes out beside it.
    expect(updated?.payload.employees, 'employees survives the zero').toBe(1200);
    const [row] = await t.db.tenant(ws, (tx) => tx.select().from(schema.organisations));
    expect(updated?.payload.organisation_id).toBe(row?.id);
    expect(row?.memberCount, 'and the row itself says so').toBe(0);
    expect(row?.sourceCounts, 'every derived count, not five of the six').toEqual({});
    expect(row?.activity90d).toBe(0);
    expect(row?.employees).toBe(1200);
  });

  it('dissolves a zero-member organisation when the last tag keeping it goes', async () => {
    /*
     * A tag is the only thing keeping an organisation nobody works at alive,
     * so removing it is what ends that organisation. The incremental rebuild
     * only cleans up the companies its own members touched, which a tag's
     * removal is not: the dissolution belongs to the removal itself, or it
     * waits for a full rebuild nobody schedules and the Company record goes on
     * claiming a community that is not there.
     */
    for (const removal of ['untag', 'delete tag', 'untag one of two'] as const) {
      const ws = await seedWorkspaceWithPersonalData(t.system);
      const since = committedWatcher(t.db, ws);
      const { ada, bob } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const runId = await seedIngestRun(tx, connection);
        const ada = await seedAt(tx, connection, runId, 'ada@acme.io');
        const bob = await seedAt(tx, connection, runId, 'bob@elsewhere.io');
        await rebuildOrganisations(tx);
        await tagOrganisation(tx, { organisation: 'domain:acme.io', tag: 'customer' });
        if (removal === 'untag one of two')
          await tagOrganisation(tx, { organisation: 'domain:acme.io', tag: 'partner' });
        return { ada: ada.memberId, bob: bob.memberId };
      });
      const created = of(await since(), 'organisation.created').find(
        (event) => event.payload.key === 'domain:acme.io',
      );
      expect(created).toBeDefined();
      await redactMember(t.db, ws, { memberId: ada, reason: 'erasure' });
      await since();

      await t.db.tenant(ws, async (tx) => {
        if (removal === 'delete tag') await deleteTag(tx, { tag: 'customer' });
        else await untagOrganisation(tx, { organisation: 'domain:acme.io', tag: 'customer' });
      });
      const keys = async () =>
        (
          await t.db.tenant(ws, (tx) =>
            tx.select({ key: schema.organisations.key }).from(schema.organisations),
          )
        )
          .map((r) => r.key)
          .sort();
      const dissolved = of(await since(), 'organisation.dissolved');
      if (removal === 'untag one of two') {
        expect(dissolved, 'another tag still keeps it').toEqual([]);
        expect(await keys()).toEqual(['domain:acme.io', 'domain:elsewhere.io']);
        continue;
      }
      expect(
        dissolved.map((e) => [e.payload.organisation_id, e.payload.reason]),
        removal,
      ).toEqual([[created?.payload.organisation_id, 'no_members']]);
      expect(dissolved[0]?.payload).not.toHaveProperty('key');
      expect(await keys()).toEqual(['domain:elsewhere.io']);
      // An unrelated member's incremental refresh does not announce it again.
      await t.db.tenant(ws, (tx) => refreshOrganisationsFor(tx, [bob]));
      expect(of(await since(), 'organisation.dissolved')).toEqual([]);
    }
  });

  it('announces a headcount when it changes, and only then', async () => {
    /*
     * A BYO enrichment headcount changes the life cycle. The rebuild cannot
     * see it — `before` is read when that rebuild starts, so a write that
     * lands between two rebuilds is on both sides of the diff. Therefore
     * `recordOrganisationEnrichment` publishes `organisation.updated` itself:
     * once for null → 400, once for
     * 400 → 450, and never for a provider re-reporting 450, because every one
     * of those is an upsert into somebody's CRM.
     */
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const since = watcher(tx);
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      const ada = await seedAt(tx, connection, runId, 'ada@acme.io');
      await rebuildOrganisations(tx);
      await since();
      const enrich = (employees: unknown) =>
        recordOrganisationEnrichment(tx, { domain: 'acme.io', memberId: ada.memberId, employees });

      await enrich(400);
      const first = await since();
      expect(
        first.map((e) => e.topic),
        'null → 400',
      ).toEqual(['organisation.updated']);
      expect(first[0]?.payload).toMatchObject({
        key: 'domain:acme.io',
        changed: ['employees'],
        employees: 400,
        members: 1,
      });

      await enrich(400);
      await enrich('400');
      expect(await since(), 'the same number again is not a change').toEqual([]);
      await enrich(0);
      await enrich('about forty');
      expect(await since(), 'an unusable answer writes nothing').toEqual([]);

      await enrich(450);
      const second = await since();
      expect(
        second.map((e) => [e.topic, e.payload.employees]),
        '400 → 450',
      ).toEqual([['organisation.updated', 450]]);

      // The rebuild after it still has nothing of its own to say.
      await rebuildOrganisations(tx);
      expect(await since(), 'and the rebuild does not say it twice').toEqual([]);

      // A domain the member is not derived into writes and announces nothing.
      await recordOrganisationEnrichment(tx, {
        domain: 'elsewhere.io',
        memberId: ada.memberId,
        employees: 9,
      });
      expect(await since()).toEqual([]);
    });
  });

  it('does not announce the headcount of a company only staff work at', async () => {
    // ADR 0036: an organisation only the workspace's own staff are in is not
    // listed and not sent, so a headcount for it is not announced either.
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const since = watcher(tx);
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      const staff = await seedAt(tx, connection, runId, 'sam@ourco.io');
      const [team] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!team) throw new Error('tag missing');
      await tx.insert(schema.memberTags).values({ memberId: staff.memberId, tagId: team.id });
      await rebuildOrganisations(tx);
      await since();
      await recordOrganisationEnrichment(tx, {
        domain: 'ourco.io',
        memberId: staff.memberId,
        employees: 80,
      });
      expect(await since()).toEqual([]);
      const [row] = await tx.select().from(schema.organisations);
      expect(row?.employees, 'the headcount is still stored').toBe(80);
    });
  });

  it('says nothing at all on a historical rebuild', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const since = watcher(tx);
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      await seedAt(tx, connection, runId, 'ada@acme.io');
      await rebuildOrganisations(tx, 'all', { historical: true });
      await seedAt(tx, connection, runId, 'grace@acme.io');
      await rebuildOrganisations(tx, 'all', { historical: true });
      expect(await since()).toEqual([]);
    });
  });
});
