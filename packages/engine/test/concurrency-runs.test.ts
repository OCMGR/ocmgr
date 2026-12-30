/**
 * Agents reporting on their runs, owners changing the plan and deciding on
 * requests, and the attention job, all at the same time, in orders a seed
 * decides (packages/db/test/interleave.ts), with some of them stopped partway.
 *
 * `approval-orderings.test.ts` holds the orders that the models call faulty.
 * This one works out from the recorded reports alone which questions somebody
 * still has to answer, and compares that with what an owner sees. A longer
 * search:
 *
 *   CONCURRENCY_SEEDS=1000-1400 pnpm exec vitest run --root packages/engine \
 *     --project '*integration*' test/concurrency-runs.test.ts
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { schema, type TenantTx } from '@ocmgr/db';
import { mcpLiveEventId, mcpTenantId } from '@ocmgr/events';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from '../../db/test/harness.js';
import { Interleaver, seededRandom } from '../../db/test/interleave.js';
import { reportingReference } from '../../events/src/workflow-dispatch.js';
import { projectAttention } from '../src/attention-job.js';
import { createGatewayServer } from '../src/gateway.js';
import { catalogue, decide, propose } from '../src/gateway-requests.js';
import {
  configureReporting,
  listAttention,
  type OperationsAccess,
  operationsAccess,
  reportProgress,
  startRun,
  triage,
} from '../src/index.js';

// The service that a protected connection reaches. Only its list of actions matters here.
vi.mock('../src/gateway-transport.js', async (load) => ({
  ...(await load<typeof import('../src/gateway-transport.js')>()),
  gatewayListTools: async () => ({
    tools: ['send', 'read'].map((name) => ({
      name,
      inputSchema: { type: 'object', properties: { email: { type: 'string' } } },
    })),
  }),
}));

const KINDS = {
  report: 14,
  executor: 6,
  again: 2,
  start: 2,
  plan: 1,
  job: 4,
  review: 2,
  propose: 3,
  decide: 4,
  role: 2,
} as const;
type Kind = keyof typeof KINDS;
const kinds = Object.keys(KINDS) as Kind[];
const STATES = ['running', 'waiting', 'waiting', 'failed', 'completed', 'skipped'] as const;
type StepState = (typeof STATES)[number];
interface Step {
  key: string;
  attempt: number;
  state: StepState;
  reason?: 'approval_required' | 'input_required' | 'timeout';
}
interface Op {
  name: string;
  run: () => Promise<unknown>;
}

/** Decisions and roles, in the order their locks put them in. */
const WATCH = `
  create table decision_log (n bigserial, what text, was jsonb, now jsonb);
  create function note_decision() returns trigger language plpgsql security definer as $$
  begin
    insert into public.decision_log (what, was, now) values
      (tg_table_name, case when tg_op <> 'INSERT' then to_jsonb(old) end, to_jsonb(new));
    return null;
  end $$;
  create trigger note_decision after insert or update on auth_member
    for each row execute function note_decision();
  create trigger note_decision after update on gateway_policy_requests
    for each row execute function note_decision();`;

const asks = (step: Step) =>
  step.state === 'waiting' && /^(approval|input)_required$/.test(step.reason ?? '');

class RunsWorld {
  readonly log: string[] = [];
  readonly problems: string[] = [];
  private agent!: OperationsAccess;
  private second!: OperationsAccess;
  private executorKey = randomUUID();
  private owners: { id: string; name: string }[] = [];
  private readonly sub = `sub_${randomUUID()}`;
  private readonly deliveries: string[] = [];
  private server = '';
  private counter = 0;

  private constructor(
    private readonly t: TestDatabase,
    private readonly i: Interleaver,
    private readonly random: () => number,
    readonly ws: string,
  ) {}

