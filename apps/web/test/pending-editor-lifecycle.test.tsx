import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import type { Report } from '../src/api/reports.js';
import { mountAt } from './render.js';
import { ITEMS, reset, server } from './server.js';

beforeEach(reset);

it('keeps report metadata and default parameters bound to the pending save', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let submitted: Partial<Report> | undefined;
  let report: Report = {
    id: 'a1000000-0000-4000-8000-000000000001',
    name: 'Original',
    description: 'Original definition',
    sql: 'select $1 as n',
    params: { 1: 12 },
    chart: null,
    pinned: false,
    default_key: null,
    created_by: 'user:ada',
    starred: false,
    tags: [],
    via_agent: false,
    created_by_label: 'Ada',
    chart_type: 'Table',
    updated_at: '2026-09-15T00:00:00Z',
  };
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({
        report,
        rows: [{ n: 12 }],
        columns: [{ name: 'n', type: 'integer' }],
        truncated: false,
        duration_ms: 1,
      }),
    ),
    http.patch('/v1/reports/:id', async ({ request }) => {
      submitted = (await request.json()) as Partial<Report>;
      await pending;
      report = { ...report, ...submitted };
      return HttpResponse.json(report);
    }),
  );
  const { user } = mountAt('/reports?open=a1000000-0000-4000-8000-000000000001');
  await screen.findByRole('heading', { name: 'Original', level: 2 });
  await user.click(screen.getByRole('button', { name: 'Report actions' }));
  await user.click(screen.getByRole('menuitem', { name: 'Edit report' }));
  const name = screen.getByRole('textbox', { name: 'Name' });
  await user.clear(name);
  await user.type(name, 'Submitted');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(submitted?.name).toBe('Submitted'));
  try {
    await user.type(name, ' unsaved');
    expect(name).toHaveValue('Submitted');
    expect(screen.getByRole('textbox', { name: 'Definition' })).toBeDisabled();
    expect(screen.getByRole('spinbutton', { name: 'Parameter 1' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  } finally {
    release();
  }
  await screen.findByRole('heading', { name: 'Submitted', level: 2 });
});

it.each([
  {
    kind: 'tag',
    route: '/tags',
    endpoint: '/v1/tags',
    open: 'New tag',
    label: 'Tag name',
    value: 'Pending tag',
    submit: 'Create tag',
    field: 'name',
  },
  {
    kind: 'key',
    route: '/settings?section=access',
    endpoint: '/v1/api-keys',
    open: 'Create API key',
    label: 'What is it for',
    value: 'Pending key',
    submit: 'Create key',
    field: 'name',
  },
  {
    kind: 'invitation',
    route: '/settings?section=members',
    endpoint: '/auth/organization/invite-member',
    label: 'Invite by email',
    value: 'pending@example.com',
    submit: 'Send invitation',
    field: 'email',
  },
  {
    kind: 'sink',
    route: '/settings?section=destinations',
    endpoint: '/v1/sinks',
    open: 'Add destination',
    menuItem: 'CRM sync',
    label: 'Call it',
    value: 'Pending sink',
    submit: 'Create it',
    field: 'name',
  },
])(
  'protects the pending $kind draft, then permits correction and retry after failure',
  async (example) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests: Record<string, unknown>[] = [];
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              id: 'conn-hubspot',
              kind: 'hubspot',
              connector: 'piece:hubspot',
              name: 'HubSpot',
              status: 'active',
              hasCredentials: true,
              createdAt: new Date().toISOString(),
              identityCount: 0,
            },
          ],
        }),
      ),
      http.get('/v1/events', () => HttpResponse.json({ events: [], total: 0, limit: 5 })),
      http.post(example.endpoint, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        requests.push(body);
        if (requests.length === 1) {
          await pending;
          return HttpResponse.json(
            { message: 'Try again', error: { code: 'CONNECTOR', message: 'Try again' } },
            { status: 503 },
          );
        }
        return HttpResponse.json({ id: 'saved', ...body, token: 'saved-token', scopes: ['read'] });
      }),
    );
    const { user } = mountAt(example.route);
    if (example.open) await user.click(await screen.findByRole('button', { name: example.open }));
    if (example.menuItem)
      await user.click(await screen.findByRole('menuitem', { name: example.menuItem }));
    const input = await screen.findByLabelText(example.label);
    await user.type(input, example.value);
    if (example.kind === 'sink')
      await user.selectOptions(screen.getByLabelText('Through'), 'conn-hubspot');
    await user.click(screen.getByRole('button', { name: example.submit }));
    await waitFor(() => expect(requests).toHaveLength(1));
    try {
      await user.type(input, 'unsent');
      expect(input).toHaveValue(example.value);
      if (example.kind === 'tag') {
        await user.keyboard('{Escape}');
        expect(screen.getByRole('dialog', { name: 'New tag' })).toBeVisible();
      }
      const form = input.closest('form');
      if (form) {
        fireEvent.submit(form);
        expect(requests).toHaveLength(1);
      }
      expect(requests[0]?.[example.field]).toBe(example.value);
    } finally {
      release();
    }
    await waitFor(() => expect(input).toBeEnabled());
    await user.clear(input);
    const corrected = example.kind === 'invitation' ? 'corrected@example.com' : 'Corrected draft';
    await user.type(input, corrected);
    await user.click(screen.getByRole('button', { name: example.submit }));
    await waitFor(() => expect(requests[1]?.[example.field]).toBe(corrected));
  },
);

