import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { PIECE_BUSY_MESSAGE } from '@ocmgr/pieces-host';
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
import { tagMember } from '../src/labels.js';
import { evaluateOutcomes, saveOutcome, saveOutcomeInput } from '../src/outcomes.js';
import { PIECE_RATE_LIMIT_MESSAGE } from '../src/piece-store.js';

type Kind = Parameters<typeof seedConnection>[1];

describe.skipIf(databaseUrl() === null)('when an outcome can be called missed', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /** A connection, and whether it was last read before or after the deadline an hour ago. */
  async function source(
    tx: TenantTx,
    kind: Kind,
    read: 'before' | 'after' | 'never',
    config: Record<string, unknown> = {},
    status = 'active',
  ) {
    const id = await seedConnection(tx, kind);
    await tx.execute(
      sql`update connections set config=${JSON.stringify(config)}::jsonb,status=${status}::connection_status where id=${id}`,
    );
    if (read !== 'never')
      await tx.execute(
        sql`insert into ingest_runs(connection_id,kind,status,completed_ingest,started_at,finished_at)
            values (${id},'backfill','succeeded',true,now()-interval '1 day',now()-make_interval(mins => ${read === 'after' ? 5 : 600}::int))`,
      );
    return id;
  }
  /** The state of one member's case, who has an account on each connection and did not return. */
  async function result(
    tx: TenantTx,
    accounts: string[],
    goalSource?: string,
    activity?: string,
    milestone?: string,
    keptActivity?: string,
  ) {
    const plan = await saveOutcome(
      tx,
      saveOutcomeInput.parse({
        name: 'Return',
        state: 'active',
        request_key: randomUUID(),
        definition: {
          start: 'first',
          ...(milestone
            ? { goal: 'milestone', goalMilestone: milestone }
            : activity
              ? { goal: 'activity', goalActivity: activity }
              : { goal: 'contribution', goalActivity: keptActivity }),
          hours: 24,
          ...(goalSource ? { source: goalSource } : {}),
        },
      }),
    );
    let member: string | undefined;
    for (const k of accounts) {
      if (member === undefined) {
        const { rows } = await tx.execute<{ id: string }>(
          sql`insert into members default values returning id`,
        );
        member = rows[0]?.id;
      }
      await tx.execute(
        sql`insert into identities(connection_id,source_kind,external_id,member_id)
            select id,kind,${randomUUID()},${member} from connections where id=${k}`,
      );
    }
    await tx.execute(
      sql`insert into outcome_cases(plan_id,revision,definition,anchor_id,member_id,started_at,deadline,next_check)
          select id,revision,definition,gen_random_uuid(),${member},now()-interval '25 hours',now()-interval '1 hour',now() from outcome_plans where id=${plan.id}`,
    );
    await evaluateOutcomes(tx);
    const { rows } = await tx.execute<{ state: string }>(
      sql`select state from outcome_cases where plan_id=${plan.id}`,
    );
    return rows[0]?.state;
  }
  const inWorkspace = async (run: (tx: TenantTx) => Promise<void>) =>
    t.db.tenant(await seedWorkspace(t.system), run);

  it('counts a delayed contribution by occurrence time when a full read follows a partial poll', () =>
    inWorkspace(async (tx) => {
      const k = await source(tx, 'github', 'never');
      const plan = await saveOutcome(
        tx,
        saveOutcomeInput.parse({
          name: 'Return within one hour',
          state: 'active',
          request_key: randomUUID(),
          definition: { start: 'first', goal: 'contribution', hours: 1, source: 'github' },
        }),
      );
      const onTime = await seedIdentity(tx, k);
      const delayed = await seedIdentity(tx, k);
      const late = await seedIdentity(tx, k);
      const people = [onTime, delayed, late];
      for (const m of people) {
        await tx.execute(sql`insert into outcome_cases(plan_id,revision,definition,anchor_id,member_id,started_at,deadline,next_check)
          select id,revision,definition,gen_random_uuid(),${m.memberId},now()-interval '2 hours',now()-interval '1 hour',now() from outcome_plans where id=${plan.id}`);
      }
      const contribute = (person: typeof onTime, minutesBeforeDeadline: number) => {
        return tx.execute(sql`insert into activity_events(connection_id,identity_id,type,external_id,occurred_at)
        values (${k},${person.id},'message',${randomUUID()},now()-interval '1 hour'-make_interval(mins => ${minutesBeforeDeadline}::int))`);
      };
      const states = async () => {
        const { rows } = await tx.execute<{ member_id: string; state: string }>(
          sql`select member_id,state from outcome_cases where plan_id=${plan.id}`,
        );
        return people.map((m) => rows.find((r) => r.member_id === m.memberId)?.state);
      };
      await contribute(onTime, 30);
      await contribute(late, -1);
      await run(tx, k, 'poll', { pages: 1, partialRead: 1 }, true);
      expect(await evaluateOutcomes(tx)).toBe(3);
      expect(await states()).toEqual(['met', 'incomplete', 'incomplete']);
      await contribute(delayed, 1);
      await run(tx, k, 'poll', { pages: 2 }, true);
      expect(await evaluateOutcomes(tx)).toBe(0);
      // Bring the scheduled recheck forward without changing the original deadlines.
      await tx.execute(
        sql`update outcome_cases set next_check=now() where next_check is not null and plan_id=${plan.id}`,
      );
      expect(await evaluateOutcomes(tx)).toBe(2);
      expect(await states()).toEqual(['met', 'met', 'missed']);
    }));

  it('requires a completed Tightknit poll only for the relevant milestones', () =>
    inWorkspace(async (tx) => {
      const live = await source(tx, 'generic', 'after', { connector: 'generic' });
      const tk = await source(tx, 'generic', 'never', { connector: 'tightknit' });
      const journey = () => result(tx, [live], undefined, undefined, 'journey_completed');
      const registered = () => result(tx, [live], 'tightknit', undefined, 'event_registered');
      // The same milestone chosen as a specific activity waits for the same read.
      const activity = () => result(tx, [live, tk], undefined, 'tightknit.journey_completed');
      expect(await journey()).toBe('incomplete');
      expect(await activity()).toBe('incomplete');
      expect(await registered()).toBe('incomplete');
      expect(await result(tx, [live, tk], 'generic', 'post')).toBe('missed');
      expect(await result(tx, [live, tk], 'generic', undefined, 'event_registered')).toBe('missed');
      expect(await result(tx, [live, tk], undefined, undefined, 'event_attended')).toBe('missed');
      // An activity left from an earlier goal does not add its source to this one.
      expect(
        await result(tx, [live], undefined, undefined, undefined, 'tightknit.journey_completed'),
      ).toBe('missed');
      await tx.execute(sql`insert into ingest_runs(connection_id,kind,status,counts,completed_ingest,started_at,finished_at)
      values(${tk},'poll','succeeded','{"pages":1}',false,now(),now())`);
      expect(await journey()).toBe('incomplete');
      expect(await activity()).toBe('incomplete');
      await tx.execute(sql`update ingest_runs set completed_ingest=true where connection_id=${tk}`);
      expect(await journey()).toBe('missed');
      expect(await activity()).toBe('missed');
      expect(await registered()).toBe('missed');
      await tx.execute(
        sql`update connections set last_verify_detail='{"details":{"optionalScope":true}}' where id=${tk}`,
      );
      await source(tx, 'generic', 'after', { connector: 'tightknit' });
      expect(await journey()).toBe('incomplete');
      expect(await activity()).toBe('incomplete');
      expect(await result(tx, [live], undefined, undefined, 'quiz_taken')).toBe('incomplete');
      await source(tx, 'circle', 'after');
      expect(await result(tx, [live], undefined, undefined, 'quiz_taken')).toBe('missed');
      expect(await result(tx, [live], undefined, undefined, 'course_completed')).toBe('incomplete');
      await source(tx, 'gradual', 'after');
      expect(await result(tx, [live], undefined, undefined, 'course_completed')).toBe('missed');
    }));

  it.each<[string, Kind, Record<string, unknown>]>([
    ['a CSV file', 'csv', { connector: 'csv' }],
    ['a Common Room migration', 'csv', { connector: 'commonroom' }],
    ['a Slack export', 'slack', { connector: 'slack-export' }],
    ['a Slack export stored without a connector', 'slack', {}],
    ['enrichment', 'enrichment', { connector: 'enrichment' }],
    ['a manually recorded activity', 'generic', { manual: true }],
  ])('does not wait for %s to be read again', (_name, kind, config) =>
    inWorkspace(async (tx) => {
      const live = await source(tx, 'github', 'after');
      const old = await source(tx, kind, 'before', config);
      expect(await result(tx, [live, old])).toBe('missed');
    }),
  );
  it('still waits for a live source the member uses', () =>
    inWorkspace(async (tx) => {
      const live = await source(tx, 'github', 'after');
      const quiet = await source(tx, 'discourse', 'before');
      expect(await result(tx, [live, quiet])).toBe('incomplete');
      expect(await result(tx, [live])).toBe('missed');
    }));
  it('waits for live Slack when the member is known only from an export', () =>
    inWorkspace(async (tx) => {
      const exported = await source(tx, 'slack', 'before', { connector: 'slack-export' });
      await source(tx, 'github', 'after');
      const slack = await source(tx, 'slack', 'before', { connector: 'slack', history: true });
      expect(await result(tx, [exported])).toBe('incomplete');
      await tx.execute(
        sql`update ingest_runs set finished_at=now(),started_at=now() where connection_id=${slack}`,
      );
      expect(await result(tx, [exported])).toBe('missed');
    }));
  it('waits for Slack only when the export could belong to that workspace', () =>
    inWorkspace(async (tx) => {
      const exported = await source(tx, 'slack', 'before', {
        connector: 'slack-export',
        teamId: 'T1',
      });
      await source(tx, 'slack', 'after', { connector: 'slack', history: true, teamId: 'T1' });
      await source(tx, 'slack', 'before', { connector: 'slack', history: true, teamId: 'T2' });
      expect(await result(tx, [exported])).toBe('missed');
      const unknown = await source(tx, 'slack', 'before', { connector: 'slack-export' });
      expect(await result(tx, [unknown])).toBe('incomplete');
      await source(tx, 'slack', 'before', { connector: 'slack', history: true });
      expect(await result(tx, [exported])).toBe('incomplete');
    }));
  it('ignores a successful sink poll even if the destination is later paused', () =>
    inWorkspace(async (tx) => {
      const file = await source(tx, 'csv', 'before');
      const sink = await source(tx, 'generic', 'never', { connector: 'piece:snowflake' });
      await tx.execute(sql`insert into ingest_runs(connection_id,kind,status,finished_at,counts)
        values (${sink},'poll','succeeded',now(),'{"observations":0,"erasedDropped":0,"activityEvents":0}')`);
      expect(await result(tx, [file])).toBe('incomplete');
      await tx.execute(sql`update connections set status='paused' where id=${sink}`);
      await source(tx, 'generic', 'never', { connector: 'piece:s3' });
      const forms = await source(tx, 'generic', 'after', { connector: 'piece:typeform' });
      expect(await result(tx, [forms])).toBe('missed');
      expect(await result(tx, [forms], 'generic')).toBe('missed');
    }));
  it('needs every live connection of a named source, even before its first read', () =>
    inWorkspace(async (tx) => {
      const github = await source(tx, 'github', 'after');
      await source(tx, 'github', 'never');
      expect(await result(tx, [github], 'github')).toBe('incomplete');
    }));
  it('keeps a file-only case incomplete when the first sync failed', () =>
    inWorkspace(async (tx) => {
      const file = await source(tx, 'csv', 'before');
      await source(tx, 'github', 'after');
      await source(tx, 'discourse', 'never', {}, 'error');
      expect(await result(tx, [file])).toBe('incomplete');
    }));
  it.each(['teams', 'slack-workflows', 'tightknit', 'piece:hubspot', 'bigquery'])(
    '%s can neither confirm nor prevent an activity miss',
    (connector) =>
      inWorkspace(async (tx) => {
        const file = await source(tx, 'csv', 'before');
        const other = await source(tx, 'generic', 'after', { connector });
        expect(await result(tx, [file])).toBe('incomplete');
        await tx.execute(sql`update connections set status='error' where id=${other}`);
        await source(tx, 'generic', 'after', { connector: 'piece:typeform' });
        expect(await result(tx, [file], 'generic', 'form_submitted')).toBe('missed');
        expect(await result(tx, [file])).toBe('missed');
      }),
  );
  it('checks failed piece polls for file-only cases but allows delays and walk warnings', () =>
    inWorkspace(async (tx) => {
      const file = await source(tx, 'csv', 'before');
      await source(tx, 'github', 'after');
      const piece = await source(tx, 'generic', 'before', { connector: 'piece:typeform' });
      await tx.execute(sql`insert into piece_store(connection_id,key,value)
        values (${piece},'ocmgr:walkWarning','"optional walk skipped"')`);
      await tx.execute(sql`insert into piece_states(connection_id,enabled,last_error)
        values (${piece},true,'poll failed')`);
      expect(await result(tx, [file])).toBe('incomplete');
      for (const message of [
        PIECE_BUSY_MESSAGE,
        PIECE_RATE_LIMIT_MESSAGE,
        'optional walk skipped',
      ]) {
        await tx.execute(
          sql`update piece_states set last_error=${message} where connection_id=${piece}`,
        );
        expect(await result(tx, [file])).toBe('missed');
      }
    }));
  it('does not count avatar hashing as a live read or a newer Slack import', () =>
    inWorkspace(async (tx) => {
      const github = await source(tx, 'github', 'before');
      const exported = await source(tx, 'slack', 'before', { connector: 'slack-export' });
      await tx.execute(sql`insert into ingest_runs(connection_id,kind,status,finished_at,counts)
        select id,'backfill','succeeded',now(),'{"avatarObservations":1,"avatarHashes":1}'
        from connections where id in (${github},${exported})`);
      expect(await result(tx, [github])).toBe('incomplete');
      expect(await result(tx, [exported], 'slack')).toBe('incomplete');
    }));
  it('judges a team reply only by reads of the question’s connection', () =>
    inWorkspace(async (tx) => {
      const read = await source(tx, 'github', 'after');
      const stale = await source(tx, 'github', 'before');
      for (const id of [read, stale]) await seedIdentity(tx, id);
      const staff = await seedIdentity(tx, read);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      await tx.execute(sql`insert into activity_events(connection_id,identity_id,type,external_id,thread_ref,occurred_at)
        select connection_id,id,'issue',external_id,'github:repo#'||external_id,now()-interval '25 hours'
        from identities where id<>${staff.id}`);
      // A colleague filling in a form attached to the thread is not an answer.
      await tx.execute(sql`insert into activity_events(connection_id,identity_id,type,external_id,thread_ref,occurred_at)
        select connection_id,${staff.id},'form_submitted','staff-form',thread_ref,now()-interval '24 hours'
        from activity_events where connection_id=${read}`);
      await tx.execute(sql`insert into ingest_runs(connection_id,kind,status,finished_at,counts)
        values (${stale},'backfill','succeeded',now(),'{"avatarObservations":1}')`);
      await tx.execute(sql`with plan as (
        insert into outcome_plans(name,request_key,state,definition)
        values ('Answer','answer','active','{"start":"question","goal":"team_reply","hours":24}')
        returning id,revision,definition
      )
      insert into outcome_cases(plan_id,revision,definition,anchor_id,member_id,activity_id,connection_id,started_at,deadline,next_check)
      select p.id,p.revision,p.definition,gen_random_uuid(),i.member_id,a.id,a.connection_id,
        a.occurred_at,a.occurred_at+interval '24 hours',now()
      from activity_events a join identities i on i.id=a.identity_id cross join plan p
      where a.type='issue'`);
      expect(await evaluateOutcomes(tx)).toBe(2);
      const { rows } = await tx.execute(sql`select connection_id,state from outcome_cases`);
      expect(rows).toEqual(
        expect.arrayContaining([
          { connection_id: read, state: 'missed' },
          { connection_id: stale, state: 'incomplete' },
        ]),
      );
    }));
  it('counts an answer to a question when a signup came before it in the thread', () =>
    inWorkspace(async (tx) => {
      const live = await source(tx, 'github', 'after');
      const [signup, asker, helper] = [
        await seedIdentity(tx, live),
        await seedIdentity(tx, live),
        await seedIdentity(tx, live),
      ];
      const add = (identity: string, type: string, hours: number) =>
        tx.execute(sql`insert into activity_events(connection_id,identity_id,type,external_id,thread_ref,occurred_at)
          values (${live},${identity},${type},${randomUUID()},'github:repo#1',now()-make_interval(hours=>${hours}::int))`);
      await add(signup.id, 'registered_for_event', 5);
      await add(asker.id, 'issue', 4);
      await add(helper.id, 'comment', 2);
      await tx.execute(sql`with plan as (
        insert into outcome_plans(name,request_key,state,definition)
        values ('Helps','helps','active','{"start":"first","goal":"reply","hours":24}')
        returning id,revision,definition
      )
      insert into outcome_cases(plan_id,revision,definition,anchor_id,member_id,started_at,deadline,next_check)
      select id,revision,definition,gen_random_uuid(),${helper.memberId},
        now()-interval '3 hours',now()-interval '1 hour',now() from plan`);
      await evaluateOutcomes(tx);
      const { rows } = await tx.execute(sql`select state from outcome_cases`);
      expect(rows).toEqual([{ state: 'met' }]);
    }));
  it('judges a member known only from a file by the live sources they could appear on', () =>
    inWorkspace(async (tx) => {
      const file = await source(tx, 'csv', 'before', { connector: 'csv' });
      expect(await result(tx, [file])).toBe('incomplete');
      await source(tx, 'github', 'after');
      expect(await result(tx, [file])).toBe('missed');
      await source(tx, 'discourse', 'before', {}, 'needs_reauth');
      expect(await result(tx, [file])).toBe('incomplete');
    }));
  it('accepts a newer import when the chosen source only has files', () =>
    inWorkspace(async (tx) => {
      const first = await source(tx, 'csv', 'before', { connector: 'csv' });
      await source(tx, 'github', 'after');
      expect(await result(tx, [first], 'csv')).toBe('incomplete');
      await source(tx, 'csv', 'after', { connector: 'csv' });
      expect(await result(tx, [first], 'csv')).toBe('missed');
    }));
  /** One more successful run, just now. */
  const run = (tx: TenantTx, id: string, kind: string, counts = {}, completed = false) =>
    tx.execute(sql`insert into ingest_runs(connection_id,kind,status,completed_ingest,counts,finished_at)
      values (${id},${kind}::ingest_run_kind,'succeeded',${completed},${JSON.stringify(counts)}::jsonb,now())`);
  it.each([
    ['a page of an unfinished import', 'backfill', { pages: 1 }],
    ['a page of an unfinished poll', 'poll', { pages: 1 }],
    ['a piece poll that stopped part way', 'poll', { partialRead: 1 }],
    ['a replayed delivery', 'webhook', { partialRead: 1 }],
  ])('does not take %s as a full read', (_name, kind, counts) =>
    inWorkspace(async (tx) => {
      const live = await source(tx, 'github', 'before');
      await run(tx, live, kind, counts);
      expect(await result(tx, [live])).toBe('incomplete');
      await run(tx, live, kind, { pages: 1 }, true);
      expect(await result(tx, [live])).toBe('missed');
    }),
  );
  it.each(['webhook', 'push', 'poll'])('takes an ordinary %s as a read', (kind) =>
    inWorkspace(async (tx) => {
      const live = await source(tx, 'generic', 'before', { connector: 'piece:typeform' });
      await run(tx, live, kind, { activityEvents: 0 });
      expect(await result(tx, [live])).toBe('missed');
    }),
  );
  it('requires a file walk to finish even when its run kind is import', () =>
    inWorkspace(async (tx) => {
      const csv = await source(tx, 'csv', 'never', { connector: 'csv' });
      await run(tx, csv, 'import', { pages: 1 });
      expect(await result(tx, [csv], 'csv')).toBe('incomplete');
      await run(tx, csv, 'import', { pages: 1 }, true);
      expect(await result(tx, [csv], 'csv')).toBe('missed');
    }));
  it('rejects a partial read even when the poll completed', () =>
    inWorkspace(async (tx) => {
      const slack = await source(tx, 'slack', 'never', { connector: 'slack', history: true });
      await run(tx, slack, 'poll', { pages: 1, partialRead: 1 }, true);
      expect(await result(tx, [slack])).toBe('incomplete');
    }));
  it('accepts a Common Room migration that took over a week', () =>
    inWorkspace(async (tx) => {
      const file = await source(tx, 'csv', 'never', { connector: 'commonroom' });
      await run(tx, file, 'import');
      await tx.execute(
        sql`update ingest_runs set started_at=now()-interval '8 days' where connection_id=${file}`,
      );
      expect(await result(tx, [file], 'csv')).toBe('missed');
    }));
  it('does not take a replayed CSV delivery as a newer import', () =>
    inWorkspace(async (tx) => {
      const csv = await source(tx, 'csv', 'before', { connector: 'csv' });
      await run(tx, csv, 'import', { partialRead: 1 });
      expect(await result(tx, [csv], 'csv')).toBe('incomplete');
      await run(tx, csv, 'import');
      expect(await result(tx, [csv], 'csv')).toBe('missed');
    }));
  it('waits for deliveries that could hold the return', () =>
    inWorkspace(async (tx) => {
      const live = await source(tx, 'github', 'after');
      const file = await source(tx, 'csv', 'before', { connector: 'csv' });
      const receive = (adapter: string, hours: number) =>
        tx.execute(sql`insert into inbound_events(connection_id,provider_event_id,adapter,verified,received_at)
          values (${live},${randomUUID()},${adapter},true,now()-make_interval(hours => ${hours}::int))`);
      const settle = () => tx.execute(sql`update inbound_events set status='processed'`);
      // Received since the deadline: an ordinary queue, which is never empty for long.
      await receive('connector', 0);
      expect(await result(tx, [live])).toBe('missed');
      await receive('connector', 2);
      expect(await result(tx, [live])).toBe('incomplete');
      expect(await result(tx, [file])).toBe('incomplete');
      await settle();
      expect(await result(tx, [live])).toBe('missed');
      // A poll page held at the usage cap can hold activity from before the deadline.
      await receive('usage-deferred', 0);
      expect(await result(tx, [live])).toBe('incomplete');
      await settle();
      expect(await result(tx, [file])).toBe('missed');
    }));
  it.each(['paused', 'disconnected'])(
    'ignores waiting deliveries on a %s source for a file-only member',
    (status) =>
      inWorkspace(async (tx) => {
        const file = await source(tx, 'csv', 'before', { connector: 'csv' });
        await source(tx, 'github', 'after');
        const stopped = await source(tx, 'discourse', 'never', {}, status);
        await tx.execute(sql`insert into inbound_events(connection_id,provider_event_id,adapter,verified,received_at)
        values (${stopped},'waiting','connector',true,now()-interval '2 hours'),
               (${stopped},'held','usage-deferred',true,now())`);
        expect(await result(tx, [file])).toBe('missed');
      }),
  );
  it('waits for the first verified Slack event before any webhook has run', () =>
    inWorkspace(async (tx) => {
      const github = await source(tx, 'github', 'after');
      const slack = await source(tx, 'slack', 'after', { connector: 'slack' });
      await tx.execute(sql`insert into inbound_events(connection_id,provider_event_id,adapter,verified,received_at)
        values (${slack},'first','connector',true,now()-interval '2 hours')`);
      expect(await result(tx, [slack, github])).toBe('incomplete');
    }));
  it('reads Slack without history only through its events', () =>
    inWorkspace(async (tx) => {
      const github = await source(tx, 'github', 'after');
      const slack = await source(tx, 'slack', 'after', { connector: 'slack' });
      // No history and no events: a member list, which cannot show a return.
      expect(await result(tx, [slack])).toBe('missed');
      expect(await result(tx, [slack, github])).toBe('missed');
      await tx.execute(sql`insert into ingest_runs(connection_id,kind,status,started_at,finished_at)
        values (${slack},'webhook','succeeded',now()-interval '3 hours',now()-interval '3 hours')`);
      expect(await result(tx, [slack])).toBe('incomplete');
      await run(tx, slack, 'webhook');
      expect(await result(tx, [slack])).toBe('missed');
    }));
  it('checks the chosen source when the goal names one', () =>
    inWorkspace(async (tx) => {
      const github = await source(tx, 'github', 'after');
      await source(tx, 'slack', 'before', { connector: 'slack-export' });
      const csv = await source(tx, 'csv', 'before', { connector: 'csv' });
      expect(await result(tx, [github], 'slack')).toBe('incomplete');
      expect(await result(tx, [github], 'csv')).toBe('incomplete');
      await source(tx, 'slack', 'after', { connector: 'slack', history: true });
      expect(await result(tx, [github], 'slack')).toBe('missed');
      await tx.execute(
        sql`update ingest_runs set finished_at=now(),started_at=now() where connection_id=${csv}`,
      );
      expect(await result(tx, [github], 'csv')).toBe('missed');
    }));
});
