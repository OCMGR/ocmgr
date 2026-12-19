import assert from 'node:assert/strict';
import test from 'node:test';
import { bindEvent, localReporter, progress } from './agent-reporting.mjs';

const ref = {
  subscription: 'sub_test',
  delivery: 'full.event.id',
  steps: ['execution', 'announcement'],
};
const hermes = {
  agent: 'Hermes',
  route: 'route',
  messageId: ref.delivery,
  session: 's',
  turn: 't',
};
const claw = { agent: 'OpenClaw', source: 'MCP', eventId: ref.delivery, job: 'j', run: 'r' };
const bind = (event) => bindEvent(ref, event, ref.subscription);
test('requires an exact dispatch, subscription and local turn even after restart', () => {
  assert.equal(bindEvent(ref, hermes, 'sub_other'), undefined);
  assert.equal(bind({ ...hermes, messageId: 'hook-notification' }), undefined);
  assert.equal(bind({ ...claw, run: null }), undefined);
  for (const event of [hermes, claw]) {
    const key = JSON.parse(JSON.stringify(bind(event)));
    const update = { ...event, result: 'completed', sequence: 2, body: 'private' };
    assert.equal(progress(key, { ...update, turn: 't2', run: 'r2' }), undefined);
    assert.equal(progress(key, { ...update, route: 'r2', source: 'other' }), undefined);
    assert.equal(JSON.stringify(progress(key, update)).includes('private'), false);
  }
});
test('distinguishes expiry from approval, silence from failure and execution from outreach', () => {
  const observe = (event, result, announcement) =>
    progress(bind(event), { ...event, result, sequence: 1, announcement });
  assert.equal(observe(hermes, 'approval').steps[0].reason, 'approval_required');
  assert.equal(observe(hermes, 'expired').steps[0].reason, 'timeout');
  assert.equal(observe(claw, 'completed', 'silent').steps[1].state, 'skipped');
  assert.equal(observe(claw, 'completed').state, 'running');
  assert.equal(observe(claw, 'completed', 'failed').state, 'failed');
  assert.deepEqual(
    observe(claw, 'completed', 'failed').steps.map((s) => s.state),
    ['completed', 'failed'],
  );
});
test('bounds the queue, serializes retries with identical IDs, and drops unrelated callbacks', async () => {
  const sent = [];
  const send = localReporter({
    capacity: 2,
    start: async () => ({ id: 'run' }),
    report: async (q) => {
      sent.push(q);
      if (sent.length === 1) throw new Error('transient');
    },
    transient: (e) => e.message === 'transient',
    delay: async () => {},
  });
  const key = bind(claw);
  const update = { ...claw, sequence: 1, result: 'started' };
  assert.equal(await send(key, { ...update, job: 'different' }), false);
  const first = send(key, update);
  const next = send(key, { ...update, sequence: 2, result: 'completed', announcement: 'accepted' });
  await assert.rejects(send(key, update), /busy/);
  await Promise.all([first, next]);
  assert.deepEqual(
    sent.map((x) => x.sequence),
    [1, 1, 2],
  );
  assert.deepEqual(sent[0], sent[1]);
});
