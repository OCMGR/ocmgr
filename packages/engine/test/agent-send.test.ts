import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  createApiKey,
  lockWorkspace as lockGraph,
  revokeApiKey,
  schema,
  type TenantTx,
} from '@ocmgr/db';
import {
  createRoutine,
  type EventsClient,
  enableRoutine,
  mcpSentContext,
  mcpTenantId,
  OutpostNotConfiguredError,
  OutpostPublishError,
  type PublishInput,
  pruneAgentMemberSends,
  retryRoutine,
  setEventsIncludePersonalData,
} from '@ocmgr/events';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq, sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { setAgentPrivacyMode } from '../src/agent-privacy.js';
import { AGENT_SEND_COOLDOWN_SECONDS, sendMemberToAgent } from '../src/agent-send.js';
import { pruneOperations } from '../src/attention-job.js';
import { AgentSendCooldownError, classifyError, MemberErasedError } from '../src/errors.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { unmergeLink } from '../src/unmerge.js';
import { legacySplitAnchor } from './legacy-split.js';

const url = 'https://api.anthropic.com/v1/claude_code/routines/trig_AGENT/fire';
const token = 'agent-send-token-marker';
const session = 'https://claude.ai/code/session_AGENT';

describe.skipIf(databaseUrl() === null)('sending one member to a Claude routine', () => {
  let t: TestDatabase;
  let ws: string;
  let source: string;
  const run = <T>(fn: Parameters<TestDatabase['db']['tenant']>[1]) =>
    t.db.tenant(ws, fn) as Promise<T>;
  let status = 200;
  const sent: { url: string; text: string; auth: string }[] = [];
  const transport: typeof fetch = async (target, init) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: String(target),
      text: JSON.parse(String(init?.body)).text,
      auth: headers.get('authorization') ?? '',
    });
    return new Response(JSON.stringify({ claude_code_session_url: session }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 9).toString('base64')}`);
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    source = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  const routine = async (instructions = 'Research new members.', workspace = ws) =>
    (
      await t.db.tenant(workspace, (tx) =>
        createRoutine(
          tx,
          {
            type: 'claude_routine',
            topics: ['member.created'],
            config: { url, instructions },
            credentials: { token },
          },
          { type: 'user' },
        ),
      )
    ).destination.id;
  const member = async (externalId: string) =>
    (await t.db.tenant(ws, (tx) => seedIdentity(tx, source, { externalId }))).memberId;
  const clock = (at: Date) => () => at;

  it('fires the routine once, with the note but never storing it, and returns the run', async () => {
    const destinationId = await routine();
    const memberId = await member('agent-happy');
    sent.length = 0;
    const result = await sendMemberToAgent(
      { memberId, destinationId, note: 'look at ada@example.com\u0007 and reply' },
      { run, actor: { type: 'user', id: 'u-1' }, fetch: transport },
    );
    expect(result).toMatchObject({ memberId, destinationId, sent: true, sessionUrl: session });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(url);
    expect(sent[0]?.auth).toBe(`Bearer ${token}`);
    const text = sent[0]?.text ?? '';
    expect(text.split('\n')[0]).toBe('Research new members.');
    expect(text).toContain('A teammate sent you one community member');
    expect(text).toContain(`member_id: ${memberId}`);
    expect(text).toContain('Their note: look at [address omitted] and reply');
    expect(text).not.toContain('@');
    // Names only with the workspace's personal-data switch, which is off here.
    expect(text).not.toContain('Who:');

    const [row] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.routineDeliveries)
        .where(eq(schema.routineDeliveries.id, result.attemptId ?? '')),
    );
    expect(row).toMatchObject({ memberId, status: 'success', sessionUrl: session, manual: true });
    const [audit] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'destination.member_sent')),
    );
    expect(audit?.subjects).toMatchObject({ memberId, destinationId });
    expect(audit?.actorId).toBe('u-1');
    expect(JSON.stringify(audit)).not.toContain('reply');

    // The note was never written down, so the delivery log cannot resend it.
    await expect(
      t.db.tenant(ws, (tx) =>
        retryRoutine(tx, destinationId, row?.eventId ?? '', { type: 'user' }),
      ),
    ).rejects.toThrow(/sent by hand/);
  });

  it('holds one send per member per routine per minute, and a 429 spends it', async () => {
    const destinationId = await routine();
    const memberId = await member('agent-cooldown');
    const start = new Date();
    status = 429;
    const throttled = await sendMemberToAgent(
      { memberId, destinationId },
      { run, now: clock(start), fetch: transport },
    );
    expect(throttled.sent).toBe(false);
    expect(throttled.reason).toMatch(/http_429/);
    status = 200;
    const refusal = await sendMemberToAgent(
      { memberId, destinationId },
      { run, now: clock(new Date(start.getTime() + 10_000)), fetch: transport },
    ).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(AgentSendCooldownError);
    expect(classifyError(refusal).code).toBe('CONFLICT');
    expect((refusal as AgentSendCooldownError).retryAfterSeconds).toBe(
      AGENT_SEND_COOLDOWN_SECONDS - 10,
    );
    // Another member, or the same member a minute later, is not held.
    await expect(
      sendMemberToAgent(
        { memberId: await member('agent-cooldown-other'), destinationId },
        { run, now: clock(new Date(start.getTime() + 10_000)), fetch: transport },
      ),
    ).resolves.toMatchObject({ sent: true });
    await expect(
      sendMemberToAgent(
        { memberId, destinationId },
        { run, now: clock(new Date(start.getTime() + 61_000)), fetch: transport },
      ),
    ).resolves.toMatchObject({ sent: true });
  });

  it('keeps the minute across a merge: a send for one id holds the member it merged into', async () => {
    const destinationId = await routine();
    const absorbed = await member('agent-cooldown-merge-a');
    // More activity, so this member survives and the absorbed id's send is the one held.
    const holder = (
      await t.db.tenant(ws, (tx) =>
        seedIdentity(tx, source, { externalId: 'agent-cooldown-merge-b', activity: 2 }),
      )
    ).memberId;
    const start = new Date();
    await expect(
      sendMemberToAgent(
        { memberId: absorbed, destinationId },
        { run, now: clock(start), fetch: transport },
      ),
    ).resolves.toMatchObject({ sent: true });
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: holder, otherMemberId: absorbed, reason: 'same person' }),
    );
    expect(merged.memberId).toBe(holder);
    for (const memberId of [merged.memberId, absorbed]) {
      const refusal = await sendMemberToAgent(
        { memberId, destinationId },
        { run, now: clock(new Date(start.getTime() + 15_000)), fetch: transport },
      ).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(AgentSendCooldownError);
      expect((refusal as AgentSendCooldownError).retryAfterSeconds).toBe(
        AGENT_SEND_COOLDOWN_SECONDS - 15,
      );
    }
  });

  it('gives the minute back when Claude refuses for a reason somebody can fix', async () => {
    const destinationId = await routine();
    const memberId = await member('agent-401');
    status = 401;
    const refused = await sendMemberToAgent({ memberId, destinationId }, { run, fetch: transport });
    expect(refused.sent).toBe(false);
    expect(refused.reason).toMatch(/Token rejected/);
    status = 200;
    await expect(
      sendMemberToAgent({ memberId, destinationId }, { run, fetch: transport }),
    ).resolves.toMatchObject({ sent: true });
  });

  it('refuses an erased member and a disabled routine before anything is sent', async () => {
    const destinationId = await routine();
    const erased = await member('agent-erased');
    await redactMember(t.db, ws, { memberId: erased, reason: 'erasure request' });
    sent.length = 0;
    await expect(
      sendMemberToAgent({ memberId: erased, destinationId }, { run, fetch: transport }),
    ).rejects.toBeInstanceOf(MemberErasedError);

    const disabled = await routine();
    await t.db.tenant(ws, (tx) => enableRoutine(tx, disabled, false, { type: 'user' }));
    await expect(
      sendMemberToAgent(
        { memberId: await member('agent-disabled'), destinationId: disabled },
        { run, fetch: transport },
      ),
    ).rejects.toThrow(/disabled/);
    expect(sent).toEqual([]);
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.routineDeliveries)
        .where(
          and(
            eq(schema.routineDeliveries.destinationId, disabled),
            eq(schema.routineDeliveries.status, 'sending'),
          ),
        ),
    );
    expect(rows).toEqual([]);
  });

  it('starts one run when two sends of one member race', async () => {
    const destinationId = await routine();
    const memberId = await member('agent-race');
    status = 200;
    sent.length = 0;
    const results = await Promise.allSettled([
      sendMemberToAgent({ memberId, destinationId }, { run, fetch: transport }),
      sendMemberToAgent({ memberId, destinationId }, { run, fetch: transport }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected');
    expect((refused as PromiseRejectedResult).reason).toBeInstanceOf(AgentSendCooldownError);
    expect(sent).toHaveLength(1);
  });

  async function queueSend(holder: TenantTx, memberId: string, destinationId: string) {
    const pid = async (tx: TenantTx) =>
      (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid;
    const holderPid = await pid(holder);
    let senderPid: number | undefined;
    const send = sendMemberToAgent(
      { memberId, destinationId },
      {
        run: (fn) =>
          t.db.tenant(ws, async (tx) => {
            senderPid = await pid(tx);
            return fn(tx);
          }),
        actor: { type: 'user', id: 'u-1' },
        fetch: transport,
      },
    );
    await vi.waitFor(
      async () => {
        const { rows } = await t.superuser.query(
          'select $1::int = any(pg_blocking_pids($2::int)) as blocked',
          [holderPid, senderPid],
        );
        expect(rows[0]?.blocked).toBe(true);
      },
      { timeout: 5000, interval: 10 },
    );
    return { send };
  }

  it('takes the vault before the graph, so a holder of both in that order cannot deadlock it', async () => {
    const destinationId = await routine();
    const memberId = await member('agent-lock-order');
    sent.length = 0;
    // What every vault-backed flow does. A send holding the graph while it waits for
    // the vault closes a cycle here, and Postgres kills one side with 40P01.
    const { send } = await t.db.tenant(ws, async (tx) => {
      await lockVault(tx);
      const queued = await queueSend(tx, memberId, destinationId);
      await lockGraph(tx);
      return queued;
    });
    expect(await send).toMatchObject({ memberId, sent: true });
    expect(sent).toHaveLength(1);
  });

  it('dates a send that waited for the graph after the wait, so a merge in between owns it', async () => {
    const destinationId = await routine();
    const memberId = await member('agent-stamp-after-fence');
    const { send, released } = await t.db.tenant(ws, async (tx) => {
      await lockGraph(tx);
      const queued = await queueSend(tx, memberId, destinationId);
      // What a merge holding the fence would stamp its new ownership with.
      const { rows } = await tx.execute<{ at: string }>(sql`select clock_timestamp() as at`);
      return { ...queued, released: new Date(rows[0]?.at ?? 0) };
    });
    const result = await send;
    expect(result).toMatchObject({ memberId, sent: true });
    const [row] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ at: schema.routineDeliveries.createdAt })
        .from(schema.routineDeliveries)
        .where(eq(schema.routineDeliveries.id, result?.attemptId ?? '')),
    );
    expect(row?.at.getTime()).toBeGreaterThanOrEqual(released.getTime());
  });
  it('cannot reach another workspace’s routine', async () => {
    const other = await seedWorkspace(t.system);
    const foreign = (
      await t.db.tenant(other, (tx) =>
        createRoutine(
          tx,
          {
            type: 'claude_routine',
            topics: ['member.created'],
            config: { url },
            credentials: { token },
          },
          { type: 'user' },
        ),
      )
    ).destination.id;
    sent.length = 0;
    const refusal = await sendMemberToAgent(
      { memberId: await member('agent-foreign'), destinationId: foreign },
      { run, fetch: transport },
    ).catch((error: unknown) => error);
    expect(classifyError(refusal).code).toBe('NOT_FOUND');
    expect(sent).toEqual([]);
  });

  it('replays an idempotent send without firing again, and keeps the note nowhere', async () => {
    const destinationId = await routine();
    const memberId = await member('agent-replay');
    const note = 'secret-note-marker-7f3a';
    status = 200;
    sent.length = 0;
    const call = () =>
      sendMemberToAgent(
        { memberId, destinationId, note, idempotency_key: 'replay-key' },
        { run, actor: { type: 'user', id: 'u-replay' }, fetch: transport },
      );
    const first = await call();
    const second = await call();
    expect(first.sent).toBe(true);
    expect(second).toMatchObject({ replayed: true, attemptId: first.attemptId });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain(note);
    const kept = await t.db.tenant(ws, async (tx) => [
      await tx.select().from(schema.toolIdempotency),
      await tx.select().from(schema.routineDeliveries),
      await tx.select().from(schema.auditEvents),
    ]);
    const serialized = JSON.stringify(kept);
    expect(serialized).not.toContain(note);
    // Not even its hash: the receipt records only that there was a note.
    expect(serialized).not.toContain(createHash('sha256').update(note).digest('hex'));
  });

  it('withholds a routine member name in pseudonymous even with personal events enabled', async () => {
    status = 200;
    const memberId = await member('agent-private');
    const destinationId = await routine();
    await t.db.tenant(ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      await setAgentPrivacyMode(tx, 'pseudonymous');
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId, attrs: { name: 'Ada Private' } })
        .onConflictDoUpdate({
          target: [schema.memberProfiles.workspaceId, schema.memberProfiles.memberId],
          set: { attrs: { name: 'Ada Private' } },
        });
    });
    try {
      const result = await sendMemberToAgent(
        { memberId, destinationId, note: 'Ada Private uses agent-private' },
        { run, fetch: transport },
      );
      expect(result.sent).toBe(true);
      expect(sent.at(-1)?.text).toContain(`{{datum:${memberId}}}`);
      expect(sent.at(-1)?.text).not.toMatch(/Ada Private|agent-private/);
    } finally {
      await t.db.tenant(ws, async (tx) => {
        await setAgentPrivacyMode(tx, 'standard');
        await setEventsIncludePersonalData(tx, false);
      });
    }
  });
  it('names the member only when the workspace includes personal data in events', async () => {
    const destinationId = await routine();
    const memberId = await member('agent-named');
    await t.db.tenant(ws, async (tx) => {
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId, attrs: { name: 'Ada Lovelace' } })
        .onConflictDoUpdate({
          target: [schema.memberProfiles.workspaceId, schema.memberProfiles.memberId],
          set: { attrs: { name: 'Ada Lovelace' } },
        });
      await setEventsIncludePersonalData(tx, true);
    });
    status = 200;
    sent.length = 0;
    try {
      await sendMemberToAgent({ memberId, destinationId }, { run, fetch: transport });
    } finally {
      await t.db.tenant(ws, (tx) => setEventsIncludePersonalData(tx, false));
    }
    expect(sent[0]?.text).toContain('Who: Ada Lovelace');
  });

  it('refuses anything that is not a Claude routine', async () => {
    await expect(
      sendMemberToAgent(
        { memberId: await member('agent-webhook'), destinationId: 'des_webhook' },
        { run, fetch: transport },
      ),
    ).rejects.toThrow(/Claude routine/);
  });

  it('erases the workflow history of a member’s hand sends with the member', async () => {
    const destinationId = await routine('Report on this member.');
    const memberId = await member('agent-routine-history');
    const other = await member('agent-routine-kept');
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.workflowDefinitions).values({
        principal: 'routine',
        subscriptionId: destinationId,
        revision: 1,
        enabled: true,
      }),
    );
    const dispatchFor = async (subject: string) => {
      const sent = await sendMemberToAgent(
        { memberId: subject, destinationId },
        { run, actor: { type: 'user', id: 'u-1' }, fetch: transport },
      );
      expect(sent.sent).toBe(true);
      const { rows } = await t.superuser.query<{ id: string }>(
        `select d.id from workflow_dispatches d
         join routine_deliveries r on r.workspace_id = d.workspace_id and r.event_id = d.event_key
         where d.workspace_id = $1 and d.tenant = 'routine' and r.id = $2`,
        [ws, sent.attemptId],
      );
      expect(rows).toHaveLength(1);
      const dispatchId = rows[0]?.id as string;
      const runId = crypto.randomUUID();
      await t.db.tenant(ws, async (tx) => {
        await tx
          .insert(schema.workflowRuns)
          .values({ id: runId, dispatchId, executionKey: 'first', principal: 'routine' });
        await tx
          .insert(schema.workflowSteps)
          .values({ runId, source: 'agent', updateId: 'first', sequence: 1, digest: 'test' });
      });
      return { dispatchId, runId };
    };
    const erased = await dispatchFor(memberId);
    const kept = await dispatchFor(other);
    const history = (ids: { dispatchId: string; runId: string }) =>
      t.db.tenant(ws, async (tx) => {
        const { rows } = await tx.execute(sql`
          select exists(select 1 from workflow_dispatches where id = ${ids.dispatchId}) as dispatch,
                 exists(select 1 from workflow_runs where id = ${ids.runId}) as run,
                 exists(select 1 from workflow_steps where run_id = ${ids.runId}) as step`);
        return rows[0];
      });
    await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
    expect(await history(erased)).toEqual({ dispatch: false, run: false, step: false });
    expect(await history(kept)).toEqual({ dispatch: true, run: true, step: true });
  });

  it('repairs only direct routine sends before erasure, leaving merged and reassigned IDs alone', async () => {
    const fixtures = [];
    for (const swap of [false, true]) {
      const workspace = await seedWorkspace(t.system);
      const destinationId = await routine('Report on this member.', workspace);
      const tenant = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(workspace, fn);
      const connection = await tenant((tx) => seedConnection(tx));
      const person = (activity = 0) => tenant((tx) => seedIdentity(tx, connection, { activity }));
      const send = async (memberId: string) => {
        const sent = await sendMemberToAgent(
          { memberId, destinationId },
          {
            run: tenant,
            fetch: transport,
            now: clock(new Date(Date.now() - 60_000)),
          },
        );
        expect(sent.sent).toBe(true);
        if (!sent.attemptId) throw new Error('missing routine attempt');
        return sent.attemptId;
      };
      const erase = (memberId: string) =>
        redactMember(t.db, workspace, { memberId, reason: 'erasure request' });

      const unrelated = await send((await person()).memberId);
      const direct = await person();
      await send(direct.memberId);
      await erase(direct.memberId);

      // A merges into B. In the legacy split case, A then keeps B's old ID.
      const a = await person();
      const b = await person(1);
      const skipped = [await send(swap ? b.memberId : a.memberId)];
      const { linkId } = await tenant((tx) => linkPair(tx, a.id, b.id));
      expect(await tenant((tx) => memberOf(tx, a.id))).toBe(b.memberId);
      if (swap) {
        await tenant(async (tx) => {
          await tx.insert(schema.activityEvents).values(
            [1, 2].map(() => ({
              connectionId: connection,
              externalId: crypto.randomUUID(),
              identityId: a.id,
              type: 'message',
              occurredAt: new Date(),
            })),
          );
          await legacySplitAnchor(tx, linkId);
        });
        await tenant((tx) => unmergeLink(tx, linkId, { by: userActor, reason: 'two people' }));
        expect(await tenant((tx) => memberOf(tx, a.id))).toBe(b.memberId);
        expect(await tenant((tx) => memberOf(tx, b.id))).not.toBe(b.memberId);
      }
      await erase(b.memberId);

      // Historical markers without a merge, and a send dated after its audit.
      const holder = await person();
      const primary = await person();
      const late = await person();
      skipped.push(
        await send(holder.memberId),
        await send(primary.memberId),
        await send(late.memberId),
      );
      await tenant(async (tx) => {
        const audit = { actorType: 'user', action: 'member.redacted' } as const;
        await tx.insert(schema.auditEvents).values([
          {
            ...audit,
            subjects: {
              memberId: holder.memberId,
              identityIds: [holder.id],
              tombstoneOf: primary.memberId,
            },
          },
          {
            ...audit,
            subjects: {
              memberId: primary.memberId,
              identityIds: [primary.id],
              tombstonedMemberIds: [holder.memberId],
            },
          },
          {
            ...audit,
            subjects: { memberId: late.memberId },
            createdAt: new Date(Date.now() - 120_000),
          },
        ]);
        // Restore the dispatches that pre-0375 erasure left behind.
        const inserted = await tx.execute(sql`insert into workflow_dispatches
          (definition_id, tenant, destination_id, event_key, transport_id)
          select gen_random_uuid(), 'routine', destination_id, event_id, id
          from routine_deliveries where destination_id = ${destinationId} returning id`);
        expect(inserted.rows).toHaveLength(skipped.length + 2);
      });
      fixtures.push({ workspace, destinationId, unrelated, skipped });
    }

    const repair = await readFile(
      new URL('../../db/migrations/0377_workflow_erasure_repair.sql', import.meta.url),
      'utf8',
    );
    const notices: string[] = [];
    const capture = (notice: { message: string | undefined }) => {
      if (notice.message) notices.push(notice.message);
    };
    t.pool.once('acquire', (client: PoolClient) => {
      client.on('notice', capture);
      t.pool.once('release', () => client.off('notice', capture));
    });
    await t.pool.query(repair);
    for (const { workspace, destinationId, unrelated, skipped } of fixtures) {
      const { rows } = await t.db.tenant(workspace, (tx) =>
        tx.execute<{ transport_id: string }>(sql`select transport_id from workflow_dispatches
          where destination_id = ${destinationId} order by transport_id`),
      );
      expect(rows.map((r) => r.transport_id)).toEqual([unrelated, ...skipped].sort());
      expect(notices).toContain(
        `Workspace ${workspace}: skipped ${skipped.length} ambiguous routine dispatches`,
      );
    }
  });
});

describe.skipIf(databaseUrl() === null)('sending one member to an agent subscription', () => {
  let t: TestDatabase;
  let ws: string;
  let source: string;
  let mine: string;
  let theirs: string;
  const run = <T>(fn: Parameters<TestDatabase['db']['tenant']>[1]) =>
    t.db.tenant(ws, fn) as Promise<T>;
  const published: PublishInput[] = [];
  let refuse: Error | undefined;
  let matchNothing = false;
  const client = {
    async publish(input: PublishInput) {
      if (refuse) throw refuse;
      published.push(input);
      // Outpost answers with the destinations it matched.
      return {
        destinationIds: matchNothing || !input.destinationId ? [] : [input.destinationId],
        duplicate: false,
      };
    },
  } as unknown as EventsClient;
  const eventsClient = () => client;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    source = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    mine = (
      await t.db.tenant(ws, (tx) =>
        createApiKey(tx, { name: 'mine', scopes: ['read'], createdBy: { type: 'system' } }),
      )
    ).id;
    theirs = (
      await t.db.tenant(ws, (tx) =>
        createApiKey(tx, { name: 'theirs', scopes: ['read'], createdBy: { type: 'system' } }),
      )
    ).id;
  });
  afterAll(async () => t?.close());

  const subscribe = (
    id: string,
    principal: string,
    eventName = 'member.sent',
    ttl = 86_400_000,
    extra: { grantId?: string; resource?: string } = {},
    workspace?: string,
  ) =>
    t.db.tenant(workspace ?? ws, (tx) =>
      tx.insert(schema.mcpSubscriptions).values({
        id,
        principal,
        eventName,
        arguments: {},
        callbackHash: 'test',
        expiresAt: new Date(Date.now() + ttl),
        ...extra,
      }),
    );
  const member = async (externalId: string) =>
    (await t.db.tenant(ws, (tx) => seedIdentity(tx, source, { externalId }))).memberId;
  const as = (key: string) => ({ type: 'api' as const, id: key });
  const sentRows = (memberId: string) =>
    t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'destination.member_sent'),
            sql`${schema.auditEvents.subjects}->>'memberId' = ${memberId}`,
          ),
        ),
    );

  it('publishes one member.sent to that subscription only, keeping the note out of the event', async () => {
    await subscribe('sub_mine', `api:${mine}`);
    const memberId = await member('sub-happy');
    const before = await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents));
    published.length = 0;
    const result = await sendMemberToAgent(
      { memberId, destinationId: 'sub_mine', note: 'reply to ada@example.com\u0007 please' },
      { run, actor: as(mine), eventsClient, publicUrl: 'https://ocmgr.example' },
    );
    expect(result).toMatchObject({ memberId, destinationId: 'sub_mine', sent: true });
    expect(result.eventId).toMatch(/^[0-9a-f-]{36}$/);
    expect(published).toHaveLength(1);
    const [event] = published;
    expect(event?.topic).toBe('mcp.member.sent');
    expect(event?.destinationId).toBe('sub_mine');
    expect(event?.workspaceId).toBe(mcpTenantId(ws, `api:${mine}`));
    const data = (event?.data as { data: Record<string, unknown> } | undefined)?.data;
    expect(data).toMatchObject({
      event_id: result.eventId,
      member_id: memberId,
      summary: 'member.sent',
      url: `https://ocmgr.example/members/${memberId}`,
      has_note: true,
    });
    // Pointers only: the note is never in the event the delivery service logs.
    expect(JSON.stringify(event)).not.toContain('please');
    const [stored] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.agentMemberSends)
        .where(eq(schema.agentMemberSends.id, result.eventId as string)),
    );
    expect(stored).toMatchObject({
      memberId,
      subscriptionId: 'sub_mine',
      principal: `api:${mine}`,
      note: 'reply to [address omitted] please',
    });
    // The owner reads it back; anybody else gets nothing.
    await expect(
      t.db.tenant(ws, (tx) =>
        mcpSentContext(tx, result.eventId as string, { principal: `api:${mine}`, admin: false }),
      ),
    ).resolves.toMatchObject({ note: 'reply to [address omitted] please' });
    await expect(
      t.db.tenant(ws, (tx) =>
        mcpSentContext(tx, result.eventId as string, { principal: `api:${theirs}`, admin: false }),
      ),
    ).resolves.toBeUndefined();
    // Nothing reaches the event log, so no webhook, sink or routine can see it.
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents))).toHaveLength(
      before.length,
    );
    // A claim and an outcome, both for this event, neither carrying the note.
    const rows = await sentRows(memberId);
    expect(rows.map((r) => (r.after as { status: string }).status).sort()).toEqual([
      'queued',
      'sending',
    ]);
    expect(rows.every((r) => (r.subjects as { eventId: string }).eventId === result.eventId)).toBe(
      true,
    );
    expect(JSON.stringify(rows)).not.toContain('please');

    const refusal = await sendMemberToAgent(
      { memberId, destinationId: 'sub_mine' },
      { run, actor: as(mine), eventsClient },
    ).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(AgentSendCooldownError);
  });

  it('keeps the minute across a merge for a subscription send', async () => {
    await subscribe('sub_merge', `api:${mine}`);
    const absorbed = await member('sub-merge-a');
    // More activity, so this member survives and the absorbed id's send is the one held.
    const holder = (
      await t.db.tenant(ws, (tx) =>
        seedIdentity(tx, source, { externalId: 'sub-merge-b', activity: 2 }),
      )
    ).memberId;
    await expect(
      sendMemberToAgent(
        { memberId: absorbed, destinationId: 'sub_merge' },
        { run, actor: as(mine), eventsClient },
      ),
    ).resolves.toMatchObject({ sent: true });
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: holder, otherMemberId: absorbed, reason: 'same person' }),
    );
    expect(merged.memberId).toBe(holder);
    const refusal = await sendMemberToAgent(
      { memberId: merged.memberId, destinationId: 'sub_merge' },
      { run, actor: as(mine), eventsClient },
    ).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(AgentSendCooldownError);
  });

  it('publishes once when two sends of one member race', async () => {
    await subscribe('sub_race', `api:${mine}`);
    const memberId = await member('sub-race');
    published.length = 0;
    const results = await Promise.allSettled([
      sendMemberToAgent(
        { memberId, destinationId: 'sub_race' },
        { run, actor: as(mine), eventsClient },
      ),
      sendMemberToAgent(
        { memberId, destinationId: 'sub_race' },
        { run, actor: as(mine), eventsClient },
      ),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
    ).toBeInstanceOf(AgentSendCooldownError);
    expect(published).toHaveLength(1);
  });

  it('holds the minute when a send crashed after claiming it, with no outcome on record', async () => {
    await subscribe('sub_crash', `api:${mine}`);
    const memberId = await member('sub-crash');
    // The claim a send writes under the lock, and nothing after it: the
    // process died between publishing and recording the outcome.
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.auditEvents).values({
        actorType: 'api',
        actorId: mine,
        action: 'destination.member_sent',
        subjects: { memberId, destinationId: 'sub_crash', eventId: crypto.randomUUID() },
        after: { status: 'sending' },
      }),
    );
    published.length = 0;
    await expect(
      sendMemberToAgent(
        { memberId, destinationId: 'sub_crash' },
        { run, actor: as(mine), eventsClient },
      ),
    ).rejects.toBeInstanceOf(AgentSendCooldownError);
    expect(published).toEqual([]);
  });

  it('keeps a note that grows past 500 characters when its addresses are removed', async () => {
    await subscribe('sub_long', `api:${mine}`);
    const memberId = await member('sub-long');
    published.length = 0;
    const note = Array.from({ length: 80 }, (_, i) => `a${i}@x.io`)
      .join(' ')
      .slice(0, 480);
    const result = await sendMemberToAgent(
      { memberId, destinationId: 'sub_long', note },
      { run, actor: as(mine), eventsClient },
    );
    expect(result.sent).toBe(true);
    const [stored] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.agentMemberSends)
        .where(eq(schema.agentMemberSends.id, result.eventId as string)),
    );
    expect(stored?.note?.length).toBeLessThanOrEqual(500);
    expect(stored?.note).not.toContain('@');
  });

  it('reports an event Outpost matched to no destination as not sent, and frees the minute', async () => {
    await subscribe('sub_disabled', `api:${mine}`);
    const memberId = await member('sub-disabled');
    matchNothing = true;
    const result = await sendMemberToAgent(
      { memberId, destinationId: 'sub_disabled' },
      { run, actor: as(mine), eventsClient },
    );
    matchNothing = false;
    expect(result).toMatchObject({ sent: false });
    expect(result.reason).toMatch(/subscribe to member\.sent again/);
    expect(result.eventId).toBeUndefined();
    // Nothing went anywhere, so the minute is not held.
    await expect(
      sendMemberToAgent(
        { memberId, destinationId: 'sub_disabled' },
        { run, actor: as(mine), eventsClient },
      ),
    ).resolves.toMatchObject({ sent: true });
  });

  it('reaches only your own live member.sent subscriptions', async () => {
    await subscribe('sub_theirs', `api:${theirs}`);
    await subscribe('sub_wrong_event', `api:${mine}`, 'member.created');
    await subscribe('sub_expired', `api:${mine}`, 'member.sent', -1000);
    const memberId = await member('sub-refusals');
    published.length = 0;
    const send = (
      destinationId: string,
      options: { actor?: { type: 'api' | 'user'; id?: string }; terminal?: boolean } = {},
    ) =>
      sendMemberToAgent({ memberId, destinationId }, { run, eventsClient, ...options }).catch(
        (error: unknown) => error,
      );
    expect(classifyError(await send('sub_theirs', { actor: as(mine) })).code).toBe('NOT_FOUND');
    expect(String(await send('sub_wrong_event', { actor: as(mine) }))).toMatch(/member\.created/);
    // The request began before expiry but checks access after waiting for the graph lock.
    await expect(
      sendMemberToAgent(
        { memberId, destinationId: 'sub_expired' },
        { run, actor: as(mine), eventsClient, now: () => new Date(Date.now() - 60_000) },
      ),
    ).rejects.toThrow(/expired/);
    // An actor without an id owns nothing, and is not a terminal by default.
    expect(String(await send('sub_theirs', { actor: { type: 'user' } }))).toMatch(
      /person who connected/,
    );
    expect(published).toEqual([]);
    // A terminal operator may name any live one, and says so explicitly.
    await expect(
      send('sub_theirs', { actor: { type: 'user' }, terminal: true }),
    ).resolves.toMatchObject({ sent: true });
    // A revoked key ends its subscriptions' access.
    await t.db.tenant(ws, (tx) => revokeApiKey(tx, theirs));
    expect(String(await send('sub_theirs', { terminal: true }))).toMatch(/access has ended/);
  });

  it('cannot reach another workspace’s subscription, and refuses an erased member', async () => {
    const other = await seedWorkspace(t.system);
    await subscribe('sub_foreign', `api:${mine}`, 'member.sent', 86_400_000, {}, other);
    const memberId = await member('sub-foreign');
    published.length = 0;
    const foreign = await sendMemberToAgent(
      { memberId, destinationId: 'sub_foreign' },
      { run, actor: as(mine), eventsClient },
    ).catch((error: unknown) => error);
    expect(classifyError(foreign).code).toBe('NOT_FOUND');

    // Erasure takes the note a teammate already sent about somebody.
    await subscribe('sub_erasure', `api:${mine}`);
    const noted = await member('sub-noted');
    const before = await sendMemberToAgent(
      { memberId: noted, destinationId: 'sub_erasure', note: 'about to be erased' },
      { run, actor: as(mine), eventsClient },
    );
    await redactMember(t.db, ws, { memberId: noted, reason: 'erasure request' });
    expect(
      await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.agentMemberSends)
          .where(eq(schema.agentMemberSends.id, before.eventId as string)),
      ),
    ).toEqual([]);
    published.length = 0;
    const erased = await member('sub-erased');
    await redactMember(t.db, ws, { memberId: erased, reason: 'erasure request' });
    await expect(
      sendMemberToAgent(
        { memberId: erased, destinationId: 'sub_erasure' },
        { run, actor: as(mine), eventsClient },
      ),
    ).rejects.toBeInstanceOf(MemberErasedError);
    expect(published).toEqual([]);
  });

  const mergedPair = async () => {
    const { holder, other, linkId } = await t.db.tenant(ws, async (tx) => {
      const holder = await seedIdentity(tx, source, { activity: 2 });
      const other = await seedIdentity(tx, source);
      const { linkId } = await linkPair(tx, holder.id, other.id);
      return { holder, other, linkId };
    });
    const eraseOther = async () => {
      const splitOff = await t.db.tenant(ws, async (tx) => {
        await unmergeLink(tx, linkId, { by: userActor, reason: 'separate members' });
        return memberOf(tx, other.id);
      });
      expect(splitOff).not.toBe(holder.memberId);
      await redactMember(t.db, ws, { memberId: splitOff, reason: 'erase member' });
    };
    return { memberId: holder.memberId, eraseOther };
  };

  it('erases a note saved during a merge even when the send request predates the merge', async () => {
    await subscribe('sub_merge_window', `api:${mine}`);
    const requestAt = new Date(Date.now() - 60_000);
    const { memberId, eraseOther } = await mergedPair();
    const sent = await sendMemberToAgent(
      { memberId, destinationId: 'sub_merge_window', note: 'About both members' },
      { run, actor: as(mine), eventsClient, now: () => requestAt },
    );
    expect(sent.sent).toBe(true);
    const context = () =>
      run((tx) =>
        mcpSentContext(tx, sent.eventId as string, { principal: `api:${mine}`, admin: false }),
      );
    expect(await context()).toMatchObject({ note: 'About both members' });
    await eraseOther();
    expect(await context()).toBeUndefined();
  });

  it('forgets the note seven days after the send', async () => {
    await subscribe('sub_prune', `api:${mine}`);
    const sent = await sendMemberToAgent(
      { memberId: await member('sub-prune'), destinationId: 'sub_prune', note: 'old news' },
      { run, actor: as(mine), eventsClient },
    );
    const recent = await sendMemberToAgent(
      { memberId: await member('sub-prune-recent'), destinationId: 'sub_prune', note: 'fresh' },
      { run, actor: as(mine), eventsClient },
    );
    await t.superuser.query(
      `update agent_member_sends set created_at = now() - interval '8 days' where id = $1`,
      [sent.eventId],
    );
    const read = (id: string, admin: boolean) =>
      run((tx) => mcpSentContext(tx, id, { principal: `api:${mine}`, admin }));
    expect(await read(recent.eventId as string, false)).toMatchObject({ note: 'fresh' });
    expect(await read(sent.eventId as string, false)).toBeUndefined();
    expect(await read(sent.eventId as string, true)).toBeUndefined();
    expect(await t.db.sweeper(pruneAgentMemberSends)).toBe(1);
    const left = await t.db.tenant(ws, (tx) => tx.select().from(schema.agentMemberSends));
    expect(left.map((r) => r.id)).toContain(recent.eventId);
    expect(left.map((r) => r.id)).not.toContain(sent.eventId);
  });

  describe('workflow dispatches for hand sends', () => {
    beforeAll(() => vi.stubEnv('OCMGR_WORKFLOWS', undefined));
    afterAll(() => vi.unstubAllEnvs());

    const workflow = async (destinationId: string) => {
      const principal = `api:${mine}`;
      await subscribe(destinationId, principal);
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.workflowDefinitions).values({
          principal,
          subscriptionId: destinationId,
          revision: 1,
          enabled: true,
        }),
      );
    };

    it('refuses a send erased after the claim even when its member is still live', async () => {
      const destinationId = 'sub_split_before_dispatch';
      await workflow(destinationId);
      const { memberId, eraseOther } = await mergedPair();
      published.length = 0;
      const interrupted: EventsClient = {
        ...client,
        async publishCurrent(_, read) {
          // The claim committed, but the final authorization has not run yet.
          await eraseOther();
          const input = await read();
          return input ? ((await client.publish(input)) ?? undefined) : null;
        },
      };
      await expect(
        sendMemberToAgent(
          { memberId, destinationId },
          { run, actor: as(mine), eventsClient: () => interrupted },
        ),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'This send was erased before delivery.',
      });
      expect(published).toEqual([]);
      expect((await sentRows(memberId)).map((r) => r.after)).toContainEqual({
        status: 'failed',
      });
      expect(
        await t.db.tenant(ws, (tx) =>
          tx
            .select()
            .from(schema.workflowDispatches)
            .where(eq(schema.workflowDispatches.destinationId, destinationId)),
        ),
      ).toEqual([]);
    });

    const agedSend = async (destinationId: string, days: number) => {
      await workflow(destinationId);
      const memberId = await member(destinationId);
      const sent = await sendMemberToAgent(
        { memberId, destinationId, note: 'old news' },
        { run, actor: as(mine), eventsClient },
      );
      expect(sent.sent).toBe(true);
      const eventId = sent.eventId as string;
      await t.superuser.query(
        `update agent_member_sends set created_at = now() - $2 * interval '1 day' where workspace_id = $1 and id = $3`,
        [ws, days, eventId],
      );
      const { rows } = await t.superuser.query<{ id: string }>(
        `update workflow_dispatches set created_at = now() - $2 * interval '1 day'
         where workspace_id = $1 and event_key = $3 returning id`,
        [ws, days, eventId],
      );
      expect(rows).toHaveLength(1);
      return { memberId, eventId, dispatchId: rows[0]?.id as string };
    };

    it('keeps an unreadable eight-day-old send until erasure removes it and its workflow history', async () => {
      const { memberId, eventId, dispatchId } = await agedSend('sub_hold_erasure', 8);
      const runId = crypto.randomUUID();
      await t.db.tenant(ws, async (tx) => {
        await tx.insert(schema.workflowRuns).values({
          id: runId,
          dispatchId,
          executionKey: 'first',
          principal: `api:${mine}`,
        });
        await tx.insert(schema.workflowSteps).values({
          runId,
          source: 'agent',
          updateId: 'first',
          sequence: 1,
          digest: 'test',
        });
      });
      const history = () =>
        t.db.tenant(ws, async (tx) => {
          const { rows } = await tx.execute(sql`
          select exists(select 1 from agent_member_sends where id = ${eventId}) as send,
                 exists(select 1 from workflow_dispatches where id = ${dispatchId}) as dispatch,
                 exists(select 1 from workflow_runs where id = ${runId}) as run,
                 exists(select 1 from workflow_steps where run_id = ${runId}) as step`);
          return rows[0];
        });
      expect(await t.db.sweeper(pruneAgentMemberSends)).toBe(0);
      expect(await history()).toEqual({ send: true, dispatch: true, run: true, step: true });
      expect(
        await run((tx) => mcpSentContext(tx, eventId, { principal: `api:${mine}`, admin: true })),
      ).toBeUndefined();
      await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
      expect(await history()).toEqual({ send: false, dispatch: false, run: false, step: false });
    });

    it('prunes the send once the operations sweep removes its expired dispatch', async () => {
      const { eventId, dispatchId } = await agedSend('sub_hold_expiry', 15);
      expect(await t.db.sweeper(pruneAgentMemberSends)).toBe(0);
      await pruneOperations(t.db);
      expect(
        await t.db.tenant(ws, (tx) =>
          tx
            .select()
            .from(schema.workflowDispatches)
            .where(eq(schema.workflowDispatches.id, dispatchId)),
        ),
      ).toEqual([]);
      expect(await t.db.sweeper(pruneAgentMemberSends)).toBe(1);
      expect(
        await t.db.tenant(ws, (tx) =>
          tx.select().from(schema.agentMemberSends).where(eq(schema.agentMemberSends.id, eventId)),
        ),
      ).toEqual([]);
    });
  });

  it('lets a person send to their own ChatGPT subscription', async () => {
    const owner = 'oauth-sender';
    const resource = `https://ocmgr.test/mcp/${ws}`;
    await t.system
      .insert(schema.authUser)
      .values({ id: owner, email: `${owner}@example.com`, name: owner });
    await t.system
      .insert(schema.authOrganization)
      .values({ id: ws, name: 'sender workspace', slug: `sender-${ws.slice(0, 8)}` })
      .onConflictDoNothing();
    await t.system
      .insert(schema.authMember)
      .values({ id: owner, userId: owner, organizationId: ws, role: 'owner' });
    await t.system.insert(schema.oauthClient).values({ id: owner, clientId: owner });
    await t.system.insert(schema.oauthConsent).values({
      id: owner,
      userId: owner,
      clientId: owner,
      resources: [resource],
      scopes: ['read', 'write', 'admin'],
    });
    await subscribe('sub_chatgpt', `user:${owner}`, 'member.sent', 86_400_000, {
      grantId: owner,
      resource,
    });
    published.length = 0;
    await expect(
      sendMemberToAgent(
        { memberId: await member('sub-oauth'), destinationId: 'sub_chatgpt' },
        { run, actor: { type: 'user', id: owner }, eventsClient },
      ),
    ).resolves.toMatchObject({ sent: true });
    expect(published[0]?.workspaceId).toBe(mcpTenantId(ws, `user:${owner}`));
  });

  it('says what went wrong without spending the minute when the delivery service refuses', async () => {
    await subscribe('sub_refused', `api:${mine}`);
    const memberId = await member('sub-refused');
    refuse = new OutpostPublishError('topic not configured', false);
    const refused = await sendMemberToAgent(
      { memberId, destinationId: 'sub_refused' },
      { run, actor: as(mine), eventsClient },
    );
    refuse = undefined;
    expect(refused).toMatchObject({ sent: false });
    expect(refused.reason).toMatch(/TOPICS include mcp\.member\.sent/);
    await expect(
      sendMemberToAgent(
        { memberId, destinationId: 'sub_refused' },
        { run, actor: as(mine), eventsClient },
      ),
    ).resolves.toMatchObject({ sent: true });

    // Not the network's fault: an error, recorded as failed, and no minute held.
    const other = await member('sub-internal');
    refuse = new TypeError('a bug');
    await expect(
      sendMemberToAgent(
        { memberId: other, destinationId: 'sub_refused' },
        { run, actor: as(mine), eventsClient },
      ),
    ).rejects.toThrow('a bug');
    refuse = undefined;
    expect(
      (await sentRows(other)).map((r) => (r.after as { status: string }).status).sort(),
    ).toEqual(['failed', 'sending']);
    await expect(
      sendMemberToAgent(
        { memberId: other, destinationId: 'sub_refused' },
        { run, actor: as(mine), eventsClient },
      ),
    ).resolves.toMatchObject({ sent: true });

    await expect(
      sendMemberToAgent(
        { memberId: await member('sub-no-client'), destinationId: 'sub_refused' },
        { run, actor: as(mine), eventsClient: () => null },
      ),
    ).rejects.toBeInstanceOf(OutpostNotConfiguredError);
  });
});
