import { isDeepStrictEqual } from 'node:util';
import type { TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import type { TestDatabase } from '../../db/test/harness.js';
import { organisationSetJobs } from '../src/organisation-set-jobs.js';
import {
  createOrganisationSet,
  deleteOrganisationSet,
  getOrganisationSet,
  listOrganisationSets,
  updateOrganisationSet,
} from '../src/organisation-sets.js';
import type { Op } from './concurrency-world.js';

const by = { type: 'user' as const, id: 'tester' };
const filter = (value: number) => ({ field: 'organisation.members', op: 'gte', value });

export class SetDesk {
  private readonly jobs: ReturnType<typeof organisationSetJobs>;
  private issued = 0;

  constructor(
    private readonly db: TenantDb,
    private readonly ws: string,
  ) {
    this.jobs = organisationSetJobs(db);
  }

  static async watch(t: TestDatabase) {
    await t.superuser.query(`
      create table far_set_writes (n bigint generated always as identity, workspace_id uuid,
        id uuid, name text, minimum int);
      grant insert, select on far_set_writes to ocmgr_app`);
  }

  // The graph lock orders these writes. A stopped request keeps its record
  // exactly when it committed, even if the caller never heard back.
  private write(name: string, minimum: number | null, id?: string): Op {
    const action = minimum === null ? 'delete' : id ? 'change' : 'create';
    return {
      name: `organisation set ${action} ${name}${minimum === null ? '' : ` >= ${minimum}`}`,
      run: () =>
        this.db.tenant(this.ws, async (tx) => {
          let setId = id;
          if (minimum === null) await deleteOrganisationSet(tx, id as string, by);
          else if (id) await updateOrganisationSet(tx, { id, filter: filter(minimum) }, by);
          else setId = (await createOrganisationSet(tx, { name, filter: filter(minimum) }, by)).id;
          await tx.execute(sql`insert into far_set_writes(workspace_id,id,name,minimum)
          values(${this.ws},${setId},${name},${minimum})`);
        }),
    };
  }

  // Reserve names before the burst. A crash after commit still uses its slot.
  create(minimum: number): Op {
    return this.write(`Companies ${++this.issued}`, minimum);
  }

  async choices() {
    if (!this.issued) return [];
    return this.db.tenant(
      this.ws,
      async (tx) =>
        (
          await tx.execute<{ id: string; name: string; minimum: number }>(sql`
      select id,name,(filter->>'value')::int as minimum from organisation_sets
      where deleted_at is null order by name`)
        ).rows,
    );
  }

  op(sets: Awaited<ReturnType<SetDesk['choices']>>, index: number, action: number): Op | undefined {
    const set = sets[index];
    if (this.issued < 2 && (!set || action < 0.25)) return this.create(action < 0.5 ? 1 : 2);
    if (!set) return undefined;
    const { id, name, minimum } = set;
    return this.write(name, action < 0.5 ? null : minimum === 1 ? 2 : 1, id);
  }

  // The system sweep visits every previous seed. These filters never age,
  // so only the stale marker makes a set due in this workspace.
  async sweep(ctx: JobContext) {
    if (!this.issued) return;
    const due = await this.db.tenant(
      this.ws,
      async (tx) =>
        (
          await tx.execute<{ id: string }>(sql`
      select id from organisation_sets where deleted_at is null and evaluated_at is null order by name`)
        ).rows,
    );
    for (const { id } of due) await this.enqueue(ctx, id);
  }

  async enqueue(ctx: JobContext, setId: string) {
    await ctx.enqueue(this.jobs.refresh, { workspaceId: this.ws, setId });
  }

  async check(bad: (rule: string, detail: unknown) => void) {
    if (!this.issued) return;
    await this.db.tenant(this.ws, async (tx) => {
      const { sets, nextCursor } = await listOrganisationSets(tx, {
        limit: 2,
        include_archived: true,
      });
      if (nextCursor) bad('OS more than two sets', nextCursor);
      const writes = await tx.execute<{
        id: string;
        name: string;
        minimum: number;
        deleted: boolean;
      }>(sql`
        select id,name,(array_agg(minimum order by n desc) filter(where minimum is not null))[1] as minimum,
          bool_or(minimum is null) as deleted
        from far_set_writes where workspace_id=${this.ws} group by id,name`);
      for (const write of writes.rows) {
        const set = sets.find((s) => s.id === write.id);
        if (
          !set ||
          set.name !== write.name ||
          !!set.archivedAt !== write.deleted ||
          !isDeepStrictEqual(set.filter, filter(write.minimum))
        )
          bad('OS successful change missing', { write, set });
      }
      // Only the team tag marks staff in these worlds.
      const companies = await tx.execute<{ id: string; members: number }>(sql`
        select o.id,count(distinct m.id)::int as members from organisations o
        join organisation_members om on om.organisation_id=o.id
        join members m on m.id=om.member_id and m.status='active'
        where not exists(select from organisation_exclusions where key=o.key and ended_at is null)
          and not exists(select from organisation_aliases where alias_key=o.key and removed_at is null)
          and not exists(select from audit_events a where a.action='member.redacted'
            and a.subjects->>'memberId'=m.id::text)
          and not exists(select from member_tags mt join tags t on t.id=mt.tag_id
            where mt.member_id=m.id and lower(t.name)='team' and t.deleted_at is null)
        group by o.id`);
      const { rows } = await tx.execute<{ set_id: string; organisation_id: string }>(sql`
        select set_id,organisation_id from organisation_set_memberships where left_at is null`);
      for (const row of rows)
        if (!sets.some((set) => set.id === row.set_id && !set.archivedAt))
          bad('OS membership of a missing or deleted set', row);
      for (const set of sets) {
        const stored = rows.filter((r) => r.set_id === set.id).map((r) => r.organisation_id);
        const detail = await getOrganisationSet(tx, { id: set.id, limit: 200 });
        const listed = detail.organisations.filter((r) => !r.leftAt).map((r) => r.organisationId);
        if (
          set.organisationCount !== stored.length ||
          detail.set.organisationCount !== stored.length ||
          listed.length !== stored.length ||
          listed.some((id) => !stored.includes(id))
        )
          bad('OS list or count differs from rows', { set, stored, listed });
        const write = writes.rows.find((w) => w.id === set.id);
        if (!write) {
          bad('OS unrequested set', set);
          continue;
        }
        const expected = companies.rows
          .filter((c) => !write.deleted && c.members >= write.minimum)
          .map((c) => c.id);
        if (expected.length !== stored.length || expected.some((id) => !stored.includes(id)))
          bad('OS membership differs from requested filter', { set, stored, expected });
      }
      const events = await tx.execute<{ pair: string; entered: boolean }>(sql`
        select (e.payload->>'organisation_set_id')||' '||(e.payload->>'organisation_id') as pair,
          e.topic='organisation_set.entered' as entered
        from outbound_events e join event_commits c on c.id=e.commit_id
        where e.topic in ('organisation_set.entered','organisation_set.left')
        order by c.seq,e.occurred_at,e.created_at`);
      const inside = new Set<string>();
      for (const event of events.rows) {
        if (inside.has(event.pair) === event.entered) bad('OS events out of order', event);
        if (event.entered) inside.add(event.pair);
        else inside.delete(event.pair);
      }
      for (const row of rows)
        if (!inside.delete(`${row.set_id} ${row.organisation_id}`)) bad('OS missing entry', row);
      for (const pair of inside) bad('OS missing departure', pair);
    });
  }
}
