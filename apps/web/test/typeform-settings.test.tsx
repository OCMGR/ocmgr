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
          { ...SOURCE_FIXTURES[0], kind: 'generic', connector: 'piece:typeform', name: 'Typeform' },
        ],
      }),
    ),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        credentials: ['access_token'],
        config: {
          form_id: 'OldForm1',
          email_field_ref: 'old_email',
          identity_field: 'member_id',
          enabled: true,
        },
      }),
    ),
    http.get('/v1/connections/:id/discover', ({ request }) => {
      const form = new URL(request.url).searchParams.get('resource_id');
      return HttpResponse.json({
        targets: [],
        details: {
          forms: [
            { id: 'OldForm1', name: 'Previous survey' },
            { id: 'NewForm2', name: 'New survey' },
          ],
          page: 1,
          hasMore: false,
          ...(form
            ? {
                form: {
                  id: form,
                  name: form === 'OldForm1' ? 'Previous survey' : 'New survey',
                  emailQuestions: [
                    { ref: form === 'OldForm1' ? 'old_email' : 'new_email', name: 'Contact email' },
                  ],
                },
              }
            : {}),
        },
      });
    }),
  );
});

it('changes a saved form with discovery, clears old identity fields and preserves other settings', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('option', { name: 'Contact email' });
  expect(screen.getByLabelText('Form')).toHaveValue('OldForm1');
  expect(screen.getByLabelText('Email question')).toHaveValue('old_email');
  await user.selectOptions(screen.getByLabelText('Form'), 'NewForm2');
  await screen.findByRole('option', { name: 'Contact email' });
  expect(screen.getByLabelText('Email question')).toHaveValue('');
  await user.selectOptions(screen.getByLabelText('Email question'), 'new_email');
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Selection saved and access verified/);
  expect(
    recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/connections/c1')?.body,
  ).toEqual({
    config: { form_id: 'NewForm2', email_field_ref: 'new_email', identity_field: null },
    expected: {
      config: {
        form_id: 'OldForm1',
        email_field_ref: 'old_email',
        identity_field: 'member_id',
        form_mode: null,
      },
    },
  });
  expect(recorded.filter((r) => r.path === '/v1/connections/c1/verify')).toHaveLength(1);
});

it('can remove a saved email question without leaving the old reference stored', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('option', { name: 'Contact email' });
  await user.selectOptions(screen.getByLabelText('Email question'), '');
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Selection saved and access verified/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    config: { form_id: 'OldForm1', email_field_ref: null, identity_field: 'member_id' },
    expected: {
      config: {
        form_id: 'OldForm1',
        email_field_ref: 'old_email',
        identity_field: 'member_id',
        form_mode: null,
      },
    },
  });
});

it('distinguishes successful saving from a failed verification and allows retry', async () => {
  let refused = true;
  server.use(
    http.post('/v1/connections/:id/verify', () =>
      refused
        ? HttpResponse.json(
            {
              error: { code: 'CONNECTOR', message: 'Reconnect Typeform. private-provider-detail' },
            },
            { status: 502 },
          )
        : HttpResponse.json({ ok: true, message: 'Verified', details: {} }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('option', { name: 'Contact email' });
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(
    'Selection saved. Verification failed. Check access to the selected Typeform forms and their responses.',
  );
  expect(document.body).not.toHaveTextContent('private-provider-detail');
  refused = false;
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Selection saved and access verified/);
});

it('protects unsaved selections when leaving settings', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('option', { name: 'Contact email' });
  await user.selectOptions(screen.getByLabelText('Form'), 'NewForm2');
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  expect(await screen.findByRole('dialog', { name: 'Unsaved changes' })).toBeVisible();
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});

it('does not expose selection controls or discovery to non-owners', async () => {
  let discoveries = 0;
  server.use(
    http.get('/v1/connections/:id/discover', () => {
      discoveries++;
      return HttpResponse.json({ targets: [], details: {} });
    }),
  );
  setAuth({ role: 'member' });
  mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'Typeform', level: 2 });
  await waitFor(() => expect(screen.queryByLabelText('Form')).toBeNull());
  expect(discoveries).toBe(0);
});

it('edits all-mode choices per form and clears references without switching the source population', async () => {
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        credentials: ['access_token'],
        config: {
          form_mode: 'all',
          enabled: true,
          form_overrides: {
            OldForm1: { email_field_ref: 'old_email', identity_field: 'member_id' },
            NewForm2: { email_field_ref: 'new_email' },
          },
        },
      }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'All accessible forms' });
  await user.selectOptions(await screen.findByLabelText('Form'), 'OldForm1');
  await screen.findByRole('option', { name: 'Contact email' });
  expect(screen.getByLabelText('Email question')).toHaveValue('old_email');
  await user.selectOptions(screen.getByLabelText('Email question'), '');
  await user.clear(screen.getByLabelText('Hidden member ID field'));
  await user.selectOptions(screen.getByLabelText('Form'), 'NewForm2');
  await screen.findByRole('option', { name: 'Contact email' });
  expect(screen.getByLabelText('Email question')).toHaveValue('new_email');
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText('Choices saved and form discovery verified.');
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expected: {
      config: {
        form_mode: 'all',
        form_overrides: { OldForm1: { email_field_ref: 'old_email', identity_field: 'member_id' } },
      },
    },
    config: {
      form_overrides: {
        OldForm1: { email_field_ref: null, identity_field: null },
      },
    },
  });
});

