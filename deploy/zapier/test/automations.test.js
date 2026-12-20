const test = require('node:test');
const assert = require('node:assert/strict');
const { triggers, creates, authentication } = require('../operations');
const b = {
  authData: {
    baseUrl: 'https://community.example.org',
    apiKey: 'paired',
    automationRoute: 'cr_example',
  },
  targetUrl: 'https://hooks.zapier.com/hooks/standard/123/test/',
  cleanedRequest: {
    id: 'rd_delivery',
    subscription: 'cr_example',
    topic: 'member.created',
    secret: 'never',
  },
};
test('REST hook consumes one delivery, reports progress and unsubscribes without exposing unrelated fields', async () => {
  const calls = [];
  let proceed = true;
  const z = {
    request: async (req) => {
      calls.push(req.body);
      assert.equal(req.headers.Authorization, 'Bearer paired');
      return { status: 200, data: { hook_id: 'hook', run_id: 'run', proceed } };
    },
  };
  const t = triggers.new_datum_event.operation;
  await authentication.test(z, b);
  const subscribeData = await t.performSubscribe(z, b);
  assert.equal(subscribeData.id, 'hook');
  assert.equal((await t.performList(z, b))[0].id, 'sample_delivery');
  b.subscribeData = subscribeData;
  b.cleanedRequest.signature = require('node:crypto')
    .createHmac('sha256', subscribeData.id)
    .update(JSON.stringify(['rd_delivery', 'cr_example', 'member.created', null, null, null]))
    .digest('hex');
  assert.deepEqual(
    await t.perform(z, { ...b, cleanedRequest: { ...b.cleanedRequest, member_ref: 'changed' } }),
    [],
  );
  const [event] = await t.perform(z, b);
  assert.equal(event.id, 'rd_delivery');
  assert.equal(event.secret, undefined);
  proceed = false;
  assert.deepEqual(await t.perform(z, b), []);
  for (const name of ['report_workflow_progress', 'finish_workflow'])
    await creates[name].operation.perform(z, {
      ...b,
      inputData: { delivery: event.id, state: 'completed', step: 'step_1' },
    });
  await t.performUnsubscribe(z, { ...b, subscribeData });
  assert.deepEqual(
    calls.map((x) => x.action),
    ['verify', 'subscribe', 'claim', 'claim', 'checkpoint', 'checkpoint', 'unsubscribe'],
  );
  assert.equal(calls[4].checkpoint_id, 'step_1_completed');
  assert.equal(calls[5].final, true);
  for (const reason of ['input_required', 'approval_required', 'approval_required'])
    await creates.report_workflow_progress.operation.perform(z, {
      ...b,
      inputData: { delivery: event.id, state: 'waiting', step: 'step_1', reason },
    });
  assert.notEqual(calls[7].checkpoint_id, calls[8].checkpoint_id);
  assert.equal(calls[8].checkpoint_id, calls[9].checkpoint_id);
  assert.equal(calls[6].hook_id, 'hook');
});
