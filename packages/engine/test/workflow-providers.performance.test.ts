import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import {
  checkProvider,
  createRoutine,
  DISCOURSE_RUNS_PER_MINUTE,
  deliverRoutine,
  enableRoutine,
  fireRoutine,
  listOutbox,
  providerSettings,
  recordEvent,
  retryRoutine,
  routineAttempt,
  routineAttempts,
  routineRow,
  sendProvider,
  sweepRoutines,
  type TenantRunner,
  updateRoutine,
} from '@ocmgr/events';
import { heldVaultFence } from '@ocmgr/vault';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { seedDeliveryWorkspace } from '../../events/test/workspace.js';
import {
  automationCallback,
  callbackInput,
  listAutomations,
  operationsAccess,
  pollAutomation,
  resolveMemberIds,
  showRun,
  summariseAttention,
} from '../src/index.js';

const actor = { type: 'user' as const, id: 'owner' };
const owner = operationsAccess(actor, true, true);
const channel = 'agtch_demo';
const token = 'secret-marker';
const url = 'https://flows.example.org/webhook/one';
it('uses one OpenAI idempotency key, requests tracking only on opt-in and keeps successful deliveries final', async () => {
  const input = {
    provider: 'chatgpt_workspace_agent' as const,
    config: { channel },
    secrets: { token },
    id: 'rd_one',
    destination: 'cr_example',
    text: 'test',
    topic: 'test',
    tracking: true,
    steps: [],
    test: false,
    eventId: 'test',
  };
  const seen: RequestInit[] = [];
  const transport: typeof fetch = async (_, init) => {
    seen.push(init ?? {});
    return Response.json({
      conversation_url: 'https://chatgpt.com.invalid/c/bad',
      agent_trigger_run_id: 'apirun_demo',
    });
  };
  expect(await sendProvider(input, transport)).toMatchObject({
    outcome: 'success',
    providerRun: 'apirun_demo',
  });
  expect(await sendProvider({ ...input, tracking: false }, transport)).not.toHaveProperty(
    'providerRun',
  );
  expect(seen[0]?.headers).toMatchObject({
    'Idempotency-Key': 'rd_one',
    'OpenAI-Beta': 'workspace_agent_runs=v1',
  });
  expect(seen[1]?.headers).not.toHaveProperty('OpenAI-Beta');
  expect(
    await sendProvider(input, async () => new Response('broken', { status: 202 })),
  ).toMatchObject({ outcome: 'success' });
  expect(
    await checkProvider(
      'n8n',
      { workflow_id: '77' },
      { endpoint: url, read_key: token },
      '11',
      async () => Response.json({ workflowId: 'other', id: '11', status: 'success' }),
    ),
  ).toBe('unavailable');
});
it('reads n8n execution IDs whether the API returns them as strings or numbers', async () => {
  for (const ids of [
    { id: '11', workflowId: '77' },
    { id: 11, workflowId: 77 },
  ])
    expect(
      await checkProvider(
        'n8n',
        { workflow_id: '77' },
        { endpoint: url, read_key: token },
        '11',
        async () => Response.json({ ...ids, status: 'success' }),
      ),
    ).toBe('completed');
});
it('sends a Discourse event again unless the workflow confirms that it started', async () => {
  const input = {
    provider: 'discourse_workflows' as const,
    config: { workflow_id: '71' },
    secrets: { token, endpoint: 'https://forum.example.org/workflows/webhooks/one' },
    id: 'rd_one',
    destination: 'cr_example',
    text: 'test',
    topic: 'test',
    tracking: true,
    steps: [],
    test: false,
    eventId: 'test',
  };
  const send = (reply: () => Response) => sendProvider(input, async () => reply());
  expect(await send(() => Response.json({ accepted: true }, { status: 202 }))).toMatchObject({
    outcome: 'success',
  });
  // Discourse's own answer when its limits skip a run, and an unreadable one.
  for (const reply of [
    () => Response.json({ success: true }),
    () => new Response('ok'),
    () => new Response(null),
  ])
    expect(await send(reply)).toEqual({
      outcome: 'retry',
      code: 'not_started',
      retryAfter: '60',
    });
  expect(await send(() => new Response('denied', { status: 403 }))).toMatchObject({
    outcome: 'failed',
    code: 'http_403',
  });
});
it('accepts only a published Discourse webhook address', () => {
  const save = (endpoint: string) =>
    providerSettings(
      'discourse_workflows',
      { workflow: 'Welcome', workflow_id: '7', reporter_key: randomUUID() },
      { token, endpoint },
    );
  for (const ok of [
    'https://forum.example.org/workflows/webhooks/welcome',
    'https://example.org/community/workflows/webhooks/a/b',
  ])
    expect(save(ok).secrets.endpoint).toBe(ok);
  for (const bad of [
    'http://forum.example.org/workflows/webhooks/welcome',
    'https://forum.example.org/workflows/webhooks/',
    'https://forum.example.org/workflows/webhook-test/abc/welcome',
    'https://forum.example.org/webhook/welcome',
    'https://forum.example.org/workflows/webhooks/welcome?token=a',
  ])
    expect(() => save(bad)).toThrow(/Invalid automation settings/);
});
it('sends requests the callback accepts from every Datum step in the Discourse template', async () => {
  const template = JSON.parse(
    await readFile(
      new URL('../../../deploy/discourse/datum-workflow.json', import.meta.url),
      'utf8',
    ),
  ) as { nodes: { name: string; parameters: Record<string, unknown> }[] };
  const node = (name: string) => template.nodes.find((n) => n.name === name)?.parameters ?? {};
  // Discourse evaluates these in its own sandbox. The live test covers that part.
  const evaluate = (source: unknown, outputs: Record<string, unknown>, json: unknown = {}) =>
    new Function('$', '$execution', '$json', `return (${String(source).slice(4, -3)})`)(
      (name: string) => ({ item: { json: outputs[name] } }),
      { id: 12, workflow_id: 71 },
      json,
    );
  const body = { subscription: 'cr_one', id: 'rd_one', test: false };
  const request = (name: string, outputs: Record<string, unknown>, json?: unknown) =>
    callbackInput.parse(JSON.parse(evaluate(node(name).body_json, outputs, json)));
  const claim = 'Check or claim delivery';
  expect(request(claim, { 'Datum webhook': { body: { ...body, test: true } } })).toEqual({
    action: 'verify',
    subscription: 'cr_one',
    workflow_id: '71',
  });
  expect(request(claim, { 'Datum webhook': { body } })).toMatchObject({
    action: 'claim',
    delivery: 'rd_one',
    workflow_id: '71',
    execution_id: '12',
  });
  for (const steps of [['step_1'], []]) {
    const report = request('Report completed step', {
      'Datum webhook': { body },
      [claim]: { steps },
    });
    expect(report).toMatchObject({ state: 'completed', final: true });
    expect(report.step).toBe(steps[0]);
  }
  const failed = (lastNodeExecuted: string, test = false) => ({
    trigger: { body: { ...body, test } },
    workflow: { id: '71' },
    execution: { id: '12', lastNodeExecuted },
  });
  expect(request('Report failure', {}, failed('Replace with your community action'))).toMatchObject(
    {
      state: 'failed',
      execution_id: '12',
      final: true,
    },
  );
  const [condition] = node('Failed after it was received').conditions as { leftValue: string }[];
  const reports = (json: unknown) => evaluate(condition?.leftValue, {}, json);
  expect(reports(failed(claim))).toBe(true);
  expect(reports(failed('Datum webhook'))).toBe(false);
  expect(reports(failed(claim, true))).toBe(false);
});
it('rejects conflicting Claude IDs without repeating a fire', async () => {
  const result = await fireRoutine(
    { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_A/fire', token, text: 'test' },
    async () =>
      Response.json({
        claude_code_session_id: 'session_a',
        claude_code_session_url: 'https://claude.ai/code/session_b',
      }),
  );
  expect(result.outcome).toBe('success');
  expect(result.sessionUrl).toBeUndefined();
  expect(result.sessionId).toBeUndefined();
});

describe.skipIf(databaseUrl() === null)('automation delivery regression', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  async function setup(
    provider: 'n8n' | 'zapier' | 'chatgpt_workspace_agent' | 'discourse_workflows',
    events = 1,
  ) {
    const numbered = provider === 'n8n' || provider === 'discourse_workflows';
    const ws = await seedDeliveryWorkspace(t);
    const run: TenantRunner = (fn) => t.db.tenant(ws, fn);
    const key = randomUUID();
    await t.superuser.query(
      "insert into api_keys(id,workspace_id,name,prefix,secret_hash,scopes,created_by_type) values($1::uuid,$2,'Reporter',$1::uuid::text,repeat(replace($1::uuid::text,'-',''),2),'{}','user')",
      [key, ws],
    );
    const reporter = operationsAccess({ type: 'api', id: key }, false, false);
    const { destination } = await run((tx) =>
      createRoutine(
        tx,
        {
          type: provider,
          topics: ['member.created'],
          config: {
            workflow: 'Onboard',
            ...(provider === 'chatgpt_workspace_agent'
              ? { channel, track: 'true' }
              : {
                  reporter_key: key,
                  steps: 'Welcome',
                  ...(numbered ? { workflow_id: '71' } : {}),
                }),
          },
          credentials:
            provider === 'n8n'
              ? { token, endpoint: url, read_key: 'n8n-read' }
              : provider === 'zapier'
                ? {}
                : provider === 'discourse_workflows'
                  ? { token, endpoint: 'https://forum.example.org/workflows/webhooks/one' }
                  : { token },
        },
        actor,
      ),
    );
    const subscription = destination.id;
    expect(JSON.stringify(destination)).not.toContain(token);
    const call = (input: Record<string, unknown>, a = reporter) =>
      run((tx) => automationCallback(tx, a, callbackInput.parse({ subscription, ...input })));
    if (provider === 'zapier')
      await call({
        action: 'subscribe',
        hook_url: 'https://hooks.zapier.com/hooks/standard/123/registered/',
      });
    for (let i = 0; i < events; i++)
      await run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'], profile: { name: 'Sample' } },
        }),
      );
    const [row] = await run((tx) => sweepRoutines(tx));
    expect(row).toBeDefined();
    return { ws, run, call, subscription, id: row?.id ?? '', key };
  }
  const ok = async () => Response.json({ accepted: true });
  const refused = async () => new Response(null, { status: 401 });
  const claim = { action: 'claim', workflow_id: '71', execution_id: '501' };

  it('retries a lost response at the edited endpoint with a single claimable delivery', async () => {
    const { run, id, subscription, call } = await setup('n8n');
    const receipt = () => run((tx) => routineAttempt(tx, id));
    const { eventId } = await receipt();
    const endpoint = 'https://flows.example.org/webhook/edited';
    await run((tx) => updateRoutine(tx, subscription, { credentials: { endpoint, token } }, actor));
    const targets: string[] = [];
    const attempts: string[] = [];
    const server = createServer((req, res) => {
      let input = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        input += chunk;
      });
      req.on('end', () => {
        attempts.push(input);
        // The receiver has the complete request, but the sender gets no acknowledgement.
        if (attempts.length === 1) req.socket.destroy();
        else res.end(JSON.stringify({ accepted: true }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw Error('no listener');
      const send: typeof fetch = async (url, init) => {
        targets.push(String(url));
        return fetch(`http://127.0.0.1:${addr.port}`, {
          ...init,
          headers: { 'Content-Type': 'application/json' },
          redirect: 'error',
        });
      };
      await deliverRoutine(run, id, { fetch: send });
      const pending = await receipt();
      expect(pending).toMatchObject({ deliveryStatus: 'pending', attemptNumber: 1, eventId });
      if (!pending.nextAttemptAt) throw Error('No retry scheduled');
      const now = new Date(pending.nextAttemptAt);
      await deliverRoutine(run, id, { fetch: send, now: new Date(+now - 1) });
      expect(attempts).toHaveLength(1);
      await deliverRoutine(run, id, { fetch: send, now });
      await deliverRoutine(run, id, { fetch: send, now });
      expect(await receipt()).toMatchObject({
        deliveryStatus: 'success',
        attemptNumber: 2,
        eventId,
      });
      expect(targets).toEqual([endpoint, endpoint]);
      const expected = { id, event_id: eventId, subscription };
      expect(attempts.map((body) => JSON.parse(body))).toMatchObject([expected, expected]);
      expect(await call({ ...claim, delivery: id })).toMatchObject({ proceed: true });
      expect(await call({ ...claim, delivery: id, execution_id: '502' })).toMatchObject({
        proceed: false,
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses the new endpoint and steps on the first send and keeps a consumed delivery on its revision', async () => {
    const { run, id, subscription, call } = await setup('n8n');
    const endpoint = 'https://flows.example.org/webhook/two';
    await run((tx) =>
      updateRoutine(
        tx,
        subscription,
        {
          credentials: { endpoint, token },
          config: { steps: 'Welcome,Invite' },
        },
        actor,
      ),
    );
    const send = vi.fn<typeof fetch>(ok);
    await deliverRoutine(run, id, { fetch: send });
    expect(send).toHaveBeenCalledExactlyOnceWith(endpoint, expect.anything());
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body)).steps).toEqual(['step_1', 'step_2']);
    const ref = { ...claim, delivery: id };
    expect(await call(ref)).toMatchObject({ proceed: true });
    const before = await run((tx) => routineAttempt(tx, id));
    await run((tx) => updateRoutine(tx, subscription, { config: { steps: 'Invite' } }, actor));
    await expect(call(ref)).rejects.toThrow();
    await expect(
      call({
        ...ref,
        action: 'checkpoint',
        checkpoint_id: 'done',
        state: 'completed',
        step: 'step_1',
      }),
    ).rejects.toThrow();
    await expect(
      run((tx) => retryRoutine(tx, subscription, before.eventId, actor)),
    ).rejects.toThrow();
    await deliverRoutine(run, id, { fetch: send });
    expect(send).toHaveBeenCalledOnce();
    expect(await run((tx) => routineAttempt(tx, id))).toEqual(before);
    expect((await run((tx) => listAutomations(tx, owner, { limit: 1 }))).runs[0]?.revision).toBe(2);
  });

  it('rechecks topics on the first send after an edit', async () => {
    const { run, id, subscription } = await setup('n8n');
    await run((tx) => updateRoutine(tx, subscription, { topics: ['member.updated'] }, actor));
    const send = vi.fn<typeof fetch>(ok);
    await deliverRoutine(run, id, { fetch: send });
    expect(send).not.toHaveBeenCalled();
    expect((await run((tx) => routineAttempt(tx, id))).code).toBe('filtered');
  });

  it('moves a failed send once, rejects its old callback and keeps the original dispatch signal', async () => {
    const { run, id, subscription, call } = await setup('n8n');
    await run((tx) =>
      tx.execute(sql`insert into signal_webhooks(name,destination,topics,filters,enabled)
      values('History','test',array['workflow.dispatched','workflow.started'],'{}',true)`),
    );
    await deliverRoutine(run, id, { fetch: refused });
    const { eventId } = await run((tx) => routineAttempt(tx, id));
    await run((tx) =>
      updateRoutine(tx, subscription, { config: { steps: 'Hello,Invite' } }, actor),
    );
    await run(async (tx) => {
      await retryRoutine(tx, subscription, eventId, actor);
      // An edit must wait for the retry to commit its choice of route.
      const editable = await run((other) =>
        other.execute(
          sql`select id from routine_destinations where id=${subscription} for no key update skip locked`,
        ),
      );
      expect(editable.rows).toEqual([]);
    });
    await expect(call({ ...claim, delivery: id })).rejects.toThrow();
    const send = vi.fn<typeof fetch>(ok);
    await deliverRoutine(run, id, { fetch: send });
    expect(send).toHaveBeenCalledOnce();
    const body = JSON.parse(String(send.mock.calls[0]?.[1]?.body));
    expect(body.steps).toEqual(['step_1', 'step_2']);
    await expect(call({ ...claim, delivery: id })).rejects.toThrow();
    expect(await call({ ...claim, delivery: body.id })).toMatchObject({ proceed: true });
    await expect(
      call({
        ...claim,
        delivery: id,
        action: 'checkpoint',
        checkpoint_id: 'old',
        state: 'waiting',
        step: 'step_1',
      }),
    ).rejects.toThrow();
    await run(async (tx) => {
      const signals = await tx.execute(sql`select s.topic,f.revision from signal_deliveries s
        join workflow_definitions f on f.id::text=s.data->>'definition_id'
        join workflow_dispatches d on d.id::text=s.data->>'dispatch_id'
        where d.transport_id=${id} order by s.topic`);
      expect(signals.rows).toEqual([
        { topic: 'workflow.dispatched', revision: 1 },
        { topic: 'workflow.started', revision: 2 },
      ]);
    });
  });

  it('keeps a same-route late claim valid but stops automatic retries after another edit', async () => {
    const { run, id, subscription, call } = await setup('n8n');
    const attempt = () => run((tx) => routineAttempt(tx, id));
    await deliverRoutine(run, id, { fetch: refused });
    const { eventId } = await attempt();
    const retry = () => run((tx) => retryRoutine(tx, subscription, eventId, actor));
    await run((tx) => updateRoutine(tx, subscription, { config: { workflow: 'New' } }, actor));
    await retry();
    const send = vi.fn<typeof fetch>(async () => {
      throw Error('timeout');
    });
    await deliverRoutine(run, id, { fetch: send });
    expect(await attempt()).toMatchObject({ deliveryStatus: 'pending', attemptNumber: 2 });
    const delivery = JSON.parse(String(send.mock.calls[0]?.[1]?.body)).id;
    await run((tx) => updateRoutine(tx, subscription, { config: { workflow: 'Next' } }, actor));
    await deliverRoutine(run, id, { now: new Date(Date.now() + 120000), fetch: send });
    expect(send).toHaveBeenCalledOnce();
    expect(await attempt()).toMatchObject({
      deliveryStatus: 'failed',
      code: 'route_changed',
      reason: expect.stringContaining('previous workflow'),
    });
    await expect(call({ ...claim, delivery })).rejects.toThrow();
    await retry();
    const fail = vi.fn<typeof fetch>(refused);
    await deliverRoutine(run, id, { fetch: fail });
    const latest = JSON.parse(String(fail.mock.calls[0]?.[1]?.body)).id;
    await retry();
    expect(await call({ ...claim, delivery: latest })).toMatchObject({ proceed: true });
    await deliverRoutine(run, id, { fetch: fail });
    expect(fail).toHaveBeenCalledOnce();
    expect((await attempt()).deliveryStatus).toBe('success');
  });

  it.each(['latest_run', 'run'] as const)(
    'does not move a dispatch with an existing %s',
    async (evidence) => {
      const { run, id, subscription } = await setup('n8n');
      await deliverRoutine(run, id, { fetch: refused });
      await run(async (tx) => {
        if (evidence === 'latest_run')
          await tx.execute(
            sql`update workflow_dispatches set latest_run=gen_random_uuid() where transport_id=${id}`,
          );
        else
          await tx.execute(sql`insert into workflow_runs(dispatch_id,principal,execution_key)
          select id,'test','initial' from workflow_dispatches where transport_id=${id}`);
        await updateRoutine(tx, subscription, { config: { workflow: 'Edited' } }, actor);
        await retryRoutine(tx, subscription, (await routineAttempt(tx, id)).eventId, actor);
      });
      const send = vi.fn<typeof fetch>(ok);
      await deliverRoutine(run, id, { fetch: send });
      expect(send).not.toHaveBeenCalled();
      expect((await run((tx) => routineAttempt(tx, id))).code).toBe('reporter_unavailable');
    },
  );

  it('only sends a waiting event to the newly paired Zap and accepts its new key', async () => {
    const { run, ws, subscription, id, call } = await setup('zapier');
    const key = randomUUID();
    await t.superuser.query(
      "insert into api_keys(id,workspace_id,name,prefix,secret_hash,scopes,created_by_type) values($1::uuid,$2,'Replacement',$1::uuid::text,repeat(replace($1::uuid::text,'-',''),2),'{}','user')",
      [key, ws],
    );
    await run((tx) => updateRoutine(tx, subscription, { config: { reporter_key: key } }, actor));
    expect((await run((tx) => routineRow(tx, subscription))).hookId).toBeNull();
    const reporter = operationsAccess({ type: 'api', id: key }, false, false);
    const hook_url = 'https://hooks.zapier.com/hooks/standard/123/another/';
    await call({ action: 'subscribe', hook_url }, reporter);
    const send = vi.fn<typeof fetch>(ok);
    await deliverRoutine(run, id, { fetch: send });
    expect(send).toHaveBeenCalledExactlyOnceWith(hook_url, expect.anything());
    await expect(call({ action: 'claim', delivery: id })).rejects.toThrow();
    expect(await call({ action: 'claim', delivery: id }, reporter)).toMatchObject({
      proceed: true,
    });
  });

  it('keeps an attempted delivery off a replacement Zap until Retry, even with the same key', async () => {
    const { run, id, call, subscription } = await setup('zapier');
    const hook = await run((tx) => routineRow(tx, subscription));
    await deliverRoutine(run, id, { fetch: async () => new Response(null, { status: 503 }) });
    await call({ action: 'unsubscribe', hook_id: hook.hookId });
    const hook_url = 'https://hooks.zapier.com/hooks/standard/123/replacement/';
    await call({ action: 'subscribe', hook_url });
    const send = vi.fn<typeof fetch>(ok);
    await deliverRoutine(run, id, { now: new Date(Date.now() + 60000), fetch: send });
    expect(send).not.toHaveBeenCalled();
    const failed = await run((tx) => routineAttempt(tx, id));
    expect(failed).toMatchObject({ deliveryStatus: 'failed', code: 'route_changed' });
    await run((tx) => retryRoutine(tx, subscription, failed.eventId, actor));
    await deliverRoutine(run, id, { fetch: send });
    expect(send).toHaveBeenCalledExactlyOnceWith(hook_url, expect.anything());
    await expect(call({ action: 'claim', delivery: id })).rejects.toThrow();
    const delivery = JSON.parse(String(send.mock.calls[0]?.[1]?.body)).id;
    expect(await call({ action: 'claim', delivery })).toMatchObject({ proceed: true });
  });

  it('ignores a stalled sender that returns while the eighth attempt is sending', async () => {
    const { run, id } = await setup('n8n');
    await run((tx) => tx.execute(sql`update routine_deliveries set attempts=6 where id=${id}`));
    const first = new Date(Date.now() + 1000);
    const later = new Date(+first + 301000);
    const attempt = () => run((tx) => routineAttempt(tx, id));
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.fn(async () => {
      await waiting;
      return ok();
    });
    const stale = deliverRoutine(run, id, { now: first, fetch: send });
    try {
      await expect.poll(() => send.mock.calls.length).toBe(1);
      expect(await run((tx) => sweepRoutines(tx, later))).toEqual([{ id }]);
      await deliverRoutine(run, id, {
        now: later,
        fetch: async () => {
          release();
          await stale;
          return new Response(null, { status: 503 });
        },
      });
    } finally {
      release();
      await stale;
    }
    expect(await attempt()).toMatchObject({
      deliveryStatus: 'failed',
      attemptNumber: 8,
      code: 'http_503',
    });
  });

  it('never repeats an in-flight send across an edit or moves its unknown result until Retry', async () => {
    const { run, id, subscription, call } = await setup('n8n');
    const now = new Date(Date.now() + 1000);
    const later = new Date(+now + 301000);
    const send = vi.fn<typeof fetch>(async () => {
      await run((tx) =>
        updateRoutine(tx, subscription, { config: { workflow: 'Changed' } }, actor),
      );
      await run((tx) => sweepRoutines(tx, later));
      return ok();
    });
    await deliverRoutine(run, id, { now, fetch: send });
    await deliverRoutine(run, id, { now: later, fetch: send });
    expect(send).toHaveBeenCalledOnce();
    const failed = await run((tx) => routineAttempt(tx, id));
    expect(failed).toMatchObject({ deliveryStatus: 'failed', code: 'outcome_unknown' });
    await expect(call({ ...claim, delivery: id })).rejects.toThrow();
    await run((tx) => retryRoutine(tx, subscription, failed.eventId, actor));
    await deliverRoutine(run, id, { fetch: ok });
    expect((await run((tx) => routineAttempt(tx, id))).deliveryStatus).toBe('success');
  });

  it('closes manual retry in Outbox after 13 days but still accepts a late claim on day 14', async () => {
    const { run, id, subscription, ws, call } = await setup('n8n');
    await deliverRoutine(run, id, { fetch: refused });
    const { eventId } = await run((tx) => routineAttempt(tx, id));
    const since = new Date(Date.now() - 20 * 86400000).toISOString();
    const receipt = async () =>
      (
        await run((tx) =>
          listOutbox(tx, { id, since }, { workspace: ws, agents: [], reader: owner }),
        )
      ).deliveries[0];
    expect((await receipt())?.retryExpired).toBeUndefined();
    await run((tx) =>
      tx.execute(
        sql`update routine_deliveries set created_at=now()-interval '13 days' where id=${id}`,
      ),
    );
    expect(await receipt()).toMatchObject({ status: 'failed', retryExpired: true });
    await expect(run((tx) => retryRoutine(tx, subscription, eventId, actor))).rejects.toThrow(
      /13 days/,
    );
    expect(await call({ ...claim, delivery: id })).toMatchObject({ proceed: true });
  });

  it('expires a long Retry-After at send time, including a job queued before expiry', async () => {
    const { run, id, call } = await setup('n8n');
    const send = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 429, headers: { 'Retry-After': '1296000' } }),
    );
    await deliverRoutine(run, id, { fetch: send });
    const row = await run((tx) => routineAttempt(tx, id));
    await deliverRoutine(run, id, { now: new Date(row.nextAttemptAt ?? ''), fetch: send });
    expect(send).toHaveBeenCalledOnce();
    expect(await run((tx) => routineAttempt(tx, id))).toMatchObject({
      deliveryStatus: 'failed',
      code: 'claim_expired',
      reason: expect.stringContaining('14 days'),
    });
    await run((tx) =>
      tx.execute(
        sql`update routine_deliveries set created_at=now()-interval '14 days' where id=${id}`,
      ),
    );
    await expect(call({ ...claim, delivery: id })).rejects.toThrow();
  });

  it('shows the receipt time, then the claim time, and no time for an unconfirmed delivery', async () => {
    const { run, id, call } = await setup('n8n');
    const time = async () =>
      (await run((tx) => listAutomations(tx, owner, { limit: 1 }))).runs[0]?.received_at;
    const finished = new Date(Date.now() + 60000);
    await deliverRoutine(run, id, { now: finished, fetch: ok });
    expect(Date.parse((await time()) ?? '')).toBe(+finished);
    await call({ ...claim, delivery: id });
    await run((tx) =>
      tx.execute(sql`update routine_deliveries set consumed_at='2026-01-03T11:00:00Z',
      finished_at='2026-01-03T11:00:02Z' where id=${id}`),
    );
    expect(await time()).toBe('2026-01-03T11:00:00.000000Z');
    await run((tx) =>
      tx.execute(
        sql`update routine_deliveries set consumed_at=null,status='failed' where id=${id}`,
      ),
    );
    expect(await time()).toBeNull();
    await run(async (tx) => {
      await tx.execute(
        sql`update workflow_dispatches set tenant='remote' where transport_id=${id}`,
      );
      await tx.execute(sql`insert into outbox_deliveries(tenant,destination_id,event_key,transport_id,first_at,last_at,state)
        select tenant,destination_id,event_key,transport_id,'2026-01-01','2026-01-02T12:00:00Z','received'
        from workflow_dispatches where transport_id=${id}`);
    });
    expect(await time()).toBe('2026-01-02T12:00:00.000000Z');
  });

  it('joins an accepted ChatGPT run, fences overlapping checks and surfaces failure', async () => {
    const { run, id, ws } = await setup('chatgpt_workspace_agent');
    await deliverRoutine(run, id, {
      fetch: async () =>
        Response.json(
          { conversation_url: 'https://chatgpt.com/c/demo', agent_trigger_run_id: 'apirun_12' },
          { status: 202 },
        ),
    });
    let checks = 0;
    const check: typeof fetch = async (target) => {
      checks++;
      expect(String(target)).toContain('/runs/apirun_12');
      return Response.json({ status: 'failed' });
    };
    const fenced: TenantRunner = (fn) =>
      run(async (tx) => {
        const result = await fn(tx);
        expect(await heldVaultFence(tx)).toBe('shared');
        return result;
      });
    await Promise.all([pollAutomation(fenced, id, check), pollAutomation(fenced, id, check)]);
    expect(checks).toBe(1);
    const page = await run((tx) => listAutomations(tx, owner, { limit: 20, state: 'failed' }));
    expect(page.runs).toHaveLength(1);
    expect(page.runs[0]).toMatchObject({ receipt: id, evidence: 'provider', executor: 'ChatGPT' });
    const selected = page.runs[0];
    if (!selected) throw Error('No run');
    expect(
      (await run((tx) => listAutomations(tx, owner, { id: selected.id, limit: 1 }))).runs,
    ).toEqual([selected]);
    expect(
      (await run((tx) => listAutomations(tx, owner, { id: randomUUID(), limit: 1 }))).runs,
    ).toHaveLength(0);
    const other = operationsAccess({ type: 'user', id: randomUUID() }, false, true);
    expect(
      (await run((tx) => listAutomations(tx, other, { id: selected.id, limit: 1 }))).runs,
    ).toHaveLength(0);
    const detail = await run((tx) => showRun(tx, owner, selected.id));
    expect(detail.session_url).toBe('https://chatgpt.com/c/demo');
    expect(detail.updates[0]).toMatchObject({ source: 'provider', state: 'failed' });
    const out = await run((tx) =>
      listOutbox(
        tx,
        { id },
        {
          workspace: ws,
          agents: [],
          memberNames: (ids) => resolveMemberIds(tx, ids, 'omit'),
          webhookReports: true,
          reader: owner,
        },
      ),
    );
    expect(out.deliveries[0]).toMatchObject({
      status: 'received',
      workflow: 'failed',
      issueKind: 'issue',
    });
  });
  for (const provider of ['n8n', 'zapier', 'discourse_workflows'] as const)
    it(`${provider} binds before HTTP response and ignores duplicate triggers`, async () => {
      const { call, run, id, key } = await setup(provider);
      const ref = {
        delivery: id,
        ...(provider === 'zapier' ? {} : { workflow_id: '71', execution_id: '1847' }),
      };
      let claimed = false;
      await deliverRoutine(run, id, {
        fetch: async (_u, init) => {
          const body = JSON.parse(String(init?.body));
          expect(body.id).toBe(id);
          const first = await call({ ...ref, action: 'claim' });
          claimed = first.proceed === true;
          return Response.json({ accepted: true });
        },
      });
      expect(claimed).toBe(true);
      expect(await call({ ...ref, action: 'claim' })).toMatchObject({ proceed: false });
      await expect(call({ ...ref, action: 'claim' }, owner)).rejects.toThrow();
      const report = {
        ...ref,
        action: 'checkpoint',
        checkpoint_id: 'welcome',
        step: 'step_1',
        state: 'waiting',
        reason: 'approval_required',
      };
      const answer = await call(report);
      expect(await call(report)).toEqual(answer);
      if (provider !== 'zapier') {
        const detail = await run((tx) => showRun(tx, owner, answer.run_id ?? ''));
        expect(detail.link).toBe(
          provider === 'n8n'
            ? 'https://flows.example.org/workflow/71/executions/1847'
            : 'https://forum.example.org/admin/plugins/discourse-workflows/workflows/71/executions/1847',
        );
      }
      expect((await run((tx) => summariseAttention(tx, owner))).requests).toBe(1);
      await expect(call({ ...report, state: 'failed' })).rejects.toThrow();
      await call({
        ...ref,
        action: 'checkpoint',
        checkpoint_id: 'final',
        step: 'step_1',
        state: 'completed',
        final: true,
      });
      expect((await run((tx) => summariseAttention(tx, owner))).requests).toBe(0);
      expect((await run((tx) => listAutomations(tx, owner, { limit: 10 }))).runs[0]).toMatchObject({
        state: 'completed',
        receipt: id,
      });
      await t.superuser.query('update api_keys set revoked_at=now() where id=$1', [key]);
      await expect(call({ action: 'verify' })).rejects.toThrow();
    });
  it('joins n8n errors by execution and keeps a lost HTTP response from repeating the action', async () => {
    const { run, id, call } = await setup('n8n');
    const ref = { workflow_id: '71', execution_id: '501' };
    await deliverRoutine(run, id, {
      fetch: async () => {
        await call({ ...ref, action: 'claim', delivery: id });
        throw Error('lost response');
      },
    });
    const delivery = await run((tx) =>
      tx.execute(sql`select status from routine_deliveries where id=${id}`),
    );
    expect(delivery.rows[0]?.status).toBe('success');
    const failure = {
      ...ref,
      action: 'checkpoint',
      state: 'failed',
      reason: 'unknown',
      checkpoint_id: 'execution_failed',
      final: true,
    };
    await expect(call({ ...failure, execution_id: '502' })).rejects.toThrow();
    const report = await call(failure);
    expect(await call(failure)).toEqual(report);
    expect((await run((tx) => summariseAttention(tx, owner))).issues).toBe(1);
  });
  it('rejects n8n execution reuse so delayed failures still refer to the original run', async () => {
    const { run, id, call } = await setup('n8n');
    const ref = { workflow_id: '71', execution_id: '180' };
    await deliverRoutine(run, id, { fetch: async () => Response.json({ ok: true }) });
    const first = await call({ ...ref, action: 'claim', delivery: id });
    await run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['github'], profile: { name: 'Another' } },
      }),
    );
    const [other] = await run((tx) => sweepRoutines(tx));
    if (!other) throw new Error('Expected another send');
    await deliverRoutine(run, other.id, { fetch: async () => Response.json({ ok: true }) });
    await expect(call({ ...ref, action: 'claim', delivery: other.id })).rejects.toThrow(
      /already bound/,
    );
    const error = await call({
      ...ref,
      action: 'checkpoint',
      state: 'failed',
      checkpoint_id: 'execution_failed',
      final: true,
    });
    expect(error.run_id).toEqual(first.run_id);
    const second = await call({ ...ref, execution_id: '181', action: 'claim', delivery: other.id });
    expect(second.proceed).toBe(true);
    expect(second.run_id).not.toEqual(first.run_id);
  });
  it('keeps every Discourse attempt within its limit, whatever the sweeps returned', async () => {
    const { run } = await setup('discourse_workflows', DISCOURSE_RUNS_PER_MINUTE * 2 + 1);
    const now = new Date(Date.now() + 1000);
    const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);
    expect(await run((tx) => sweepRoutines(tx, now))).toHaveLength(DISCOURSE_RUNS_PER_MINUTE);
    const queued = (
      await run((tx) => tx.execute<{ id: string }>(sql`select id from routine_deliveries`))
    ).rows;
    const accept = vi.fn<typeof fetch>(async () => Response.json({ accepted: true }));
    const drop = vi.fn<typeof fetch>(async () => Response.json({ success: true }));
    // Overlapping or late jobs are checked when they claim. Dropped runs count too.
    await Promise.all(queued.map((r) => deliverRoutine(run, r.id, { now, fetch: drop })));
    expect(drop).toHaveBeenCalledTimes(DISCOURSE_RUNS_PER_MINUTE);
    const attempts = await run((tx) => routineAttempts(tx, {}));
    expect(attempts.attempts.find((a) => a.code === 'not_started')?.reason).toMatch(
      /did not confirm that it started/,
    );
    // The next batch is queued for the moment the window clears.
    const next = await run((tx) => sweepRoutines(tx, at(45)));
    expect(next.map((r) => r.startAfter)).toEqual(Array(DISCOURSE_RUNS_PER_MINUTE).fill(15));
    await Promise.all(
      queued.map((r) => deliverRoutine(run, r.id, { now: at(59.999), fetch: accept })),
    );
    expect(accept).not.toHaveBeenCalled();
    await Promise.all(queued.map((r) => deliverRoutine(run, r.id, { now: at(60), fetch: accept })));
    expect(accept).toHaveBeenCalledTimes(DISCOURSE_RUNS_PER_MINUTE);
  });
  it('completes a Discourse run after its steps were cleared, and skipped sends use no allowance', async () => {
    const { run, id, call, subscription } = await setup(
      'discourse_workflows',
      DISCOURSE_RUNS_PER_MINUTE + 1,
    );
    const row = await run((tx) => routineRow(tx, subscription));
    await run((tx) =>
      updateRoutine(
        tx,
        subscription,
        {
          config: { ...row.providerConfig, steps: '' },
          filters: { 'member.created': { source: 'slack' } },
        },
        actor,
      ),
    );
    // The new filter excludes the queued GitHub events. None reached Discourse.
    const send = vi.fn<typeof fetch>(async () => Response.json({ accepted: true }));
    const waiting = (
      await run((tx) => tx.execute<{ id: string }>(sql`select id from routine_deliveries`))
    ).rows;
    for (const r of waiting) await deliverRoutine(run, r.id, { fetch: send });
    expect(send).not.toHaveBeenCalled();
    expect((await run((tx) => routineAttempt(tx, id))).code).toBe('filtered');
    await run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['slack'] },
      }),
    );
    const now = new Date(Date.now() + 1000);
    const [fresh] = await run((tx) => sweepRoutines(tx, now));
    expect(fresh).toEqual({ id: expect.not.stringMatching(id) });
    await deliverRoutine(run, fresh?.id ?? '', { now, fetch: send });
    expect(send).toHaveBeenCalledOnce();
    const ref = { delivery: fresh?.id, workflow_id: '71', execution_id: '5' };
    const claim = await call({ ...ref, action: 'claim' });
    expect(claim).toMatchObject({ proceed: true, steps: [] });
    await call({
      ...ref,
      action: 'checkpoint',
      checkpoint_id: 'step_1_done',
      state: 'completed',
      final: true,
    });
    expect((await run((tx) => showRun(tx, owner, claim.run_id ?? ''))).state).toBe('completed');
  });
  it('checks the workflow ID in a Discourse test and still reports a run whose claim reply was lost', async () => {
    const { run, id, call } = await setup('discourse_workflows');
    expect(await call({ action: 'verify', workflow_id: '71' })).toMatchObject({ ok: true });
    await expect(call({ action: 'verify', workflow_id: '72' })).rejects.toThrow(/another workflow/);
    const ref = { workflow_id: '71', execution_id: '9', delivery: id };
    const failure = {
      ...ref,
      action: 'checkpoint',
      checkpoint_id: 'execution_failed',
      state: 'failed',
      final: true,
    };
    await deliverRoutine(run, id, {
      fetch: async () => {
        // Nothing to report before the claim is saved.
        await expect(call(failure)).rejects.toThrow();
        await call({ ...ref, action: 'claim' });
        return Response.json({ success: true });
      },
    });
    await call(failure);
    expect((await run((tx) => listAutomations(tx, owner, { limit: 10 }))).runs[0]).toMatchObject({
      state: 'failed',
      receipt: id,
    });
  });
  it('keeps all topics on a partial edit and leaves out a run link that is too long to save', async () => {
    const { run, call, subscription } = await setup('discourse_workflows');
    await run((tx) => updateRoutine(tx, subscription, { topics: '*' }, actor));
    const folder = 'a'.repeat(330);
    await run((tx) =>
      updateRoutine(
        tx,
        subscription,
        {
          credentials: {
            token,
            endpoint: `https://forum.example.org/${folder}/workflows/webhooks/one`,
          },
        },
        actor,
      ),
    );
    expect((await run((tx) => routineRow(tx, subscription))).topics).toEqual(['*']);
    await run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['github'] },
      }),
    );
    const now = new Date(Date.now() + 1000);
    await run((tx) => sweepRoutines(tx, now));
    const [row] = (
      await run((tx) =>
        tx.execute<{ id: string }>(
          sql`select id from routine_deliveries where status='pending' order by created_at desc limit 1`,
        ),
      )
    ).rows;
    await deliverRoutine(run, row?.id ?? '', {
      now,
      fetch: async () => Response.json({ accepted: true }),
    });
    const claim = await call({
      action: 'claim',
      delivery: row?.id,
      workflow_id: '71',
      execution_id: '3',
    });
    expect(claim.proceed).toBe(true);
    expect((await run((tx) => showRun(tx, owner, claim.run_id ?? ''))).link).toBeNull();
  });
  it('neither creates nor sends n8n deliveries while workflows are off', async () => {
    const { run, id, ws } = await setup('n8n');
    vi.stubEnv('OCMGR_WORKFLOWS', 'off');
    try {
      let sent = 0;
      await deliverRoutine(run, id, {
        fetch: async () => {
          sent++;
          return Response.json({ ok: true });
        },
      });
      expect(sent).toBe(0);
      const row = await run((tx) =>
        tx.execute<{ status: string; error_code: string | null }>(
          sql`select status,error_code from routine_deliveries where id=${id}`,
        ),
      );
      expect(row.rows[0]).toEqual({ status: 'skipped', error_code: 'workflows_off' });
      await expect(
        t.db.tenant(ws, (tx) =>
          createRoutine(
            tx,
            {
              type: 'n8n',
              topics: ['member.created'],
              config: { workflow: 'Off', workflow_id: '9', reporter_key: randomUUID() },
              credentials: { token, endpoint: url },
            },
            actor,
          ),
        ),
      ).rejects.toThrow(/Workflow reporting is off/);
    } finally {
      vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    }
  });
  it('does not let a Zap undo an owner pause and lets the owner revoke an orphaned hook', async () => {
    const { ws, run, subscription, call } = await setup('zapier');
    const route = () => run((tx) => routineRow(tx, subscription));
    const first = await route();
    await run((tx) => enableRoutine(tx, subscription, false, actor));
    await call({ action: 'unsubscribe', hook_id: first.hookId });
    const second = await call({
      action: 'subscribe',
      hook_url: 'https://hooks.zapier.com/hooks/standard/123/replaced/',
    });
    expect((await route()).disabledAt).not.toBeNull();
    await call({ action: 'unsubscribe', hook_id: first.hookId });
    expect((await route()).hookId).toBe(second.hook_id);
    await run((tx) => enableRoutine(tx, subscription, true, actor));
    expect((await route()).disabledAt).toBeNull();
    const key = randomUUID();
    await t.superuser.query(
      "insert into api_keys(id,workspace_id,name,prefix,secret_hash,scopes,created_by_type) values($1::uuid,$2,'Replacement',$1::uuid::text,repeat(replace($1::uuid::text,'-',''),2),'{}','user')",
      [key, ws],
    );
    await run((tx) => updateRoutine(tx, subscription, { config: { reporter_key: key } }, actor));
    expect((await route()).hookId).toBeNull();
    expect((await route()).disabledAt).not.toBeNull();
    await expect(call({ action: 'verify' })).rejects.toThrow();
  });
  it('finds only due reads in a backlog and bounds indexed paging', async () => {
    const { subscription, run } = await setup('chatgpt_workspace_agent');
    const n = process.env.OCMGR_WORKFLOW_SCALE === '1' ? 1000000 : 10000;
    for (let offset = 0; offset < n; offset += 10000)
      await run(async (tx) => {
        await tx.execute(sql`insert into routine_deliveries(id,destination_id,event_id,status,check_after,provider_run)
 select 'rd_'||gen_random_uuid(),${subscription},gen_random_uuid()::text,'success',case when i%200=0 then now() end,'apirun_'||i from generate_series(${offset + 1}::int,${offset + 10000}::int) i`);
      });
    await run(async (tx) => {
      const start = performance.now();
      for (let i = 0; i < 10; i++) {
        const due = await tx.execute(
          sql`select id from routine_deliveries where workspace_id=${tx.workspaceId} and check_after<=now() order by check_after,id limit 100`,
        );
        expect(due.rows.length).toBe(Math.min(n / 200, 100));
      }
      const ms = (performance.now() - start) / 10;
      console.info('Due automation checks', n, ms, 'ms per page');
      expect(ms).toBeLessThan(250);
    });
  }, 480000);
});
