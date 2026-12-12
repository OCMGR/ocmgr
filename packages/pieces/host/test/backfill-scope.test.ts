import { expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector } from '../src/connector.js';
import { context, fakeRuntime } from './breadth-fakes.js';

it('refuses a saved Typeform parent queue after changing the form', async () => {
  const runtime = fakeRuntime((url) => {
    if (url === '/forms/oldForm')
      return { status: 200, body: { id: 'oldForm', title: 'Old form' } };
    if (url === '/forms/oldForm/responses')
      return {
        status: 200,
        body: {
          items: [
            {
              token: 'old-response',
              submitted_at: '2026-09-20T09:00:00Z',
              hidden: { member_id: 'old-person' },
            },
          ],
        },
      };
    return undefined;
  });
  const connector = createPieceConnector(pieceMapping('piece:typeform'), runtime);
  const ctx = context(
    connector.configSchema.parse({ form_id: 'oldForm', identity_field: 'member_id' }),
  );
  const first = await connector.backfill(ctx, null);
  expect(first.nextCursor).not.toBeNull();
  const cursor = connector.cursorSchema.parse(first.nextCursor);
  const changed = {
    ...ctx,
    config: connector.configSchema.parse({ form_id: 'newForm', identity_field: 'member_id' }),
  };
  await expect(connector.backfill(changed, cursor)).rejects.toThrow(/checkpoint|cursor/i);
  expect(runtime.asked.map((call) => call.url)).toEqual(['/forms/oldForm']);
});

it.each([{ identity_field: 'other_id' }, { email_field_ref: 'other_email' }])(
  'refuses changing response interpretation: %j',
  async (edit) => {
    const runtime = fakeRuntime(() => ({
      status: 200,
      body: { id: 'oldForm', title: 'Old form' },
    }));
    const connector = createPieceConnector(pieceMapping('typeform'), runtime);
    const config = connector.configSchema.parse({
      form_id: 'oldForm',
      identity_field: 'member_id',
      email_field_ref: 'work_email',
    });
    const first = await connector.backfill(context(config), null);
    await expect(
      connector.backfill(
        context({ ...config, ...edit }),
        connector.cursorSchema.parse(first.nextCursor),
      ),
    ).rejects.toThrow(/restart with --cursor null/);
    expect(runtime.asked).toHaveLength(1);
  },
);

it('continues unchanged fan-out with reordered settings and refreshed credentials, then restarts on null', async () => {
  const runtime = fakeRuntime((url) =>
    url.endsWith('/responses')
      ? {
          status: 200,
          body: {
            items: [
              {
                token: 'response-1',
                submitted_at: '2026-09-20T09:00:00Z',
                hidden: { member_id: 'person-1' },
              },
            ],
          },
        }
      : { status: 200, body: { id: url.split('/').at(-1), title: 'A form' } },
  );
  const connector = createPieceConnector(pieceMapping('typeform'), runtime);
  const first = await connector.backfill(
    context(connector.configSchema.parse({ form_id: 'oldForm', identity_field: 'member_id' })),
    null,
  );
  const same = context({
    identity_field: 'member_id',
    form_id: 'oldForm',
    enabled: true,
    connector: 'piece:typeform',
  });
  same.credentials = { ...same.credentials, access_token: 'refreshed-token' };
  const second = await connector.backfill(same, connector.cursorSchema.parse(first.nextCursor));
  expect(second.activities[0]?.identityExternalId).toBe('respondent:person-1');
  expect(connector.cursorSchema.parse(second.nextCursor).scope).toBe(
    connector.cursorSchema.parse(first.nextCursor).scope,
  );
  await connector.backfill(context({ ...same.config, form_id: 'newForm' }), null);
  expect(runtime.asked.map((call) => call.url)).toEqual([
    '/forms/oldForm',
    '/forms/oldForm/responses',
    '/forms/newForm',
  ]);
});

it('refuses positioned legacy checkpoints but accepts an unpositioned start', async () => {
  const runtime = fakeRuntime(() => ({ status: 200, body: { id: 'oldForm', title: 'A form' } }));
  const connector = createPieceConnector(pieceMapping('typeform'), runtime);
  const ctx = context(connector.configSchema.parse({ form_id: 'oldForm' }));
  for (const cursor of [
    { step: 1 },
    { step: 0, cursor: { queue: [{ id: 'old' }], parentDone: true } },
  ])
    await expect(connector.backfill(ctx, cursor)).rejects.toThrow(/unscoped/);
  expect(runtime.asked).toEqual([]);
  const first = await connector.backfill(ctx, { step: 0 });
  expect(connector.cursorSchema.parse(first.nextCursor).scope).toMatch(/^[a-f0-9]{64}$/);
});

