import type { ConnectorContext } from '@ocmgr/core';
import { expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import type { PieceConfig, PieceRuntime } from '../src/connector.js';
import { runSinkLiveCheck, SinkLiveCheckOptions } from '../src/sink-live-check.js';
import { sinkMappingById } from '../src/sinks.js';

const field = 'OCMGR_Activity_90d__c';
const contact = '003000000000001AAA';
const ctx = {
  config: { account: 'fixture', database: 'CHECKS', warehouse: 'COMPUTE_WH', role: 'PUBLIC' },
  credentials: { access_token: 'probe-secret', instance_url: 'https://example.my.salesforce.com' },
  pieceStore: {},
} as unknown as ConnectorContext<PieceConfig>;
const describe = {
  fields: [
    {
      name: field,
      custom: true,
      nillable: true,
      createable: true,
      updateable: true,
      type: 'double',
    },
  ],
};
function fake(replies: unknown[]) {
  const calls: Record<string, unknown>[] = [];
  const runtime: PieceRuntime = {
    invoke: async (_mapping, invocation) => {
      calls.push(invocation.propsValue);
      if (replies.length === 0) throw new Error('unexpected call');
      return { ok: true, result: replies.shift(), store: {} };
    },
  };
  return { calls, runtime };
}
const response = (body: unknown, status = 200) => ({ status, body });
const run = (vendor: string, runtime: PieceRuntime, dryRun = false) =>
  runSinkLiveCheck(
    sinkMappingById(vendor),
    pieceMapping(vendor),
    { database: 'CHECKS' },
    SinkLiveCheckOptions.parse({ dryRun }),
    dryRun ? undefined : ctx,
    runtime,
  );

it.each(['hubspot', 'salesforce', 'snowflake'])(
  '%s dry run prints requests and never calls the piece',
  async (vendor) => {
    const vendorFake = fake([]);
    const result = await run(vendor, vendorFake.runtime, true);
    expect(result.ok).toBeNull();
    expect(result.steps.length).toBeGreaterThan(0);
    expect(
      result.steps.every((step) => step.status === 'planned' && step.received === undefined),
    ).toBe(true);
    expect(vendorFake.calls).toEqual([]);
  },
);
it('creates and reads back the HubSpot key, including the actual uniqueness flag', async () => {
  const vendor = fake([
    { response: { status: 404, body: {} } }, // pinned custom_api_call failsafe shape
    response({ name: 'ocmgr_member_id' }, 201),
    response({
      name: 'ocmgr_member_id',
      hasUniqueValue: true,
      echoed: 'probe-secret',
      access_token: 'anything',
    }),
  ]);
  const result = await run('hubspot', vendor.runtime);
  expect(result.ok).toBe(true);
  /*
   * The mapping's own `key_property_create`, not a property the probe invented.
   * A probe that posted only the key would leave an account `verify` could
   * never finish provisioning: `verify` creates after a 404, so it would find
   * the key, skip the batch, and every delivery would then be refused for one
   * of the eight properties nothing had made.
   */
  const create = sinkMappingById('hubspot').sink.key_property_create;
  if (create === undefined) throw new Error('the hubspot mapping must declare key_property_create');
  expect(vendor.calls[1]?.url).toEqual({ url: create.path });
  const named = (value: unknown) =>
    (value as { inputs: { name: string }[] }).inputs
      .map((input) => input.name.replace('{key_property}', 'ocmgr_member_id'))
      .sort();
  const sent = vendor.calls[1] as { body: { data: unknown } };
  expect(named(sent.body.data)).toEqual(named(create.body));
  const inputs = (sent.body.data as { inputs: { name: string }[] }).inputs;
  expect(inputs.map((input) => input.name)).toContain('ocmgr_merged_into');
  expect(inputs.find((input) => input.name === 'ocmgr_member_id')).toMatchObject({
    hasUniqueValue: true,
  });
  expect(result.steps.at(-1)?.received).toMatchObject({ body: { hasUniqueValue: true } });
  expect(JSON.stringify(result)).not.toContain('probe-secret');
  expect(JSON.stringify(result)).not.toContain('anything');
});
it.each([{}, { hasUniqueValue: false }])('fails HubSpot uniqueness evidence %j', async (flags) => {
  const vendor = fake([response({}), response({ name: 'ocmgr_member_id', ...flags })]);
  expect((await run('hubspot', vendor.runtime)).ok).toBe(false);
  expect(vendor.calls).toHaveLength(2); // existing property, no mutation
});
it.each([null, 7, undefined])(
  'proves Salesforce null clearing rather than assuming it: %s',
  async (cleared) => {
    const vendor = fake([
      response(describe),
      response({ success: true, id: contact }, 201),
      response({ [field]: 7 }),
      response({}, 204),
      response(cleared === undefined ? {} : { [field]: cleared }),
    ]);
    const result = await run('salesforce', vendor.runtime);
    expect(result.ok).toBe(cleared === null);
    expect(vendor.calls[1]?.body).toMatchObject({ data: { [field]: 7 } });
    expect(vendor.calls[3]).toMatchObject({
      method: 'PATCH',
      url: { url: expect.stringContaining(contact) },
      body: { data: { [field]: null } },
    });
    expect(vendor.calls).toHaveLength(5);
  },
);
it('refuses a non-nillable field before creating anything', async () => {
  const vendor = fake([response({ fields: [{ ...describe.fields[0], nillable: false }] })]);
  expect((await run('salesforce', vendor.runtime)).ok).toBe(false);
  expect(vendor.calls).toHaveLength(1);
});
it.each([true, false])(
  'Snowflake sends NULL personal fields and warehouse tombstone stamps: %s',
  async (success) => {
    const vendor = fake([{ success, rows_inserted: success ? 1 : 0 }]);
    const result = await run('snowflake', vendor.runtime);
    expect(result.ok).toBe(success);
    const columns = vendor.calls[0]?.table_column_values as Record<string, unknown>;
    expect(columns['"MEMBER_ID"']).toBe(result.probeId);
    expect(columns['"VERSION"']).toBe(result.probeId);
    expect(columns['"REDACTED"']).toBe(true);
    expect(Object.keys(columns).sort()).toEqual(
      [
        ...sinkMappingById('snowflake').fields.map((field) => `"${field.to.toUpperCase()}"`),
        '"VERSION"',
        '"REDACTED"',
      ].sort(),
    );
    expect(
      Object.entries(columns)
        .filter(([key]) => !['"MEMBER_ID"', '"VERSION"', '"REDACTED"'].includes(key))
        .every(([, value]) => value === null),
    ).toBe(true);
    expect(Object.keys(columns).length).toBeGreaterThan(1);
  },
);
it('marks sandbox failures failed without exposing exception prose', async () => {
  const result = await run('hubspot', {
    invoke: async () => {
      throw new Error('probe-secret');
    },
  });
  expect(result.ok).toBe(false);
  expect(result.steps[0]?.status).toBe('fail');
  expect(JSON.stringify(result)).not.toContain('probe-secret');
});