it('freezes the open segment filter picker and does not redirect a newer segment draft', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let submitted: Record<string, unknown> | undefined;
  server.use(
    http.post('/v1/segments', async ({ request }) => {
      submitted = (await request.json()) as Record<string, unknown>;
      await pending;
      return HttpResponse.json({ id: 'created-segment', ...submitted });
    }),
  );
  const { user, router, queryClient } = mountAt('/segments?open=new');
  const name = await screen.findByPlaceholderText('Champions');
  await user.type(name, 'Pending segment');
  await user.click(screen.getByRole('button', { name: '+ Condition' }));
  await user.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(submitted?.name).toBe('Pending segment'));
  try {
    await user.type(name, 'unsaved');
    expect(name).toHaveValue('Pending segment');
    expect(screen.queryByLabelText('Search filters')).toBeNull();
    expect(screen.getByRole('button', { name: '+ Condition' })).toBeDisabled();
    void router.navigate({ to: '/segments', search: { open: 'seg-1', tab: 'filter' } });
    await user.click(await screen.findByRole('button', { name: 'Discard' }));
    const next = await screen.findByPlaceholderText('Champions');
    await waitFor(() => expect(next).toHaveValue('Champions'));
    await user.clear(next);
    await user.type(next, 'Newer unsent draft');
  } finally {
    release();
  }
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(router.state.location.search.open).toBe('seg-1');
  expect(screen.getByPlaceholderText('Champions')).toHaveValue('Newer unsent draft');
});

it.each(['organisations', 'activity'])(
  'preserves %s selected after a bulk tag was submitted',
  async (kind) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let submitted: unknown;
    server.use(
      http.get('/v1/organisations', () =>
        HttpResponse.json({
          organisations: ['one', 'two'].map((id) => ({
            id,
            key: `domain:${id}.io`,
            name: id,
            kind: 'email_domain',
            domain: `${id}.io`,
            members: 1,
            growth12w: 0,
            sources: {},
            activity90d: 0,
            tags: [],
          })),
          total: 2,
          newThisMonth: 0,
          limit: 25,
          sort: 'growth',
        }),
      ),
      http.get('/v1/activity', () =>
        HttpResponse.json({
          events: ['one', 'two'].map((id) => ({
            id,
            ref: id,
            memberId: 'm1',
            identityId: 'i1',
            actor: 'github:ada',
            source: 'github',
            type: 'issue',
            occurredAt: '2026-09-24T00:00:00Z',
            tags: [],
          })),
          limit: 25,
        }),
      ),
      http.post('/v1/organisations/tags', async ({ request }) => {
        submitted = await request.json();
        await pending;
        return HttpResponse.json({
          changed: 1,
          organisationIds: ['one'],
          unchanged: 0,
          auditId: 'audit',
        });
      }),
      http.post('/v1/activity/:id/tags', async ({ params, request }) => {
        submitted = { id: params.id, body: await request.json() };
        await pending;
        return HttpResponse.json({
          eventId: params.id,
          tagId: 'tag',
          name: 'feedback',
          changed: true,
        });
      }),
    );
    const { user } = mountAt(`/${kind}`);
    const label = (id: string) => (kind === 'activity' ? `Select activity ${id}` : `Select ${id}`);
    await user.click(await screen.findByRole('checkbox', { name: label('one') }));
    await user.click(
      within(
        screen.getByRole(kind === 'activity' ? 'region' : 'toolbar', { name: 'Bulk actions' }),
      ).getByRole('button', {
        name: 'Tag',
      }),
    );
    const input = screen.getByRole(kind === 'activity' ? 'textbox' : 'combobox', {
      name: kind === 'activity' ? 'Activity tag name' : 'Organization tag name',
    });
    await user.type(input, 'feedback');
    await user.click(
      kind === 'activity'
        ? screen.getByRole('button', {
            name: 'Apply tag',
          })
        : screen.getByRole('button', { name: 'Apply' }),
    );
    await waitFor(() => expect(submitted).toBeDefined());
    try {
      await user.click(screen.getByRole('checkbox', { name: label('two') }));
    } finally {
      release();
    }
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: label('one') })).not.toBeChecked(),
    );
    expect(screen.getByRole('checkbox', { name: label('two') })).toBeChecked();
    expect(
      screen.getByRole(kind === 'activity' ? 'region' : 'toolbar', { name: 'Bulk actions' }),
    ).toHaveTextContent('1 selected');
  },
);