it('saves a first all-forms email override without null placeholders', async () => {
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        credentials: ['access_token'],
        config: { form_mode: 'all', enabled: true },
      }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('option', { name: 'New survey' });
  await user.selectOptions(screen.getByLabelText('Form'), 'NewForm2');
  await screen.findByRole('option', { name: 'Contact email' });
  await user.selectOptions(screen.getByLabelText('Email question'), 'new_email');
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText('Choices saved and form discovery verified.');
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expected: { config: { form_mode: 'all', form_overrides: null } },
    config: { form_overrides: { NewForm2: { email_field_ref: 'new_email' } } },
  });
});

it('saves only the edited Typeform property across form refreshes', async () => {
  const config = {
    form_mode: 'all',
    form_overrides: {
      OldForm1: { email_field_ref: 'old_email' },
      NewForm2: { identity_field: 'before' },
    },
  };
  server.use(http.get('/v1/connections/:id', () => HttpResponse.json({ id: 'c1', config })));
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  await user.selectOptions(
    await screen.findByLabelText('Form'),
    await screen.findByRole('option', { name: 'Previous survey' }),
  );
  await user.type(screen.getByLabelText('Hidden member ID field'), 'mine');
  config.form_overrides.NewForm2.identity_field = 'latest';
  await act(async () => queryClient.refetchQueries({ queryKey: ['connection', 'c1'] }));
  await user.selectOptions(screen.getByLabelText('Form'), 'NewForm2');
  await waitFor(() =>
    expect(screen.getByLabelText('Hidden member ID field')).toHaveValue('latest'),
  );
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText('Choices saved and form discovery verified.');
  const body = recorded.find((r) => r.method === 'PATCH')?.body;
  expect(body).toHaveProperty('expected.config', {
    form_mode: 'all',
    form_overrides: { OldForm1: { identity_field: null } },
  });
  expect(body).toHaveProperty('config', {
    form_overrides: { OldForm1: { identity_field: 'mine' } },
  });
});
it('saves an unsaved override without a conflict after switching forms', async () => {
  const config = { form_mode: 'all', form_overrides: {} };
  server.use(http.get('/v1/connections/:id', () => HttpResponse.json({ id: 'c1', config })));
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('option', { name: 'Previous survey' });
  await user.selectOptions(screen.getByLabelText('Form'), 'OldForm1');
  await user.type(screen.getByLabelText('Hidden member ID field'), 'mine');
  await user.selectOptions(screen.getByLabelText('Form'), 'NewForm2');
  expect(screen.queryByText('Reset conflicting edits')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText('Choices saved and form discovery verified.');
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expected: { config: { form_mode: 'all', form_overrides: { OldForm1: null } } },
    config: { form_overrides: { OldForm1: { identity_field: 'mine' } } },
  });
});

it('reports removal of a saved override while another form is selected', async () => {
  const config = {
    form_mode: 'all',
    form_overrides: { OldForm1: { identity_field: 'before' } } as Record<
      string,
      { identity_field: string }
    >,
  };
  server.use(http.get('/v1/connections/:id', () => HttpResponse.json({ id: 'c1', config })));
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('option', { name: 'Previous survey' });
  await user.selectOptions(screen.getByLabelText('Form'), 'OldForm1');
  await user.type(screen.getByLabelText('Hidden member ID field'), '_mine');
  await user.selectOptions(screen.getByLabelText('Form'), 'NewForm2');
  config.form_overrides = {};
  await act(async () => queryClient.refetchQueries({ queryKey: ['connection', 'c1'] }));
  expect(
    await screen.findByText(/changed while you were editing OldForm1 Hidden member ID field/),
  ).toBeVisible();
  await user.click(screen.getByText('Reset conflicting edits'));
  await user.selectOptions(screen.getByLabelText('Form'), 'OldForm1');
  expect(screen.getByLabelText('Hidden member ID field')).toHaveValue('');
});

it('leaves without a warning after undoing the first Typeform override', async () => {
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ id: 'c1', config: { form_mode: 'all' } }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.selectOptions(
    await screen.findByLabelText('Form'),
    await screen.findByRole('option', { name: 'Previous survey' }),
  );
  const field = screen.getByLabelText('Hidden member ID field');
  await user.type(field, 'member');
  await user.clear(field);
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  await waitFor(() => expect(screen.queryByLabelText('Form')).toBeNull());
  expect(screen.queryByRole('dialog', { name: 'Unsaved changes' })).toBeNull();
});
