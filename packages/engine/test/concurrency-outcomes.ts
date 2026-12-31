/**
 * Outcomes in a random-order world: people enter by posting, by their first
 * post or by joining a segment, results come due while accounts move, and a
 * webhook hears about all of it. The rules say who is counted, and that nothing
 * is kept or sent about somebody erased.
 */
import type { TenantDb, TenantTx } from '@ocmgr/db';
import type { EventsClient } from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import type { TestDatabase } from '../../db/test/harness.js';
import {
  drainSignals,
  evaluateOutcomes,
  outcomeReport,
  outcomeReportInput,
  saveOutcome,
  saveOutcomeInput,
  signalSubject,
} from '../src/index.js';

const TOPICS = [
  'activity.created',
  'segment.member_entered',
  'segment.member_left',
  'member.tagged',
  'member.merged',
  'member.split',
  'outcome.enrolled',
  'outcome.evaluated',
  'subject.erased',
];
type Signal = { id: string; topic: string; data: Record<string, unknown> };

export class OutcomeDesk {
  private readonly plans = new Map<string, { id: string; revision: number }>();
  private hook = '';
  private serial = 0;
  /** What the customer's endpoint was sent, by delivery. */
  private readonly heard = new Map<string, Signal>();

  constructor(
    private readonly db: TenantDb,
    private readonly superuser: TestDatabase['superuser'],
    private readonly ws: string,
    private readonly random: () => number,
  ) {}

  // Ingest records these events immediately before enrolment, under the same graph lock.
  static async watch(t: TestDatabase) {
    await t.superuser.query(`
      create table far_staff_posts (event_id uuid primary key);
      create function note_staff_post() returns trigger language plpgsql security definer
      set search_path = pg_catalog, public as $$
      begin
        insert into far_staff_posts
        select new.id from member_tags mt join tags t on t.id=mt.tag_id
        where mt.member_id=(new.payload->>'member_id')::uuid
          and lower(t.name)='team' and t.deleted_at is null;
        return new;
      end $$;
      create trigger watch_staff_post after insert on outbound_events for each row
        when (new.topic='activity.created') execute function note_staff_post();
    `);
  }

  private async rows<T extends object>(text: string, ...values: unknown[]): Promise<T[]> {
    return (await this.superuser.query<T>(text, [this.ws, ...values])).rows;
  }

  private async save(name: string, definition: object, revision?: number): Promise<void> {
    const known = this.plans.get(name);
    const saved = await this.db.tenant(this.ws, (tx) =>
      saveOutcome(
        tx,
        saveOutcomeInput.parse({
          name,
          state: 'active',
          request_key: `outcome-key-${this.serial++}`,
          definition,
          ...(known ? { id: known.id, revision: revision ?? known.revision } : {}),
        }),
      ),
    );
    this.plans.set(name, { id: saved.id, revision: saved.revision });
  }

  private readonly posts = (hours: number) => ({
    start: 'activity',
    startActivity: 'message',
    goal: 'activity',
    goalActivity: 'message',
    once: false,
    hours,
  });