it('keeps the submitted split reason and negative assertion fixed until completion', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let submitted: Record<string, unknown> | undefined;
  server.use(
    http.post('/v1/members/:id/split', async ({ request }) => {
      submitted = (await request.json()) as Record<string, unknown>;
      await pending;
      return HttpResponse.json({
        identityId: 'id-b',
        label: 'github:priyar',
        fromMemberId: 'mem-1',
        toMemberId: 'mem-9',
        linksRemoved: 1,
        auditIds: [],
      });
    }),
  );
  const { user, queryClient } = mountAt('/members/mem-1?tab=accounts');
  const buttons = await screen.findAllByRole('button', { name: /^Split .+ out of this member$/ });
  const first = buttons[0];
  if (!first) throw new Error('Expected a splittable identity');
  await user.click(first);
  const reason = screen.getByLabelText('Reason, stored on the audit row');
  await user.clear(reason);
  await user.type(reason, 'Submitted explanation');
  await user.click(screen.getByRole('button', { name: 'Split it out' }));
  await waitFor(() => expect(submitted?.reason).toBe('Submitted explanation'));
  try {
    await user.type(reason, ' unsaved');
    expect(reason).toHaveValue('Submitted explanation');
    expect(screen.getByRole('checkbox', { name: /And never propose it again/ })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Split this identity out' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  } finally {
    release();
  }
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(screen.queryByRole('dialog', { name: 'Split this identity out' })).toBeNull();
});

it('keeps batch selection and its submitted reason fixed until completion', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let submitted: { ids: string[]; reason: string } | undefined;
  server.use(
    http.get('/v1/review', ({ request }) =>
      HttpResponse.json({
        items: new URL(request.url).searchParams.has('max_score')
          ? []
          : ITEMS.map((item) => ({ ...item, score: 0.99 })),
        total: 3,
      }),
    ),
    http.post('/v1/review\\:decide', async ({ request }) => {
      submitted = (await request.json()) as { ids: string[]; reason: string };
      await pending;
      return HttpResponse.json({ decided: [], refused: [], auditIds: [] });
    }),
  );
  const { user } = mountAt('/review');
  await user.click(
    await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
  );
  await user.click(await screen.findByRole('button', { name: 'Merge selected (3)' }));
  await user.click(screen.getByRole('button', { name: 'Merge 3' }));
  await waitFor(() => expect(submitted).toBeDefined());
  try {
    for (const checkbox of screen.getAllByRole('checkbox')) expect(checkbox).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Merging 3…' })).toBeDisabled();
    await user.keyboard('x');
    expect(submitted).toEqual({
      ids: ['rev-1', 'rev-2', 'rev-3'],
      decision: 'merge',
      reason: 'batch: high confidence lane',
    });
  } finally {
    release();
  }
  await screen.findByRole('button', { name: 'Merge selected (3)' });
});

it.each(['tag', 'card'])(
  'keeps the member %s dialog bound to its submitted draft',
  async (kind) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let submitted: Record<string, unknown> | undefined;
    server.use(
      http.post(
        kind === 'tag' ? '/v1/members/:id/tags' : '/v1/members/:id/send-card',
        async ({ request }) => {
          submitted = (await request.json()) as Record<string, unknown>;
          await pending;
          return HttpResponse.json(
            kind === 'tag'
              ? { memberId: 'mem-1', tagId: 'new-tag', changed: true }
              : { memberId: 'mem-1', channelId: 'C0SUPPORT', sent: true, slackTs: '1.0' },
          );
        },
      ),
    );
    const { user, queryClient } = mountAt('/members/mem-1');
    await user.click(
      await screen.findByRole('button', { name: kind === 'tag' ? '+ tag' : 'Send to…' }),
    );
    if (kind === 'card') {
      await screen.findByRole('option', { name: '#support' });
      await user.selectOptions(screen.getByRole('combobox', { name: 'Channel' }), 'C0SUPPORT');
    }
    const input = screen.getByLabelText(
      kind === 'tag' ? 'Tag name' : 'A line of your own (optional)',
    );
    await user.type(input, 'Submitted draft');
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: kind === 'tag' ? 'Add tag' : 'Send the card',
      }),
    );
    await waitFor(() => expect(submitted).toBeDefined());
    try {
      await user.type(input, ' unsaved');
      expect(input).toHaveValue('Submitted draft');
      await user.keyboard('{Escape}');
      expect(screen.getByRole('dialog')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
      if (kind === 'card') {
        expect(screen.getByRole('combobox', { name: 'Channel' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'To a colleague' })).toBeDisabled();
      }
    } finally {
      release();
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.queryByRole('dialog')).toBeNull();
  },
);
