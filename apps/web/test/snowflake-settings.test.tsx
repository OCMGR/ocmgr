import { act, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

function settings(config: Record<string, unknown>) {
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        credentials: ['programmaticAccessToken'],
        config,
      }),
    ),
  );
}
it('warns that erasures do not follow old tables', async () => {
  mountAt('/sources/c1?tab=settings');
  expect(await screen.findByRole('note')).toHaveTextContent(
    'personal rows in the old table stay there until you clear them by hand',
  );
});

beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...SOURCE_FIXTURES[0],
            kind: 'generic',
            connector: 'piece:snowflake',
            name: 'Snowflake',
            authKind: 'secret',
            direction: 'sink',
          },
        ],
      }),
    ),
  );
  settings({
    schema: 'ACCEPTANCE',
    table: 'TEST_MEMBERS',
    organisations_table: 'TEST_ORGS',
    account: 'organisation-account',
    database: 'TEST_DB',
    warehouse: 'TEST_WH',
    role: 'TEST_ROLE',
  });
});

it('updates only changed table settings and preserves credentials and SQL context', async () => {
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  const table = await screen.findByRole('textbox', { name: 'Members table' });
  queryClient.setQueryDefaults(['sinks'], { gcTime: Infinity });
  queryClient.setQueryData(['sinks'], { sinks: [] });
  expect(table).toHaveValue('TEST_MEMBERS');
  expect(screen.getByRole('textbox', { name: 'Organizations table' })).toHaveValue('TEST_ORGS');
  expect(screen.getByRole('button', { name: 'Save table settings' })).toBeDisabled();
  await user.clear(table);
  await user.type(table, 'TEST_MEMBERS_REPAIRED');
  await user.click(screen.getByRole('button', { name: 'Save table settings' }));
  await screen.findByText('Table settings saved. Verify each destination before sending records.');
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expected: { config: { table: 'TEST_MEMBERS' } },
    config: { table: 'TEST_MEMBERS_REPAIRED' },
  });
  expect(recorded.some((r) => r.path.endsWith('/verify'))).toBe(false);
  expect(screen.queryByLabelText('Programmatic access token')).toBeNull();
  expect(queryClient.getQueryState(['sinks'])?.isInvalidated).toBe(true);
});

it('preserves the effective organisation target when changing an implicit members table', async () => {
  settings({ table: 'ocmgr_members' });
  const { user } = mountAt('/sources/c1?tab=settings');
  const table = await screen.findByRole('textbox', { name: 'Members table' });
  expect(screen.getByRole('textbox', { name: 'Schema' })).toHaveValue('PUBLIC');
  expect(screen.getByRole('textbox', { name: 'Organizations table' })).toHaveValue(
    'OCMGR_ORGANISATIONS',
  );
  await user.clear(table);
  await user.type(table, 'NEW_MEMBERS');
  await user.click(screen.getByRole('button', { name: 'Save table settings' }));
  await screen.findByText('Table settings saved. Verify each destination before sending records.');
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expected: { config: { organisations_table: null, table: 'ocmgr_members' } },
    config: {
      table: 'NEW_MEMBERS',
      organisations_table: 'OCMGR_ORGANISATIONS',
    },
  });
});

it('shows a legacy organisation-only table accurately without changing it when editing the schema', async () => {
  settings({ table: 'LEGACY_ORGS' });
  const { user } = mountAt('/sources/c1?tab=settings');
  const schema = await screen.findByRole('textbox', { name: 'Schema' });
  expect(screen.getByRole('textbox', { name: 'Organizations table' })).toHaveValue('LEGACY_ORGS');
  await user.clear(schema);
  await user.type(schema, 'NEW_SCHEMA');
  await user.click(screen.getByRole('button', { name: 'Save table settings' }));
  await screen.findByText('Table settings saved. Verify each destination before sending records.');
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expected: { config: { schema: null } },
    config: { schema: 'NEW_SCHEMA' },
  });
});

it('refuses blank or qualified identifiers before sending a configuration update', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const table = await screen.findByRole('textbox', { name: 'Members table' });
  await user.clear(table);
  await user.click(screen.getByRole('button', { name: 'Save table settings' }));
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
  await user.type(table, 'OTHER.TABLE');
  await user.click(screen.getByRole('button', { name: 'Save table settings' }));
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});

it('keeps unsaved values after a server rejection and permits a corrected retry', async () => {
  let rejected = true;
  server.use(
    http.patch('/v1/connections/:id', async ({ request }) => {
      recorded.push({
        method: 'PATCH',
        path: '/v1/connections/c1',
        search: new URL(request.url).searchParams,
        body: await request.json(),
      });
      return rejected
        ? HttpResponse.json(
            {
              error: {
                code: 'CONFIG',
                message: 'Member and organisation tables must be separate.',
              },
            },
            { status: 400 },
          )
        : HttpResponse.json({
            id: 'c1',
            config: { table: 'TEST_MEMBERS', organisations_table: 'CORRECT_ORGS' },
          });
    }),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  const table = await screen.findByRole('textbox', { name: 'Organizations table' });
  await user.clear(table);
  await user.type(table, 'TEST_MEMBERS');
  await user.click(screen.getByRole('button', { name: 'Save table settings' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('tables must be separate');
  expect(table).toHaveValue('TEST_MEMBERS');
  rejected = false;
  await user.clear(table);
  await user.type(table, 'CORRECT_ORGS');
  await user.click(screen.getByRole('button', { name: 'Save table settings' }));
  await screen.findByText(/Table settings saved/);
});

it('guards unsaved table changes when leaving settings', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.type(await screen.findByRole('textbox', { name: 'Schema' }), '_NEW');
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  expect(await screen.findByRole('dialog', { name: 'Unsaved changes' })).toBeVisible();
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});

it('does not expose table configuration to non-owners', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'Snowflake', level: 2 });
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: 'Snowflake tables' })).toBeNull(),
  );
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});

it('preserves an explicit organizations table added while editing the members table', async () => {
  settings({ table: 'OCMGR_MEMBERS' });
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  const members = await screen.findByLabelText('Members table');
  await user.type(members, '_V2');
  settings({ table: 'OCMGR_MEMBERS', organisations_table: 'CRM_ORGS' });
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ['connection', 'c1'] });
  });
  await waitFor(() => expect(screen.getByLabelText('Organizations table')).toHaveValue('CRM_ORGS'));
  expect(members).toHaveValue('OCMGR_MEMBERS_V2');
  await user.click(screen.getByRole('button', { name: 'Save table settings' }));
  await screen.findByText(/Table settings saved/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expected: { config: { table: 'OCMGR_MEMBERS' } },
    config: { table: 'OCMGR_MEMBERS_V2' },
  });
});

it('keeps the accepted table name when the follow-up read fails', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const members = await screen.findByLabelText('Members table');
  await user.type(members, '_V2');
  let reread = false;
  server.use(
    http.get('/v1/connections/:id', () => {
      reread = true;
      return new HttpResponse(null, { status: 503 });
    }),
  );
  await user.click(screen.getByRole('button', { name: 'Save table settings' }));
  await screen.findByText(/Table settings saved/);
  await waitFor(() => expect(reread).toBe(true));
  expect(members).toHaveValue('TEST_MEMBERS_V2');
  expect(screen.getByRole('button', { name: 'Save table settings' })).toBeDisabled();
});