it('refuses a changed reviewed recipe before interpreting a saved step', async () => {
  const runtime = fakeRuntime(() => ({ status: 200, body: { id: 'oldForm', title: 'A form' } }));
  const mapping = pieceMapping('typeform');
  const connector = createPieceConnector(mapping, runtime);
  const ctx = context(connector.configSchema.parse({ form_id: 'oldForm' }));
  const first = await connector.backfill(ctx, null);
  const changed = createPieceConnector(
    {
      ...mapping,
      piece: { ...mapping.piece, backfill: [...mapping.piece.backfill, ...mapping.piece.backfill] },
    },
    runtime,
  );
  await expect(
    changed.backfill(ctx, connector.cursorSchema.parse(first.nextCursor)),
  ).rejects.toThrow(/mapping changed/);
  expect(runtime.asked).toHaveLength(1);
});

it('binds HubSpot stream transitions to the property interpretation', async () => {
  const runtime = fakeRuntime(() => ({ status: 200, body: { results: [] } }));
  const connector = createPieceConnector(pieceMapping('hubspot'), runtime);
  const ctx = context(connector.configSchema.parse({ hubspotPortalId: '123' }));
  const first = await connector.backfill(ctx, null);
  const cursor = connector.cursorSchema.parse(first.nextCursor);
  expect(cursor.step).toBe(1);
  const changed = context(
    connector.configSchema.parse({
      hubspotPortalId: '123',
      hubspotProperties: { contact: { title: 'custom_title' } },
    }),
  );
  await expect(connector.backfill(changed, cursor)).rejects.toThrow(/checkpoint/);
  expect(runtime.asked).toHaveLength(1);
  expect((await connector.backfill(ctx, cursor)).nextCursor).toBeNull();
});

it('binds a direct vendor token to its subreddit and preserves unchanged continuation', async () => {
  const runtime = fakeRuntime((_url, query) => ({
    status: 200,
    body: { data: { children: [], after: query.after ? null : 't3_saved' } },
  }));
  const connector = createPieceConnector(pieceMapping('reddit'), runtime);
  const ctx = context(connector.configSchema.parse({ subreddit: 'original' }));
  const first = await connector.backfill(ctx, null);
  const cursor = connector.cursorSchema.parse(first.nextCursor);
  await expect(
    connector.backfill(context({ ...ctx.config, subreddit: 'replacement' }), cursor),
  ).rejects.toThrow(/checkpoint/);
  expect(runtime.asked).toHaveLength(1);
  expect((await connector.backfill(ctx, cursor)).nextCursor).toBeNull();
  expect(runtime.asked[1]?.query.after).toBe('t3_saved');
});

it.each([
  {
    kind: 'posthog',
    config: { projectId: '123' },
    edit: { presenceEnabled: true, presenceHost: 'community.example.com' },
  },
  { kind: 'hubspot', config: {}, edit: { hubspotPortalId: '123' } },
])('continues $kind after unrelated configuration writes', async ({ kind, config, edit }) => {
  const runtime = fakeRuntime((_url, query) => ({
    status: 200,
    body: {
      results: [],
      next:
        kind === 'posthog' && !query.offset
          ? 'https://us.posthog.com/api/projects/123/persons/?offset=100'
          : null,
    },
  }));
  const connector = createPieceConnector(pieceMapping(kind), runtime);
  const ctx = context(connector.configSchema.parse(config));
  const first = await connector.backfill(ctx, null);
  expect(first.nextCursor).not.toBeNull();
  await connector.backfill(
    context(connector.configSchema.parse({ ...ctx.config, ...edit })),
    connector.cursorSchema.parse(first.nextCursor),
  );
  expect(runtime.asked).toHaveLength(2);
});

it('continues Calendly when only webhook subscription props change', async () => {
  const runtime = fakeRuntime(() => ({ status: 200, body: { collection: [] } }));
  const connector = createPieceConnector(pieceMapping('calendly'), runtime);
  const config = connector.configSchema.parse({
    user: 'https://api.calendly.com/users/one',
    organization: 'https://api.calendly.com/organizations/one',
  });
  const first = await connector.backfill(context(config), null);
  expect(first.nextCursor).not.toBeNull();
  await connector.backfill(
    context({
      ...config,
      scope: 'organization',
    }),
    connector.cursorSchema.parse(first.nextCursor),
  );
  expect(runtime.asked).toHaveLength(2);
});
it('reads responses only for the selected Typeform form when resuming a parent page', async () => {
  const runtime = fakeRuntime(() => ({
    status: 200,
    body: { id: 'PriorForm', title: 'Previously selected form' },
  }));
  const connector = createPieceConnector(pieceMapping('typeform'), runtime);
  const ctx = context(connector.configSchema.parse({ form_id: 'NewForm' }));
  const first = await connector.backfill(ctx, null);
  await expect(
    connector.backfill(ctx, connector.cursorSchema.parse(first.nextCursor)),
  ).rejects.toThrow(/selected form/);
  expect(runtime.asked.map((call) => call.url)).toEqual(['/forms/NewForm']);
});