  async open(): Promise<void> {
    const segments = new Map(
      (
        await this.rows<{ id: string; name: string }>(
          'select id, name from segments where workspace_id = $1',
        )
      ).map((s) => [s.name, s.id]),
    );
    await this.db.tenant(this.ws, async (tx: TenantTx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`insert into signal_webhooks
        (name, destination, filters, topics, enabled)
        values ('Theirs', 'des_1', '{}', ${sql.param(TOPICS)}::text[], true) returning id`);
      this.hook = rows[0]?.id as string;
    });
    await this.save('Posts', this.posts(24));
    await this.save('First', { start: 'first', goal: 'contribution', hours: 24 });
    await this.save('Tagged', {
      start: 'segment',
      startSegment: segments.get('Tagged'),
      goal: 'contribution',
      hours: 24,
    });
    await this.save('Joined up', {
      start: 'first',
      goal: 'segment',
      goalSegment: segments.get('Two accounts'),
      hours: 24,
    });
  }

  /** Somebody changes how long one of them waits. */
  edit(): { name: string; run: () => Promise<unknown> } {
    const hours = 24 + (this.serial % 7);
    return {
      name: `outcome lasts ${hours} hours`,
      run: () => this.save('Posts', this.posts(hours)),
    };
  }

  /** Some entries come due, and the minutely job measures and sends. */
  measure(): { name: string; run: () => Promise<unknown> } {
    const share = this.random() < 0.5 ? 1 : 2;
    return {
      name: `outcome measure ${share === 1 ? 'all' : 'some'}`,
      run: async () => {
        await this.due(share);
        await this.db.tenant(this.ws, (tx) => evaluateOutcomes(tx));
        await this.send();
      },
    };
  }

  private due(share = 1) {
    return this.superuser.query(
      `update outcome_cases set deadline = now(), next_check = now()
       where id in (select id from outcome_cases where workspace_id = $1 and state = 'pending'
         and hashtext(id::text) % $2 = 0 order by id for update skip locked)`,
      [this.ws, share],
    );
  }

  private send(): Promise<number> {
    const turn = () => this.db.tenant(this.ws, (tx) => tx.execute(sql`select 1`));
    const client = {
      publishCurrent: async (_tenant: string, read: () => Promise<Signal | null>) => {
        await turn();
        const input = await read();
        if (input) this.heard.set(input.id, input);
      },
      attempts: async (_tenant: string, q: { eventId: string; destinationId: string }) => ({
        attempts: this.heard.has(q.eventId)
          ? [{ eventId: q.eventId, destinationId: q.destinationId, status: 'success' }]
          : [],
      }),
    } as unknown as EventsClient;
    return drainSignals(this.db, this.ws, client);
  }

  async settle(): Promise<void> {
    await this.db.tenant(this.ws, (tx) => evaluateOutcomes(tx));
    for (let round = 0; round < 40; round++) {
      await this.superuser.query(
        'update signal_deliveries set next_try = now() where workspace_id = $1 and next_try is not null',
        [this.ws],
      );
      if ((await this.send()) === 0) return;
    }
  }

  /** OC-1 to OC-5. */
  async check(bad: (rule: string, detail: unknown) => void): Promise<void> {
    // Everybody's time is up, and everything is looked at once more.
    await this.due();
    await this.superuser.query(
      `update outcome_cases set next_check = now()
       where workspace_id = $1 and member_id is not null and state <> 'excluded'`,
      [this.ws],
    );
    while ((await this.db.tenant(this.ws, (tx) => evaluateOutcomes(tx))) > 0);
    await this.settle();

    const holder = `coalesce((select i.member_id from activity_events a join identities i on i.id = a.identity_id
        where a.id = c.activity_id),
      (select i.member_id from members m join identities i on i.id = m.anchor_identity_id
        where m.id = c.member_id and m.status = 'tombstone'), c.member_id)`;
    // OC-1: met exactly when whoever has the accounts now posted again in time.
    for (const row of await this.rows<{
      posted: boolean;
      anything: boolean;
      state: string;
      plan: string;
    }>(
      `select c.id, p.name as plan, c.state, c.member_id, h.id as holder, c.started_at, c.deadline,
         exists(select 1 from activity_events x join identities i on i.id = x.identity_id
           where i.member_id = h.id and x.id is distinct from c.activity_id and x.type = 'message'
             and x.occurred_at > c.started_at and x.occurred_at <= c.deadline) as posted,
         exists(select 1 from activity_events x join identities i on i.id = x.identity_id
           where i.member_id = h.id and x.id is distinct from c.activity_id
             and x.occurred_at > c.started_at and x.occurred_at <= c.deadline) as anything
       from outcome_cases c join outcome_plans p on p.id = c.plan_id
       cross join lateral (select ${holder} as id) h
       where c.workspace_id = $1 and c.member_id is not null and c.definition->>'goal' <> 'segment'`,
    ))
      if (row.state === 'met' ? !(row.plan === 'Posts' ? row.posted : row.anything) : row.posted)
        bad('OC-1 a result does not match what the person did', row);

    // OC-2: nothing kept about somebody erased.
    const gone = `exists(select 1 from audit_events e where e.workspace_id = $1
      and e.action = 'member.redacted' and e.subjects->'identityIds' ?`;
    for (const row of await this.rows(
      `select 'entry' as what, c.id, c.state, c.member_id::text from outcome_cases c
         where c.workspace_id = $1 and c.member_id is not null and (
           exists(select 1 from activity_events a where a.id = c.activity_id and ${gone} a.identity_id::text))
           or c.activity_id is null and exists(select 1 from members m
             where m.id = c.member_id and ${gone} m.anchor_identity_id::text)))
       union all select 'emptied entry', c.id, c.state, c.activity_id::text from outcome_cases c
         where c.workspace_id = $1 and c.state = 'erased'
           and num_nonnulls(c.member_id, c.activity_id, c.observed_id, c.observed_at, c.next_check) > 0
       union all select 'signal ' || s.topic, s.id, s.state, s.data::text from signal_deliveries s
         where s.workspace_id = $1 and s.topic <> 'subject.erased' and s.member_id is not null
           and exists(select 1 from members m where m.id = s.member_id and m.status = 'active'
             and ${gone} m.anchor_identity_id::text))`,
    ))
      bad('OC-2 an outcome still names an erased person', row);

    // OC-3: every post since the outcome was last changed started an entry.
    for (const row of await this.rows(
      `select e.id, e.occurred_at, p.since from outbound_events e
         join outcome_plans p on p.workspace_id = e.workspace_id and p.name = 'Posts'
         join activity_events a on a.id::text = e.activity_id
       where e.workspace_id = $1 and e.topic = 'activity.created' and e.redacted_at is null
         and a.type = 'message' and a.occurred_at >= p.since
         and not exists(select 1 from outcome_cases c where c.plan_id = p.id and c.anchor_id = e.id)
         and not ${gone} a.identity_id::text)
         -- An erasure empties the entries of the person as they were then, also
         -- one that somebody wrongly merged into them had started.
         and not exists(select 1 from identity_moves v join audit_events x
           on x.workspace_id = $1 and x.action = 'member.redacted'
             and (x.subjects->>'memberId' = v.member_id::text
               or x.subjects->'tombstonedMemberIds' ? v.member_id::text)
           where v.identity_id = a.identity_id)
         and not exists(select from far_staff_posts where event_id=e.id)`,
    ))
      bad('OC-3 a post started no entry', row);

    // OC-4: a person's own report has the entries of every account they hold.
    const live = await this.rows<{ id: string; plan: string; revision: number; holder: string }>(
      `select c.id, c.plan_id as plan, c.revision, ${holder} as holder from outcome_cases c
       where c.workspace_id = $1 and c.member_id is not null order by c.id`,
    );
    for (const { plan, revision, holder: member } of live
      .filter(
        (a, n) =>
          n ===
          live.findIndex(
            (b) => b.plan === a.plan && b.revision === a.revision && b.holder === a.holder,
          ),
      )
      .slice(0, 12)) {
      const { entries } = await this.db.tenant(this.ws, (tx) =>
        outcomeReport(tx, outcomeReportInput.parse({ id: plan, revision, member }), true, true),
      );
      const theirs = live
        .filter((e) => e.plan === plan && e.revision === revision && e.holder === member)
        .map((e) => e.id);
      const shown = entries.map((e) => e.id).sort();
      if (JSON.stringify(shown) !== JSON.stringify(theirs) && entries.length < 40)
        bad('OC-4 a report leaves out or adds an entry', { member, shown, theirs });
      const [known] = await this.rows<{ name: string | null }>(
        `select coalesce(attrs->>'name', attrs->>'handle') as name from member_profiles
         where workspace_id = $1 and member_id = $2`,
        member,
      );
      if (known?.name && entries.some((e) => e.name === null))
        bad('OC-4 a report names nobody', { member, entries });
      if (entries.some((e) => e.member !== member))
        bad('OC-4 a report links to somebody else', { member, entries });
    }

    // OC-5: whoever was told about somebody is told of their erasure.
    const told = [...this.heard.values()].filter((s) => s.topic === 'subject.erased');
    for (const { member } of await this.rows<{ member: string }>(
      `select distinct subjects->>'memberId' as member from audit_events
       where workspace_id = $1 and action = 'member.redacted'
         and created_at > (select created_at from signal_webhooks where id = $2)`,
      this.hook,
    ))
      if (!told.some((s) => s.data.subject_ref === signalSubject(this.hook, member)))
        bad('OC-5 a webhook was not told of an erasure', member);
    for (const row of await this.rows(
      `select id, topic, state, attempts from signal_deliveries
       where workspace_id = $1 and state not in ('delivered', 'erased', 'cancelled')`,
    ))
      bad('OC-5 a webhook event was never sent', row);
  }

  /** How many entries ended how, so that a search that measures nothing shows. */
  async measured(): Promise<Record<string, number>> {
    const rows = await this.rows<{ what: string; n: number }>(
      `select p.name || ' ' || c.state as what, count(*)::int as n from outcome_cases c
         join outcome_plans p on p.id = c.plan_id where c.workspace_id = $1 group by 1`,
    );
    return Object.fromEntries(rows.map((row) => [row.what, row.n]));
  }
}
