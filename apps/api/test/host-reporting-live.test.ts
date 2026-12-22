/** Disposable host profiles only. See plugins/README.md for opt-in prerequisites. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey, schema } from '@ocmgr/db';
import { matchIdentities } from '@ocmgr/engine';
import {
  createOutpostClient,
  type EventsClient,
  mcpTenantId,
  type OutboxDelivery,
  publishMcpEvent,
  recordEventsDeliverySince,
  syncOutboxPage,
} from '@ocmgr/events';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness } from './harness.js';
import { bridge } from './host-reporting/bridge.js';
import { checkHostFixtures, Gateways } from './host-reporting/hosts.js';
import { localModel } from './host-reporting/model.js';
import { liveStack, NEW_OUTPOST, waitFor } from './outpost-live-stack.js';

// Only this test's private Outpost can reach the disposable callback proxy.
const receiver = vi.hoisted(() => ({ ca: Buffer.alloc(0) as Buffer }));
vi.mock('@ocmgr/egress', async (original) => {
  const real = await original<typeof import('@ocmgr/egress')>();
  return {
    ...real,
    assertPublicDestination: (url: string | URL, ...args: unknown[]) =>
      String(url).startsWith('https://host.docker.internal:19894/')
        ? Promise.resolve()
        : real.assertPublicDestination(url, args[0] as 'deny'),
  };
});
vi.mock('../../../packages/events/src/mcp-callback.js', async (original) => {
  const real = await original<typeof import('../../../packages/events/src/mcp-callback.js')>();
  return {
    ...real,
    verifyMcpCallback: real.createCallbackVerifier({
      validate: async (url) => {
        if (!url.href.startsWith('https://host.docker.internal:19894/'))
          throw new Error('Unexpected receiver');
      },
      fetch: async (url, init) =>
        new Promise<Response>((resolve, reject) => {
          const local = new URL(String(url));
          local.hostname = '127.0.0.1';
          const req = httpsRequest(
            local,
            {
              method: init?.method,
              headers: init?.headers as Record<string, string>,
              ca: receiver.ca,
              servername: 'host.docker.internal',
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c) => chunks.push(c));
              res.on('end', () =>
                resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500 })),
              );
            },
          );
          req.on('error', reject);
          req.end(String(init?.body));
        }),
    }),
  };
});

async function publish(h: ApiHarness, client: EventsClient, principal: string, token: string) {
  const ws = h.workspaceId,
    id = randomUUID();
  const pushed = await h.request('/community/v1/source/9101/user', {
    token,
    method: 'POST',
    body: JSON.stringify({ id, fullName: 'Test member', email: `${id}@example.com` }),
  });
  expect(pushed.ok).toBe(true);
  const event = (
    await h.json<{ events: { topic: string; id: string; payload: { member_id: string } }[] }>(
      '/v1/events',
    )
  ).events.find((e) => e.topic === 'member.created');
  assert(event);
  const published = await h.request('/v1/events/publish', {
    token: h.adminToken,
    method: 'POST',
    body: JSON.stringify({ event_id: event.id }),
  });
  expect(published.ok).toBe(true);
  await h.t.db.tenant(ws, async (tx) => {
    const ids = await tx
      .select()
      .from(schema.identities)
      .where(eq(schema.identities.memberId, event.payload.member_id));
    await matchIdentities(
      tx,
      ids.map((i) => i.id),
    );
  });
  await publishMcpEvent(
    (fn) => h.t.db.tenant(ws, fn),
    ws,
    event.id,
    principal,
    client,
    'https://ocmgr.test',
  );
  return event.id;
}
type Row = typeof OutboxDelivery._output;
async function inspect(h: ApiHarness, row: Row) {
  assert(row.runId);
  const run = await h.json<{
    receipt_id: string;
    executions: unknown[];
    updates: { state: string; steps: { key: string; state: string; reason?: string }[] }[];
  }>(`/v1/workflow-runs/${row.runId}`);
  expect(run.receipt_id).toBe(row.id);
  expect(run.executions).toHaveLength(1);
  return run.updates;
}
it.runIf(process.env.OCMGR_HOST_REPORTING_LIVE === '1')(
  'tracks signed deliveries through real gateways, decisions, retries, chat and triage',
  async () => {
    const { outboxBrowser } = await import('../../web/scripts/outbox-live.js');
    await checkHostFixtures();
    const webRoot = join(import.meta.dirname, '../../web/dist');
    expect(existsSync(join(webRoot, 'index.html')), 'Build @ocmgr/web first').toBe(true);
    let client: EventsClient;
    const h = await apiHarness({ auth: true, webRoot, eventsClient: () => client });
    const ws = h.workspaceId,
      stack = liveStack();
    const dir = mkdtempSync(join(tmpdir(), 'datum-host-'));
    const g = new Gateways(dir, ws, h.token);
    const model = localModel();
    let b: ReturnType<typeof bridge> | undefined;
    const proxies: ReturnType<typeof bridge>['api'][] = [];
    let ui: Awaited<ReturnType<typeof outboxBrowser>> | undefined;
    try {
      execFileSync('sh', [join(import.meta.dirname, 'host-reporting/certificates.sh')], {
        cwd: dir,
      });
      receiver.ca = readFileSync(join(dir, 'cert.pem'));
      const gateway = bridge(h, dir);
      b = gateway;
      await stack.prepare(h.t);
      // Verification comes from this process, delivery from Outpost. Binding
      // each address also checks the bridge port before either host starts.
      for (const address of new Set(['127.0.0.1', stack.callbackAddress()])) {
        const proxy = gateway.makeProxy();
        proxies.push(proxy);
        proxy.listen(19894, address);
        await once(proxy, 'listening');
      }
      gateway.api.listen(19895, '127.0.0.1');
      model.server.listen(19898, '127.0.0.1');
      await h.t.db.tenant(ws, (tx) => recordEventsDeliverySince(tx));
      Object.assign(stack.env, {
        SSL_CERT_FILE: '/receiver-ca.pem',
        LOG_BATCH_THRESHOLD_SECONDS: '1',
        RETRY_INTERVAL_SECONDS: '5',
        TELEMETRY_DISABLED: 'true',
        OTEL_TRACES_EXPORTER: 'none',
        OTEL_LOGS_EXPORTER: 'none',
      });
      stack.migrate(NEW_OUTPOST);
      await stack.serve('allow', '', NEW_OUTPOST, [
        '-v',
        `${join(dir, 'cert.pem')}:/receiver-ca.pem:ro`,
      ]);
      client = createOutpostClient({ url: stack.url, apiKey: stack.apiKey });
      client.assertMcpDelivery = async () => {};
      console.info('Registering Hermes and OpenClaw');
      await g.startChat();
      await g.startHermes();
      await g.stop('hermes');
      const jobId = await g.claw();
      await waitFor(async () => !!gateway.subs.OpenClaw && !!gateway.subs.Hermes);
      await g.stop('claw');
      const { Hermes, OpenClaw } = gateway.subs;
      assert(Hermes && OpenClaw && jobId);
      const restart = async () => {
        await g.startHermes(Hermes);
        await g.claw({ jobId, subscription: OpenClaw });
      };
      for (const agent of ['OpenClaw', 'Hermes'] as const) {
        const steps: { key: string; label: string; optional?: boolean }[] = [
          { key: 'execution', label: 'Run agent' },
        ];
        if (agent === 'OpenClaw')
          steps.push({ key: 'announcement', label: 'Announce in chat', optional: true });
        const r = await h.request(`/v1/events/subscriptions/${gateway.subs[agent]}/reporting`, {
          method: 'PUT',
          body: JSON.stringify({
            enabled: true,
            plan: { agent, name: `Welcome ${agent}`, steps },
          }),
        });
        expect(r.ok).toBe(true);
      }
      await restart();
      const subs = await h.t.db.tenant(ws, (tx) => tx.select().from(schema.mcpSubscriptions));
      expect(subs).toHaveLength(2);
      assert(subs[0]);
      const principal = subs[0].principal;
      const other = await h.t.db.tenant(ws, (tx) =>
        createApiKey(tx, { name: 'other', scopes: ['read', 'write'], createdBy: { type: 'user' } }),
      );
      assert(h.signIn);
      const cookies = await h.signIn('owner@example.test', { workspaceId: ws, role: 'owner' });
      const browser = await outboxBrowser((path, init) => h.request(path, { ...init, cookies }));
      ui = browser;
      const attention = async () =>
        (
          await h.json<{ items: { id: string; kind: string; state: string; reason: string }[] }>(
            '/v1/attention',
          )
        ).items;
      const trigger = async () => {
        const event = await publish(h, client, principal, other.token);
        const rows = async () =>
          (await h.json<{ deliveries: Row[] }>(`/v1/events/outbox?eventId=${event}`)).deliveries;
        return { event, rows };
      };
      const received = async (rows: () => Promise<Row[]>, workflow: string) => {
        await waitFor(async () => {
          await syncOutboxPage(h.t.db, client, ws, mcpTenantId(ws, principal), new Date());
          const page = await rows();
          return (
            page.length === 2 &&
            page.every((r) => r.status === 'received') &&
            page.some((r) => r.workflow === workflow)
          );
        });
      };
      const signal = (file: string) => join(dir, 'hermes', file);
      const exerciseDecision = async (answer: 'once' | 'deny' | 'formal', chatDown = false) => {
        console.info('Testing decision', answer);
        const clarification = answer === 'formal';
        model.ask(clarification ? 'clarify' : 'approval');
        const { event, rows } = await trigger();
        await waitFor(async () => existsSync(signal('pending')), 90000);
        await received(rows, 'waiting');
        const pair = await rows();
        const request = pair.find((r) => r.destinationId === Hermes);
        assert(request);
        expect(request).toMatchObject({
          result: 'needs_input',
          issueKind: 'request',
          attention_reasons: ['input'],
          code: '202',
        });
        expect((await attention()).find((i) => i.id === request.issueId)).toMatchObject({
          kind: 'request',
          reason: clarification ? 'input_required' : 'approval_required',
        });
        console.info('Checking request and receipt');
        if (answer === 'once') {
          await waitFor(async () => gateway.reports.length >= 2);
          expect(
            gateway.reports[0] === gateway.reports[1],
            'retry must reuse the identical report',
          ).toBe(true);
          expect(gateway.replay.size).toBe(2);
          for (const forward of gateway.replay.values()) {
            const r = await forward();
            expect([200, 202, 409]).toContain(r.status);
            await r.body?.cancel();
          }
          await browser.openRequest(request.id);
        }
        if (answer === 'deny') {
          expect(gateway.offline.size).toBe(0);
          expect(pair.map((d) => d.attempts)).toEqual([2, 2]);
        }
        writeFileSync(signal('answer'), answer);
        await waitFor(async () => existsSync(signal('outcome')));
        expect(readFileSync(signal('outcome'), 'utf8')).toBe(answer);
        for (const f of ['pending', 'outcome']) unlinkSync(signal(f));
        if (answer === 'once') await browser.completed();
        await waitFor(
          async () =>
            (await rows()).every(
              (r) =>
                r.workflow === (chatDown && r.destinationId === OpenClaw ? 'failed' : 'completed'),
            ),
          90000,
        );
        const final = await rows();
        expect(final).toHaveLength(2);
        const hermes = final.find((r) => r.destinationId === Hermes);
        assert(hermes);
        expect(hermes).toMatchObject({
          id: request.id,
          runId: request.runId,
          result: 'completed',
          attention_reasons: [],
        });
        expect((await inspect(h, hermes)).map((u) => u.state)).toEqual([
          'running',
          'waiting',
          'running',
          'completed',
        ]);
        expect((await attention()).some((i) => i.id === request.issueId)).toBe(false);
        const claw = final.find((r) => r.destinationId === OpenClaw);
        assert(claw);
        expect(claw).toMatchObject({
          code: '200',
          result: chatDown ? 'workflow_failed' : 'completed',
          attention_reasons: chatDown ? ['workflow'] : [],
        });
        expect(await inspect(h, claw)).toMatchObject([
          {
            steps: [
              { key: 'execution', state: 'completed' },
              { key: 'announcement', state: chatDown ? 'failed' : 'completed' },
            ],
          },
        ]);
        // The hook's own configuration and event name the page this run opens at.
        const [reported] = await h.t.db.tenant(ws, (tx) =>
          tx
            .select({ host: schema.workflowRuns.hostRun })
            .from(schema.workflowRuns)
            .where(eq(schema.workflowRuns.id, claw.runId ?? '')),
        );
        expect(reported?.host).toEqual({
          address: 'https://claw.example.com',
          job: expect.any(String),
          run: expect.stringMatching(/^event:[0-9a-f]{64}$/),
        });
        if (!chatDown) await waitFor(async () => g.messages.length >= (answer === 'once' ? 1 : 2));
        else {
          expect((await attention()).find((i) => i.id === claw.issueId)?.kind).toBe('issue');
          assert(claw.runId);
          await browser.resolve(event, claw.id, claw.runId);
          expect((await attention()).some((i) => i.id === claw.issueId)).toBe(false);
        }
      };
      await exerciseDecision('once');
      console.info('Testing failed model calls before recovery');
      model.rejectRequests(true);
      const rejected = await trigger();
      await received(rejected.rows, 'failed');
      await waitFor(
        async () => (await rejected.rows()).every((r) => r.workflow === 'failed'),
        90000,
      );
      for (const row of await rejected.rows()) {
        expect(row).toMatchObject({ result: 'check_outcome', attention_reasons: ['workflow'] });
        expect((await inspect(h, row)).at(-1)?.steps).toMatchObject([
          { key: 'execution', state: 'failed' },
        ]);
      }
      model.rejectRequests(false);
      await Promise.all([g.stop('hermes'), g.stop('claw')]);
      await restart();
      gateway.offline.add('Hermes');
      gateway.offline.add('OpenClaw');
      await exerciseDecision('deny');
      // A host can finish and send a message without the reporter having
      // permission to write. The delivery alone must never imply success.
      console.info('Testing missing report');
      gateway.reporting.refuse = true;
      const missing = await trigger();
      await waitFor(async () => gateway.reporting.refused > 0);
      await received(missing.rows, 'completed');
      const receipts = await missing.rows();
      expect(receipts.find((r) => r.destinationId === OpenClaw)).toMatchObject({
        workflow: 'no_update',
        runId: null,
      });
      expect(receipts.find((r) => r.destinationId === Hermes)?.workflow).toBe('completed');
      const missingReceipt = receipts.find((r) => r.destinationId === OpenClaw);
      assert(missingReceipt);
      await browser.missing(missingReceipt.id);
      gateway.reporting.refuse = false;
      await waitFor(async () => g.messages.length >= 3);
      g.stopChat();
      await exerciseDecision('formal', true);
      expect(g.messages).toHaveLength(3);
      expect(g.messages.every((s) => s.includes('Test welcome drafted.'))).toBe(true);
      const all = (await h.json<{ deliveries: Row[] }>('/v1/events/outbox')).deliveries;
      expect(all).toHaveLength(10);
      expect(new Set(all.map((row) => row.runId).filter(Boolean)).size).toBe(9);
      const runs = (await h.json<{ runs: { state: string }[] }>('/v1/automations')).runs;
      expect(runs.filter((r) => r.state !== 'no_update')).toHaveLength(9);
      expect(gateway.reporting.refused).toBe(1);
    } finally {
      try {
        await Promise.all([ui?.close(), g.close()]);
      } finally {
        for (const proxy of proxies) proxy.close();
        b?.api.close();
        model.server.close();
        stack.close();
        await h.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  },
  600000,
);
