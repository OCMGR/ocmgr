import { act, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...SOURCE_FIXTURES[0],
            kind: 'piece:hubspot',
            connector: 'piece:hubspot',
            name: 'HubSpot',
            authKind: 'oauth2',
          },
        ],
      }),
    ),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        credentials: [],
        config: {
          hubspotPortalId: '123',
          secret: 'preserve-existing-secret',
          hubspotProperties: {
            contact: { title: 'custom_job_title' },
            company: { employees: 'enriched_employees' },
          },
        },
      }),
    ),
  );
});

it('edits saved custom mappings while preserving credentials and account configuration', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByText('Company properties'));
  const employees = screen.getByRole('textbox', { name: 'Company employees' });
  expect(employees).toHaveValue('enriched_employees');
  await user.clear(employees);
  await user.type(employees, 'ocmgr_employees');
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Mappings saved and access verified/);
  const body = recorded.find((row) => row.method === 'PATCH')?.body;
  expect(body).toMatchObject({
    config: {
      hubspotProperties: {
        contact: { title: 'custom_job_title' },
        company: { employees: 'ocmgr_employees' },
      },
    },
  });
  expect(Object.keys(body as object)).toEqual(['config', 'expected']);
  expect(Object.keys((body as { config: object }).config)).toEqual(['hubspotProperties']);
});

it('drops the verified message as soon as a saved mapping is edited', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByText('Company properties'));
  const employees = screen.getByRole('textbox', { name: 'Company employees' });
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Mappings saved and access verified/);
  await user.type(employees, '_v2');
  expect(screen.queryByText(/Mappings saved and access verified/)).toBeNull();
});

it('clearing an override explicitly restores the connector default', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByText('Company properties'));
  const employees = screen.getByRole('textbox', { name: 'Company employees' });
  await user.clear(employees);
  expect(employees).toHaveAttribute('placeholder', 'numberofemployees');
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Mappings saved and access verified/);
  expect(recorded.find((row) => row.method === 'PATCH')?.body).toMatchObject({
    config: {
      hubspotProperties: {
        company: { employees: 'numberofemployees' },
        contact: { title: 'custom_job_title' },
      },
    },
  });
});

it.each([{}, { hubspotProperties: { contact: { title: 'custom_job_title' } } }])(
  'saves valid defaults when mapping objects were absent: %j',
  async (config) => {
    server.use(
      http.get('/v1/connections/:id', () =>
        HttpResponse.json({ id: 'c1', credentials: [], config }),
      ),
    );
    const { user } = mountAt('/sources/c1?tab=settings');
    await screen.findByRole('region', { name: 'HubSpot enrichment mappings' });
    await user.click(screen.getByRole('button', { name: 'Save and verify' }));
    await screen.findByText(/Mappings saved and access verified/);
    const body = recorded.find((row) => row.method === 'PATCH')?.body;
    expect(body).toMatchObject({
      config: {
        hubspotProperties: {
          contact: { email: 'email' },
          company: { employees: 'numberofemployees' },
        },
      },
    });
    expect(JSON.stringify((body as { config: object }).config)).not.toContain(':null');
  },
);

it('refuses invalid internal property names before saving', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByText('Company properties'));
  const employees = screen.getByRole('textbox', { name: 'Company employees' });
  await user.clear(employees);
  await user.type(employees, 'My Company Property');
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Use HubSpot internal property names/);
  expect(recorded.some((row) => row.method === 'PATCH')).toBe(false);
});

it('reports saved mappings separately from a failed verification and clears the leave guard', async () => {
  server.use(
    http.post('/v1/connections/:id/verify', () =>
      HttpResponse.json(
        {
          error: { code: 'CONNECTOR', message: 'Read access unavailable. private-provider-detail' },
        },
        { status: 502 },
      ),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByText('Company properties'));
  await user.clear(screen.getByRole('textbox', { name: 'Company employees' }));
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(
    'Mappings saved. Verification failed. Check that HubSpot grants read access to contacts and companies.',
  );
  expect(document.body).not.toHaveTextContent('private-provider-detail');
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  expect(screen.queryByRole('dialog', { name: 'Unsaved changes' })).toBeNull();
});

it('keeps unsaved mappings guarded when the save fails', async () => {
  server.use(
    http.patch('/v1/connections/:id', () =>
      HttpResponse.json(
        {
          error: { code: 'UNAVAILABLE', message: 'Save unavailable.' },
        },
        { status: 503 },
      ),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByText('Company properties'));
  await user.clear(screen.getByRole('textbox', { name: 'Company employees' }));
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText('Save unavailable.');
  expect(recorded.some((row) => row.path.endsWith('/verify'))).toBe(false);
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  expect(await screen.findByRole('dialog', { name: 'Unsaved changes' })).toBeVisible();
});

it('does not expose mapping controls to non-owners', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'HubSpot', level: 2 });
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: 'HubSpot enrichment mappings' })).toBeNull(),
  );
});

it('saves explicit clear handling on its own, after saying what it can write', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const section = await screen.findByRole('region', { name: 'HubSpot explicit clears' });
  const save = screen.getByRole('button', { name: 'Save clear handling' });
  expect(save).toBeDisabled();
  expect(screen.queryByRole('note')).toBeNull();
  await user.click(screen.getByRole('checkbox', { name: /Stop showing values cleared/ }));
  expect(section).toHaveTextContent('even if that sink is now off');
  await user.click(save);
  await screen.findByText('Clear handling saved.');
  expect(recorded.filter((row) => row.method === 'PATCH').at(-1)?.body).toEqual({
    expected: { config: { crmClears: null } },
    config: { crmClears: 'retract' },
  });
  expect(recorded.filter((row) => row.method === 'POST')).toEqual([]);
});

it('keeps refreshed contact and company mappings alongside an edited company field', async () => {
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByText('Company properties'));
  const employees = screen.getByLabelText('Company employees');
  await user.clear(employees);
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        credentials: [],
        config: {
          hubspotProperties: {
            contact: { title: 'current_title' },
            company: { employees: 'enriched_employees', country: 'current_country' },
          },
        },
      }),
    ),
  );
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ['connection', 'c1'] });
  });
  await waitFor(() =>
    expect(screen.getByLabelText('Company country')).toHaveValue('current_country'),
  );
  expect(employees).toHaveValue('');
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Mappings saved and access verified/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject({
    config: {
      hubspotProperties: {
        contact: { title: 'current_title' },
        company: { employees: 'numberofemployees', country: 'current_country' },
      },
    },
  });
});