  static async create(t: TestDatabase, i: Interleaver, random: () => number, tag: string) {
    const world = new RunsWorld(t, i, random, await seedWorkspaceWithOrganisation(t.system, tag));
    const { ws, sub } = world;
    const key = randomUUID();
    world.agent = operationsAccess({ type: 'api', id: key }, false, false);
    world.second = operationsAccess({ type: 'api', id: world.executorKey }, false, false);
    for (const [id, scopes] of [
      [key, ['read', 'write']],
      [world.executorKey, []],
    ] as const)
      await t.superuser.query(
        `insert into api_keys (id, workspace_id, name, prefix, secret_hash, scopes, created_by_type)
         values ($1::uuid, $2, 'Test', $1::uuid::text, repeat(replace($1::uuid::text, '-', ''), 2), $3, 'user')`,
        [id, ws, scopes],
      );
    for (const name of ['ada', 'bo']) {
      const id = randomUUID();
      await t.superuser.query(
        `insert into auth_user (id, name, email, email_verified) values ($1, $2, $3, true)`,
        [id, name, `${id}@example.com`],
      );
      await t.superuser.query(
        `insert into auth_member (id, organization_id, user_id, role) values ($1, $2, $3, 'owner')`,
        [randomUUID(), ws, id],
      );
      world.owners.push({ id, name });
    }
    await t.superuser.query(
      `insert into mcp_subscriptions (workspace_id, id, principal, client_id, event_name, arguments, callback_hash, expires_at)
       values ($1, $2, $3, $3, 'member.created', '{}', 'test', now() + interval '1 day')`,
      [ws, sub, world.agent.principal],
    );
    await t.db.tenant(ws, (tx) => world.configure(tx, 'Welcome', true));
    await world.deliver();
    await world.deliver();
    const [ada] = world.owners;
    const server = await t.db.tenant(ws, (tx) =>
      createGatewayServer(
        tx,
        {
          slug: 'vendor',
          display_name: 'Vendor',
          url: 'https://vendor.example/mcp',
          auth_mode: 'none',
        },
        { type: 'user', id: ada?.id ?? '' },
      ),
    );
    world.server = server.id;
    return world;
  }

  /** Another event reaches the agent, under the plan of the moment. */
  private async deliver() {
    const tenant = mcpTenantId(this.ws, this.agent.principal);
    const event = randomUUID();
    const delivery = mcpLiveEventId(this.ws, event, tenant, this.sub);
    await this.t.db.tenant(this.ws, (tx) =>
      reportingReference(tx, tenant, this.sub, event, delivery),
    );
    this.deliveries.push(delivery);
  }

