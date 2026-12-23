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

test('reports an action for the mapped run and member without a contact lookup', async () => {
  const calls = [];
  const z = {
    request: async (req) => {
      calls.push(req);
      assert.equal(req.method, 'POST');
      assert.equal(req.url, `${b.authData.baseUrl}/v1/community-actions`);
      assert.equal(req.headers.Authorization, 'Bearer paired');
      return {
        status: 200,
        data: { ...req.body, id: 'action', member_name: 'private', history: [{}] },
      };
    },
  };
  const run_id = 'edb486bc-1979-4185-b607-f86b573e1de6';
  const member = '373717a1-745e-477b-a620-125202fc68e2';
  const input = {
    run_id,
    member_ref: `{{datum:${member}}}`,
    kind: 'welcome',
    state: 'attempted',
    action_key: 'welcome_email',
  };
  const send = (patch) =>
    creates.report_community_action.operation.perform(z, {
      ...b,
      inputData: { ...input, ...patch },
    });
  assert.deepEqual(await send({}), { id: 'action', run_id, kind: 'welcome', state: 'attempted' });
  const first = calls[0].body;
  assert.deepEqual(first, {
    run_id,
    member_id: member,
    kind: 'welcome',
    state: 'attempted',
    operation_key: first.operation_key,
    update_id: first.update_id,
  });
  assert.match(first.operation_key, /^[a-f0-9]{64}$/);
  assert.match(first.update_id, /^[a-f0-9]{64}$/);
  await send({ member_ref: member });
  assert.deepEqual(calls[1].body, first);
  await send({ state: 'succeeded' });
  await send({ update_key: 'second_attempt' });
  for (const i of [2, 3]) {
    assert.equal(calls[i].body.operation_key, first.operation_key);
    assert.notEqual(calls[i].body.update_id, first.update_id);
  }
  await send({ action_key: 'follow_up' });
  await send({ run_id: 'a54cdfc1-943f-4277-884b-be492b5d4c9f' });
  for (const i of [4, 5]) assert.notEqual(calls[i].body.operation_key, first.operation_key);
});

test('keeps samples inert and rejects contact connections and incomplete mappings before sending', async () => {
  const z = { errors: { Error }, request: async () => assert.fail('unexpected request') };
  const op = creates.report_community_action.operation;
  const sample = {
    run_id: creates.report_workflow_progress.operation.sample.id,
    member_ref: triggers.new_datum_event.operation.sample.member_ref,
    kind: 'welcome',
    state: 'succeeded',
    action_key: 'welcome',
  };
  assert.deepEqual(await op.perform(z, { ...b, inputData: sample }), op.sample);
  const id = '373717a1-745e-477b-a620-125202fc68e2';
  const live = { ...sample, run_id: id, member_ref: id };
  await assert.rejects(
    op.perform(z, { authData: { ...b.authData, automationRoute: '' }, inputData: live }),
    /report-only key/,
  );
  for (const patch of [
    { run_id: sample.run_id },
    { member_ref: sample.member_ref },
    { member_ref: undefined },
    { member_ref: `{{datum:${id}` },
    { action_key: ' ' },
  ])
    await assert.rejects(op.perform(z, { ...b, inputData: { ...live, ...patch } }), /Map Run ID/);
});

test('a refused run or member names the fields to check, and other refusals keep their own message', async () => {
  const id = '373717a1-745e-477b-a620-125202fc68e2';
  const refuse = (status, data) =>
    creates.report_community_action.operation.perform(
      { errors: { Error, HaltedError: Error }, request: async () => ({ status, data }) },
      {
        ...b,
        inputData: {
          run_id: id,
          member_ref: id,
          kind: 'welcome',
          state: 'succeeded',
          action_key: 'welcome',
        },
      },
    );
  const datum = (code, message) => ({ error: { code, message } });
  for (const message of ['Item unavailable.', `no member ${id} in this workspace`])
    await assert.rejects(refuse(404, datum('NOT_FOUND', message)), (error) => {
      assert.ok(error.message.startsWith(`${message} Check that Run ID `), error.message);
      assert.match(
        error.message,
        /Member reference .* same connection, and the destination must be on in Datum\.$/,
      );
      return true;
    });
  for (const [status, message] of [
    [404, 'no route POST /v1/community-actions'],
    [409, 'Operation already belongs to another action.'],
    [409, 'Update already recorded with another outcome.'],
  ])
    await assert.rejects(
      refuse(status, datum(status === 404 ? 'NOT_FOUND' : 'CONFLICT', message)),
      {
        message,
      },
    );
  // A proxy's 404 has no JSON body, or a body in its own shape.
  const generic = 'OCMGR request failed. Check the action input and instance health.';
  for (const [data, message] of [
    [undefined, generic],
    ['<html>Not found</html>', generic],
    [{ error: 'not found' }, generic],
    [{ message: 'Item unavailable.' }, 'Item unavailable.'],
    [datum('NOT_FOUND', ['Item unavailable.']), 'Item unavailable.'],
    [datum('OTHER', 'Item unavailable.'), 'Item unavailable.'],
    [
      datum('NOT_FOUND', 'Report not found in this workspace'),
      'Report not found in this workspace',
    ],
    [datum('NOT_FOUND', 'no member area at this address'), 'no member area at this address'],
  ])
    await assert.rejects(refuse(404, data), { message });
});
