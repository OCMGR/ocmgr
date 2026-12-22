import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import plugin, { hostRun, observation } from '../plugins/openclaw/index.mjs';
import { findDelivery } from '../plugins/openclaw/receipt.mjs';
import { progress } from '../plugins/openclaw/reporting.mjs';

const jobId = 'welcome';
const subscription = `sub_${'a'.repeat(64)}`;
const delivery = `mcp.workspace.message.${subscription}`;
const runId = `event:${'f'.repeat(64)}`;
const job = {
  id: jobId,
  schedule: { kind: 'event', source: 'mcp-events', options: { server: 'datum' } },
};
const event = { action: 'finished', jobId, job, runId, status: 'ok', summary: 'private message' };
const cfg = { jobId, subscription };

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'datum-automation-'));
  mkdirSync(join(root, 'state'));
  const file = join(root, 'state', 'openclaw.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE channel_ingress_events (channel_id TEXT, lane_key TEXT, status TEXT, completed_metadata_json TEXT);
    CREATE TABLE cron_run_receipts (receipt_id TEXT PRIMARY KEY, job_id TEXT, request_run_id TEXT);
  `);
  db.prepare('INSERT INTO cron_run_receipts VALUES(?,?,?)').run('r', jobId, runId);
  const add = (eventId, receiptId) =>
    db
      .prepare("INSERT INTO channel_ingress_events VALUES('mcp-events',?,'completed',?)")
      .run(jobId, JSON.stringify({ jobId, eventId, receiptId }));
  add(delivery, 'r');
  add('other', 'other');
  return { file, root, add };
}

test('joins the exact native receipt and ignores ambiguous or unrelated matches', (t) => {
  const { file, add } = store(t);
  assert.equal(findDelivery(file, jobId, runId), delivery);
  assert.equal(findDelivery(file, jobId, 'other'), undefined);
  assert.equal(findDelivery(file, 'other', runId), undefined);
  add('duplicate', 'r');
  assert.equal(findDelivery(file, jobId, runId), undefined);
});

test('keeps execution separate from announcement and refuses unrelated subscriptions', () => {
  const update = (details) => progress(...observation({ ...event, ...details }, cfg, delivery));
  assert.equal(observation(event, cfg, `${delivery}2`), undefined);
  assert.equal(observation({ ...event, status: 'new' }, cfg, delivery), undefined);
  assert.equal(update({ deliveryStatus: 'unknown' }).state, 'running');
  assert.equal(update({ deliveryStatus: 'not-delivered' }).state, 'running');
  assert.equal(update({ deliveryStatus: 'delivered' }).steps[1].state, 'completed');
  assert.equal(update({ deliveryStatus: 'not-requested' }).steps[1].state, 'skipped');
  assert.equal(
    update({ deliveryStatus: 'not-delivered', deliveryError: 'private error' }).state,
    'failed',
  );
  assert.equal(update({ status: 'error' }).state, 'failed');
  assert.equal(update({ status: 'skipped' }).state, 'skipped');
  assert.equal(
    update({ deliveryStatus: 'not-delivered', completionStatus: 'failed' }).state,
    'failed',
  );
  assert.equal(
    update({
      deliveryStatus: 'not-delivered',
      deliverySuppressionReason: 'silent',
      completionStatus: 'succeeded',
    }).steps[1].state,
    'skipped',
  );
});

test('describes the run page only when the gateway has a public address', () => {
  const at = (gateway, details = {}) => hostRun({ ...event, ...details }, { gateway });
  const publicOrigin = 'https://gateway.example.com';
  const ids = { job: jobId, run: runId };
  assert.deepEqual(at({ publicOrigin }), { address: publicOrigin, ...ids });
  for (const basePath of ['/openclaw', 'openclaw/'])
    assert.deepEqual(at({ publicOrigin, controlUi: { basePath } }), {
      address: `${publicOrigin}/openclaw`,
      ...ids,
    });
  assert.equal(hostRun(event, undefined), undefined);
  assert.equal(at({}), undefined);
  assert.equal(at({ publicOrigin: 'http://127.0.0.1:18789' }), undefined);
  assert.equal(at({ publicOrigin: 'https://user:secret@gateway.example.com' }), undefined);
  assert.equal(at({ publicOrigin, controlUi: { enabled: false } }), undefined);
  for (const basePath of ['/a b', '/a/../b', '..', 1, { toString: null }])
    assert.equal(at({ publicOrigin, controlUi: { basePath } }), undefined);
  for (const value of [undefined, 1, '', 'two words', 'a'.repeat(201)]) {
    assert.equal(at({ publicOrigin }, { jobId: value }), undefined);
    assert.equal(at({ publicOrigin }, { runId: value }), undefined);
  }
});

test('host callback sends only a minimal authenticated report and never retries a permanent failure', async (t) => {
  const { root } = store(t);
  const calls = [],
    logs = [];
  const hooks = {};
  const host = {
    pluginConfig: { server: 'datum', jobs: [cfg] },
    on: (name, fn) => {
      hooks[name] = fn;
    },
    runtime: { state: { resolveStateDir: () => root } },
    logger: { warn: (line) => logs.push(line) },
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: url.href, ...init });
    return new Response('private server response', { status: calls.length === 1 ? 503 : 403 });
  });
  process.env.DATUM_MCP_API_KEY = 'private fixture';
  process.env.DATUM_REPORTING_ORIGIN = 'http://example.org';
  assert.throws(() => plugin.register(host));
  process.env.DATUM_REPORTING_ORIGIN = 'https://example.org';
  plugin.register(host);
  const send = hooks.cron_changed;
  await send({ ...event, action: 'started' });
  await send({ ...event, runId: 'manual' });
  await send({ ...event, job: { ...job, schedule: { kind: 'cron' } } });
  await send({
    ...event,
    job: { ...job, schedule: { ...job.schedule, options: { server: 'unrelated' } } },
  });
  assert.equal(calls.length, 0);
  await send(
    { ...event, deliveryStatus: 'delivered' },
    { config: { gateway: { publicOrigin: 'https://gateway.example.com', auth: 'private' } } },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, calls[1].body);
  assert.equal(calls[0].redirect, 'error');
  assert.equal(calls[0].url, 'https://example.org/v1/workflow-runs');
  assert.equal(calls[0].headers.authorization, 'Bearer private fixture');
  const body = JSON.parse(calls[0].body);
  assert.equal(body.delivery, delivery);
  assert.equal(body.subscription, subscription);
  assert.equal(body.reporting_host, 'OpenClaw');
  assert.deepEqual(body.host_run, {
    address: 'https://gateway.example.com',
    job: jobId,
    run: runId,
  });
  const { update } = body;
  assert.equal(update.state, 'completed');
  assert.equal('run_id' in update, false);
  assert.equal(update.steps.length, 2);
  assert.equal(JSON.stringify([body, update, logs]).includes('private'), false);
  assert.equal(logs.length, 1);
  await send(
    { ...event, deliveryStatus: 'delivered' },
    {
      config: {
        gateway: {
          publicOrigin: 'https://gateway.example.com',
          controlUi: { basePath: { toString: null } },
        },
      },
    },
  );
  const fallback = JSON.parse(calls[2].body);
  assert.equal('host_run' in fallback, false);
  assert.deepEqual(fallback.update, update);
});