  private configure(tx: TenantTx, name: string, enabled: boolean) {
    const step = (key: string) => ({ key, label: key, optional: false });
    return configureReporting(tx, this.owner(0), {
      id: this.sub,
      enabled,
      plan: {
        name,
        steps: ['invite', 'check', 'post'].map(step),
        executor: { key_id: this.executorKey, steps: ['post'] },
      },
    });
  }
  private owner(n: number) {
    return operationsAccess({ type: 'user', id: this.owners[n]?.id ?? '' }, true, true);
  }
  private pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.random() * from.length)] as T;
  }
  private async rows<T extends object>(text: string, values: unknown[] = [this.ws]): Promise<T[]> {
    return (await this.t.superuser.query<T>(text, values)).rows;
  }
  private in<T>(work: (tx: TenantTx) => Promise<T>) {
    return () => this.i.db.tenant(this.ws, work);
  }
  private async runs() {
    const all = await this.rows<{
      id: string;
      sequence: number;
      last: number;
      handoff: string | null;
      attempts: Record<string, number> | null;
      current: boolean;
    }>(
      `select r.id, r.sequence,
         (select jsonb_object_agg(key, attempt) from (
           select s->>'key' as key, max((s->>'attempt')::int) as attempt from workflow_steps w
           cross join lateral jsonb_array_elements(w.detail->'steps') s
           where w.run_id = r.id group by 1) newest) as attempts,
         d.latest_run = r.id and f.enabled and f.revision = (select max(n.revision)
           from workflow_definitions n where n.subscription_id = f.subscription_id) as current,
         coalesce((select max(s.sequence) from workflow_steps s
           where s.run_id = r.id and s.source = 'executor'), 0)::int as last,
         (select s.id from workflow_steps s where s.run_id = r.id and s.detail->>'handoff' = 'true'
           order by s.sequence desc limit 1) as handoff
       from workflow_runs r join workflow_dispatches d on d.id = r.dispatch_id
       join workflow_definitions f on f.id = d.definition_id
       where r.workspace_id = $1 and r.state in ('running', 'waiting')
       order by r.created_at, r.id`,
    );
    // An agent seldom goes on with a run that was replaced.
    const current = all.filter((run) => run.current);
    return this.random() < 0.9 ? current : all;
  }
  /** Mostly the attempt that is under way, sometimes the next, or an old one late. */
  private step(key: string, now = 1): Step {
    const turn = this.random();
    const state = this.pick(STATES);
    return {
      key,
      attempt: Math.max(1, turn < 0.65 ? now : turn < 0.85 ? now + 1 : now - 1),
      state,
      ...(state === 'waiting'
        ? { reason: this.pick(['approval_required', 'input_required', 'timeout'] as const) }
        : {}),
    };
  }

  async ops(count: number, first: Kind): Promise<Op[]> {
    const bag = kinds.flatMap((kind) => Array.from({ length: KINDS[kind] }, () => kind));
    const made = [await this.op(first)];
    while (made.length < count) made.push(await this.op(this.pick(bag)));
    return made;
  }

  private async op(kind: Kind): Promise<Op> {
    const show = (steps: Step[]) =>
      steps.map((s) => `${s.key}#${s.attempt} ${s.reason ?? s.state}`).join(', ');
    switch (kind) {
      case 'start': {
        const events = await this.rows<{ delivery: string; id: string | null }>(
          `select d.transport_id as delivery, d.latest_run as id from workflow_dispatches d
           join workflow_definitions f on f.id = d.definition_id
           where d.workspace_id = $1 and f.enabled and f.revision = (select max(n.revision)
             from workflow_definitions n where n.subscription_id = f.subscription_id)
           order by d.created_at, d.id`,
        );
        if (events.length < 2 && this.random() < 0.8) {
          await this.deliver();
          return this.op('start');
        }
        const event = this.pick(events);
        if (!event) return this.op('plan');
        const n = this.deliveries.indexOf(event.delivery);
        this.counter += 1;
        const key = `execution-${this.counter}`;
        return {
          name: `start ${key} of event ${n}`,
          run: this.in((tx) =>
            startRun(tx, this.agent, {
              delivery: event.delivery,
              subscription: this.sub,
              execution_key: key,
              ...(event.id ? { previous_run: event.id } : {}),
            }),
          ),
        };
      }
      case 'report':
      case 'again': {
        const live = await this.runs();
        if (!live.length) return this.op('start');
        const run = this.pick(live);
        const steps = ['invite', 'check']
          .filter(() => this.random() < 0.6)
          .map((k) => this.step(k, run.attempts?.[k]));
        const ending = this.random() < 0.2;
        const state = ending
          ? this.pick(['completed', 'failed', 'skipped'] as const)
          : this.pick(['running', 'waiting'] as const);
        // A run mostly fails because a step did, sometimes one it reports late.
        const [blamed] = steps;
        if (state === 'failed' && blamed && this.random() < 0.7) {
          delete blamed.reason;
          Object.assign(blamed, {
            state: 'failed',
            attempt: Math.max(1, (run.attempts?.[blamed.key] ?? 1) - (this.random() < 0.5 ? 1 : 0)),
          });
        }
        this.counter += 1;
        const report = {
          run_id: run.id,
          update_id: `update-${this.counter}`,
          sequence: run.sequence + 1 + Math.floor(this.random() * 2),
          state,
          steps,
          ...(!ending && this.random() < 0.4 ? { request_handoff: true } : {}),
        };
        const send = this.in((tx) => reportProgress(tx, this.agent, report));
        return {
          name: `${kind} ${run.id.slice(-4)} ${report.sequence} ${state}: ${show(steps)}`,
          // `again`: the answer was lost, so the agent sends the same report twice.
          run:
            kind === 'report'
              ? send
              : async () => {
                  const both = await Promise.allSettled([send(), send()]);
                  for (const one of both) if (one.status === 'rejected') throw one.reason;
                },
        };
      }
      case 'executor': {
        const run = this.pick((await this.runs()).filter((r) => r.handoff));
        if (!run) return this.op('report');
        const steps = [{ ...this.step('post'), attempt: 1 }];
        this.counter += 1;
        const report = {
          run_id: run.id,
          handoff_id: run.handoff ?? '',
          update_id: `update-${this.counter}`,
          sequence: run.last + 1 + Math.floor(this.random() * 2),
          state: 'running' as const,
          steps,
        };
        return {
          name: `executor ${run.id.slice(-4)} ${report.sequence}: ${show(steps)}`,
          run: this.in((tx) => reportProgress(tx, this.second, report)),
        };
      }
      case 'plan': {
        this.counter += 1;
        const [now] = await this.rows<{ enabled: boolean }>(
          `select enabled from workflow_definitions where workspace_id = $1
           order by revision desc limit 1`,
        );
        const enabled = now?.enabled ? this.random() < 0.85 : true;
        const name = `Welcome ${this.counter}`;
        return {
          name: `plan ${enabled ? name : 'off'}`,
          run: this.in((tx) => this.configure(tx, name, enabled)),
        };
      }
      case 'job':
        return { name: 'job attention', run: this.in((tx) => projectAttention(tx)) };
      case 'review': {
        const issues = await this.rows<{ id: string; version: number; closed: boolean }>(
          `select id, version, closed_at is not null as closed from attention_items
           where workspace_id = $1 and kind = 'issue' order by created_at, id`,
        );
        if (!issues.length) return this.op('report');
        const issue = this.pick(issues);
        const action = issue.closed ? ('reopen' as const) : ('resolve' as const);
        this.counter += 1;
        return {
          name: `review ${issue.id.slice(-4)} ${action}`,
          run: this.in((tx) =>
            triage(tx, this.owner(0), {
              id: issue.id,
              version: issue.version,
              key: `triage-${this.counter}`,
              action,
              comment: 'Seen',
            }),
          ),
        };
      }
      case 'propose': {
        const list = await catalogue(this.t.db, this.ws, this.server);
        const action = this.pick(list.actions);
        return {
          name: `propose ${action.tool}`,
          run: () =>
            propose(this.i.db, this.ws, this.agent, {
              id: this.server,
              revision: list.revision,
              reason: 'setup',
              rules: [{ tool: action.tool, fingerprint: action.fingerprint, inputs: {} }],
            }),
        };
      }
      case 'decide': {
        const requests = await this.rows<{ id: string; digest: string }>(
          `select id, digest from gateway_policy_requests
           where workspace_id = $1 and state = 'pending' order by created_at, id`,
        );
        if (!requests.length) return this.op('propose');
        const request = this.pick(requests);
        const by = this.random() < 0.5 ? 0 : 1;
        const decision = this.random() < 0.7 ? ('approved' as const) : ('declined' as const);
        return {
          name: `decide ${request.id.slice(-4)} ${decision} by ${this.owners[by]?.name}`,
          run: () =>
            decide(
              this.i.db,
              this.ws,
              this.owner(by),
              { type: 'user', id: this.owners[by]?.id ?? '' },
              { ...request, decision },
            ),
        };
      }
      case 'role': {
        const role = this.random() < 0.6 ? 'member' : 'owner';
        const bo = this.owners[1];
        return {
          name: `role bo becomes ${role}`,
          run: this.in(async (tx) => {
            // As the app does it: under the workspace's own lock.
            await tx.execute('reset role');
            await tx
              .select({ id: schema.authOrganization.id })
              .from(schema.authOrganization)
              .where(eq(schema.authOrganization.id, this.ws))
              .for('update');
            await tx
              .update(schema.authMember)
              .set({ role })
              .where(eq(schema.authMember.userId, bo?.id ?? ''));
          }),
        };
      }
    }
  }

  note(ops: Op[], results: PromiseSettledResult<unknown>[], crashed: boolean[]) {
    ops.forEach((op, n) => {
      const result = results[n];
      const error = result?.status === 'rejected' ? (result.reason as Error) : undefined;
      const refused = /RefusedError|EngineError/.test(error?.name ?? '');
      this.log.push(
        `${op.name}: ${crashed[n] ? 'stopped' : error ? `refused ${error.name} ${error.message.slice(0, 100)}` : 'done'}`,
      );
      if (error && !crashed[n] && !refused)
        this.problems.push(
          `RN-7 ${op.name.split(' ')[0]} failed: ${String((error.cause as Error)?.message ?? error.message).slice(0, 200)}`,
        );
    });
  }

  async check() {
    const bad = (rule: string) => this.problems.push(rule);
    // The end of a run closes its questions by itself; the rest can wait for the job.
    for (const { operation } of await this.rows<{ operation: string }>(
      `select o.operation from issue_occurrences o join workflow_runs r on r.id = o.run_id
       where o.workspace_id = $1 and o.state = 'open' and o.operation like '%:request'
         and r.state not in ('running', 'waiting')`,
    ))
      bad(`RN-2 a run that ended still asks: ${operation}`);
    await this.t.db.tenant(this.ws, (tx) => projectAttention(tx));

    // Which questions are open, from the reports that were recorded.
    const reports = await this.rows<{
      run: string;
      dispatch: string;
      source: string;
      detail: { state: string; steps: Step[] };
      live: boolean;
    }>(
      `select s.run_id as run, r.dispatch_id as dispatch, s.source, s.detail,
         d.latest_run = r.id and r.state in ('running', 'waiting') and f.revision =
           (select max(n.revision) from workflow_definitions n where n.workspace_id = f.workspace_id
             and n.subscription_id = f.subscription_id) as live
       from workflow_steps s join workflow_runs r on r.id = s.run_id
       join workflow_dispatches d on d.id = r.dispatch_id
       join workflow_definitions f on f.id = d.definition_id
       where s.workspace_id = $1 order by r.created_at, r.id, s.sequence`,
    );
    const open = new Set<string>();
    const asked = new Map<string, string | undefined>();
    const failed = new Set<string>();
    // A late report of an attempt that a newer one replaced decides nothing.
    const newest = new Map<string, number>();
    const drop = (from: Set<string>, gone: (parts: string[]) => boolean) => {
      for (const operation of [...from]) if (gone(operation.split(' '))) from.delete(operation);
    };
    for (const { run, dispatch, source, detail, live } of reports) {
      const steps = detail.steps.filter((s) => s.attempt >= (newest.get(run + s.key) ?? 0));
      for (const s of steps) newest.set(run + s.key, s.attempt);
      const ended = !['running', 'waiting'].includes(detail.state);
      for (const s of steps) {
        const operation = `${run}:${s.key}:${source === 'executor' ? source : s.attempt}`;
        drop(open, ([, of, key]) => of === run && key === s.key);
        if (asks(s) && live) {
          open.add(`${operation}:request ${run} ${s.key}`);
          asked.set(`${operation}:request`, s.reason);
        }
        if (s.state === 'completed' || s.state === 'skipped')
          drop(
            failed,
            ([, of, key, event]) =>
              key === s.key && (source === 'executor' ? of === run : event === dispatch),
          );
        if (s.state === 'failed') failed.add(`${operation}:failure ${run} ${s.key} ${dispatch}`);
      }
      if (source !== 'executor' && ended) drop(open, ([, of]) => of === run);
      if (detail.state === 'completed' || detail.state === 'skipped')
        drop(failed, ([, , key, event]) => key === '*' && event === dispatch);
      if (detail.state === 'failed' && !steps.some((s) => s.state === 'failed'))
        failed.add(`${run}:failed ${run} * ${dispatch}`);
    }
    const occurrences = await this.rows<{
      operation: string;
      state: string;
      kind: string;
      reason: string;
      closed: boolean;
      reopened: boolean;
    }>(
      `select o.operation, o.state, i.kind, i.reason, i.closed_at is not null as closed,
         exists (select from attention_activity a where a.item_id = i.id
           and a.action = 'reopen') as reopened
       from issue_occurrences o join attention_items i on i.id = o.item_id
       where o.workspace_id = $1 and i.source = 'workflow'`,
    );
    const shown = new Set(
      occurrences
        .filter((o) => o.kind === 'request' && o.state === 'open' && !o.closed)
        .map((o) => o.operation),
    );
    const questions = new Set([...open].map((entry) => entry.split(' ')[0] as string));
    for (const operation of questions)
      if (!shown.has(operation)) bad(`RN-1 a run waits for an answer nobody sees: ${operation}`);
    for (const operation of shown)
      if (!questions.has(operation)) bad(`RN-2 a question that no run waits for: ${operation}`);
    for (const o of occurrences)
      if (questions.has(o.operation) && o.reason !== asked.get(o.operation))
        bad(`RN-1 a run asks ${asked.get(o.operation)} and is shown as ${o.reason}`);
    // An owner's own list says the same.
    const list = await this.t.db.tenant(this.ws, (tx) =>
      listAttention(tx, this.owner(0), { state: 'active', kind: 'request', limit: 40 }),
    );
    const listed = list.items.filter((item) => item.source === 'workflow');
    if (listed.length !== questions.size || listed.some((item) => item.state !== 'needs_input'))
      bad(`RN-1 the owner's list shows ${listed.length} questions, not ${questions.size}`);

    // A failure stays until the step succeeds, or a person has looked at it.
    const known = new Map(occurrences.map((o) => [o.operation, o]));
    for (const entry of failed) {
      const operation = entry.split(' ')[0] as string;
      const seen = known.get(operation);
      if (!seen || seen.state === 'recovered') bad(`RN-3 a failure that nobody sees: ${operation}`);
    }
    const failures = new Set([...failed].map((entry) => entry.split(' ')[0]));
    for (const o of occurrences)
      if (o.kind === 'issue' && o.state === 'open' && !o.reopened && !failures.has(o.operation))
        bad(`RN-3 a failure is still shown after the step succeeded: ${o.operation}`);
    for (const item of await this.rows<{ id: string; impact: number; n: number; closed: boolean }>(
      `select i.id, i.impact, i.closed_at is not null as closed,
         (select count(*)::int from issue_occurrences o where o.item_id = i.id and o.state = 'open') as n
       from attention_items i where i.workspace_id = $1`,
    ))
      if (item.impact !== item.n || item.closed !== (item.n === 0))
        bad(`RN-4 an item counts ${item.impact} and has ${item.n} open (closed: ${item.closed})`);

    // Requests for access.
    const requests = await this.rows<{ id: string; state: string; shown: string | null }>(
      `select r.id, r.state, (select i.state from issue_occurrences o
           join attention_items i on i.id = o.item_id where o.operation = r.id::text) as shown
       from gateway_policy_requests r where r.workspace_id = $1`,
    );
    for (const r of requests)
      if (r.shown !== (r.state === 'pending' ? 'needs_input' : r.state))
        bad(`RN-5 a request for access is ${r.state} and shown as ${r.shown}`);
    const entries = await this.rows<{
      what: string;
      was: Record<string, unknown> | null;
      now: Record<string, unknown>;
    }>(
      `select what, was, now from decision_log where now->>'workspace_id' = $1
         or now->>'organization_id' = $1 order by n`,
    );
    const roles = new Map<string, unknown>();
    let tools: string[] = [];
    let approved = -1;
    for (const { what, was, now } of entries) {
      if (what === 'auth_member') roles.set(`user:${now.user_id}`, now.role);
      else if (was?.state !== now.state && /^(approved|declined)$/.test(String(now.state))) {
        if (was?.state !== 'pending') bad(`RN-6 a request was ${was?.state}, then ${now.state}`);
        if (roles.get(String(now.decided_by)) !== 'owner')
          bad(`RN-6 a request was ${now.state} by somebody who is no owner`);
        if (now.state === 'approved') {
          tools = (now.proposal as { rules: { tool: string }[] }).rules.map((r) => r.tool);
          // Written for a connection that an earlier approval has changed since.
          if (Number(now.revision) <= approved) bad('RN-6 an outdated request was approved');
          approved = Number(now.revision);
        }
      }
    }
    const [server] = await this.rows<{ tools: string[] | null }>(
      `select policy->'tools' as tools from gateway_servers where workspace_id = $1`,
    );
    if (String(server?.tools ?? []) !== String(tools))
      bad(`RN-6 the connection allows ${server?.tools}, and the last approval was for ${tools}`);
  }
}

const range = process.env.CONCURRENCY_SEEDS?.split('-').map(Number);
const SEEDS = Array.from(
  { length: range ? (range[1] ?? (range[0] as number)) - (range[0] as number) + 1 : 100 },
  (_, n) => (range?.[0] ?? 1) + n,
);
const LIMIT_MS = Number(process.env.CONCURRENCY_SECONDS ?? 120) * 1000;

describe.skipIf(databaseUrl() === null)('runs and approvals in every order', () => {
  let t: TestDatabase;
  let i: Interleaver;
  beforeAll(async () => {
    t = await freshDatabase();
    i = new Interleaver(t.url, t.superuser);
    await t.superuser.query(WATCH);
  });
  afterAll(async () => {
    await i?.close();
    await t?.close();
  });

  it('keeps every rule', async () => {
    const started = Date.now();
    const failures: unknown[] = [];
    const ended = new Map<string, number>();
    let ran = 0;
    for (const seed of SEEDS) {
      if (Date.now() - started > LIMIT_MS) break;
      ran += 1;
      const random = seededRandom(seed);
      const world = await RunsWorld.create(t, i, random, `Runs ${seed} ${randomUUID()}`);
      const bursts = 5 + Math.floor(random() * 6);
      for (let burst = 0; burst < bursts && !world.problems.length; burst++) {
        const ops = await world.ops(
          2 + Math.floor(random() * 3),
          burst === 0
            ? 'start'
            : burst % 2
              ? 'report'
              : (kinds[(seed + burst) % kinds.length] as Kind),
        );
        world.log.push(`-- together: ${ops.map((op) => op.name).join(' | ')}`);
        const { results, crashed, trace } = await i.run(
          ops.map((op) => op.run),
          {
            seed: seed * 31 + burst,
            ...(random() < 0.2
              ? {
                  crash: {
                    op: Math.floor(random() * ops.length),
                    statement: Math.floor(random() * 30),
                    when: random() < 0.5 ? 'before' : 'after',
                  },
                }
              : {}),
          },
        );
        if (process.env.CONCURRENCY_TRACE) world.log.push(...trace.map((line) => `     ${line}`));
        world.note(ops, results, crashed);
        if (random() < 0.6 || burst === bursts - 1) await world.check();
      }
      for (const line of world.log) {
        const [, kind, how] = /^(\w+) .*: (\w+)[^:]*$/.exec(line) ?? [];
        if (kind && kind in KINDS)
          ended.set(`${kind}: ${how}`, (ended.get(`${kind}: ${how}`) ?? 0) + 1);
      }
      if (world.problems.length) {
        const failure = { seed, problems: world.problems.slice(0, 6), log: world.log };
        failures.push(failure);
        if (process.env.CONCURRENCY_OUT)
          appendFileSync(process.env.CONCURRENCY_OUT, `${JSON.stringify(failure)}\n`);
      }
    }
    process.stdout.write(
      `${ran} seeds, ${failures.length} with a fault, ${Math.round((Date.now() - started) / 1000)} s; ${[
        ...ended,
      ]
        .sort()
        .map(([k, n]) => `${k} ${n}`)
        .join(', ')}\n`,
    );
    expect(failures).toEqual([]);
  }, 900_000);
});
