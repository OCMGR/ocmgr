import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { decodeFilter } from '../src/lib/filter-url.js';
import { deferredResponse, mountAt } from './render.js';
import { recorded, reset, SINKS, server, setAuth } from './server.js';

const companies = ['Acme', 'Beta'].map((name, i) => ({
  id: `org-${i}`,
  key: `domain:${name.toLowerCase()}.com`,
  name,
  domain: `${name.toLowerCase()}.com`,
  kind: 'email_domain',
  members: 8,
  activeMembers90d: 5,
  activeMembersPrev90d: 2,
  activeTrend12w: [0, 1, 0, 2, 1, 2, 2, 3, 3, 3, 4, 5],
  engagement: 'warming',
  growth12w: 3,
  sources: { github: 5, slack: 3 },
  tags: ['customer'],
  activity90d: 12,
  firstSeen: '2024-03-01T00:00:00Z',
  lastSeen: '2026-10-20T00:00:00Z',
}));
const list = {
  organisations: companies,
  total: 2,
  warmingCount: 2,
  newThisMonth: 0,
  limit: 25,
  sort: 'warming',
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/organisations', async ({ request }) => {
      recorded.push({
        path: '/v1/organisations',
        search: new URL(request.url).searchParams,
        method: 'GET',
      });
      return HttpResponse.json(list);
    }),
  );
});

it('carries Everyone into company details from the organisation list', async () => {
  mountAt('/organisations?team=true');
  const link = (await screen.findByText('Acme')).closest('a');
  expect(link?.getAttribute('href')).toContain('team=true');
});

it('uses the singular for one company in the summary', async () => {
  server.use(
    http.get('/v1/organisations', () =>
      HttpResponse.json({
        ...list,
        organisations: companies.slice(0, 1),
        total: 1,
        warmingCount: 1,
      }),
    ),
  );
  mountAt('/organisations');
  await screen.findByText('Acme');
  expect(screen.getByTestId('page-summary')).toHaveTextContent('1 company · 1 warming up');
});

it('defaults to corporate companies with 2+ members and ranks warming accounts, including CSV', async () => {
  const { user } = mountAt('/organisations');
  await screen.findByText('Acme');
  const request = recorded.find((r) => r.path === '/v1/organisations');
  expect(request?.search.get('corporate_only')).toBe('true');
  expect(request?.search.get('min_members')).toBe('2');
  expect(request?.search.get('sort')).toBe('warming');
  expect(request?.search.has('team')).toBe(false);
  expect(screen.getByTestId('page-summary')).toHaveTextContent('2 companies · 2 warming up');
  expect(screen.getAllByText('Mar 2024')).toHaveLength(2);
  expect(screen.getAllByRole('img', { name: /Active members per week: 0, 1, 0, 2/ })).toHaveLength(
    2,
  );
  const href = screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href') ?? '';
  expect(href).toContain('sort=warming');
  expect(href).toContain('min_members=2');
  await user.click(screen.getByRole('checkbox', { name: 'Select Acme' }));
  expect(
    screen.getByRole('checkbox', { name: 'Select loaded organizations' }),
  ).toBePartiallyChecked();
  await user.click(screen.getByRole('button', { name: 'Warming up' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Most members' }));
  expect(screen.getByRole('checkbox', { name: 'Select Acme' })).toBeChecked();
});

it('honours explicit default opt-outs and clears selection when scope changes', async () => {
  const { user } = mountAt('/organisations?corporate=false&min=0');
  await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
  const request = recorded.find((r) => r.path === '/v1/organisations');
  expect(request?.search.get('corporate_only')).toBe('false');
  expect(request?.search.get('min_members')).toBe('0');
  await user.click(screen.getByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
  await waitFor(() => expect(screen.queryByRole('toolbar')).toBeNull());
  await waitFor(() =>
    expect(
      recorded
        .filter((r) => r.path === '/v1/organisations')
        .at(-1)
        ?.search.get('team'),
    ).toBe('true'),
  );
});

it('offers distinct empty and filtered-empty recovery, and retry after a read failure', async () => {
  let fail = true;
  server.use(
    http.get('/v1/organisations', () =>
      fail
        ? HttpResponse.json({ error: { code: 'DATABASE', message: 'offline' } }, { status: 503 })
        : HttpResponse.json({ ...list, organisations: [], total: 0, warmingCount: 0 }),
    ),
  );
  const { user, router } = mountAt('/organisations?q=missing');
  expect(await screen.findByRole('alert')).toHaveTextContent("The database isn't answering");
  expect(screen.queryByText('No companies match these filters.')).toBeNull();
  fail = false;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('No companies match these filters.')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(await screen.findByText(/No companies with 2 or more community members\./)).toBeVisible();
  expect(router.state.location.search).toEqual({});
  await user.click(screen.getByRole('button', { name: 'Show all companies' }));
  expect(await screen.findByText('No companies yet.')).toBeVisible();
  expect(router.state.location.search).toEqual({ min: 0 });
  expect(screen.getByRole('link', { name: 'Connect a source' })).toHaveAttribute(
    'href',
    '/sources',
  );
});

// QA 2026-12-13 #15: "No companies yet" when only the default 2+ chip hid them.
it('treats the default member minimum as a filter when nothing reaches it', async () => {
  server.use(
    http.get('/v1/organisations', ({ request }) => {
      const min = new URL(request.url).searchParams.get('min_members');
      return HttpResponse.json(
        min === '0'
          ? { ...list, organisations: [{ ...companies[0], members: 1 }], total: 1 }
          : { ...list, organisations: [], total: 0, warmingCount: 0 },
      );
    }),
  );
  const { user, router } = mountAt('/organisations');
  expect(await screen.findByText(/No companies with 2 or more community members\./)).toBeVisible();
  expect(screen.queryByText('No companies yet.')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Connect a source' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Show all companies' }));
  await waitFor(() => expect(router.state.location.search).toEqual({ min: 0 }));
  expect(await screen.findByRole('checkbox', { name: 'Select Acme' })).toBeVisible();
});

it('shows eight loading rows and no fabricated count', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.get('/v1/organisations', async () => {
      await pending;
      return HttpResponse.json(list);
    }),
  );
  mountAt('/organisations');
  expect(await screen.findAllByLabelText('Loading organizations')).toHaveLength(8);
  expect(screen.getByTestId('page-summary')).toHaveTextContent('—');
  release();
  await screen.findByText('Acme');
});

it.each(['2 companies', 'Engagement', 'Trend · 12 weeks', 'Active 90d', 'First seen'])(
  'opens the %s tooltip on hover and keyboard focus',
  async (label) => {
    const { user } = mountAt('/organisations');
    await screen.findByText('Acme');
    const trigger = screen.getByText(label);
    await user.hover(trigger);
    expect(await screen.findByRole('dialog', { name: label })).toBeVisible();
    await user.keyboard('{Escape}');
    await user.unhover(trigger);
    const matches = trigger.matches.bind(trigger);
    vi.spyOn(trigger, 'matches').mockImplementation(
      (selector) => selector === ':focus-visible' || matches(selector),
    );
    act(() => trigger.focus());
    expect(screen.getByRole('dialog', { name: label })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: label })).toBeNull();
  },
);

it('navigates sorting, columns and bulk clearing with the keyboard', async () => {
  const { user } = mountAt('/organisations');
  await screen.findByText('Acme');
  screen.getByRole('button', { name: 'Warming up' }).focus();
  await user.keyboard('{Enter}');
  const sort = screen.getByRole('menuitemradio', { name: 'Most active' });
  sort.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('button', { name: 'Most active' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Columns' }));
  screen.getByRole('menuitemradio', { name: 'First seen' }).focus();
  await user.keyboard('{Enter}{Escape}');
  expect(screen.queryByRole('columnheader', { name: 'First seen' })).toBeNull();
  const checkbox = screen.getByRole('checkbox', { name: 'Select Acme' });
  checkbox.focus();
  await user.keyboard(' ');
  within(screen.getByRole('toolbar')).getByRole('button', { name: 'Tag' }).focus();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('toolbar')).toBeNull();
});

it('previews the sink target and requires confirmation before any queued write; retains errors for retry', async () => {
  const writes: Record<string, unknown>[] = [];
  let fail = true;
  server.use(
    http.post('/v1/sinks/:id/send', async ({ params, request }) => {
      expect(params.id).toBe('sink-3');
      const body = (await request.json()) as Record<string, unknown>;
      writes.push(body);
      if (body.confirm && fail)
        return HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Sink verification expired' } },
          { status: 409 },
        );
      return HttpResponse.json(
        body.confirm
          ? { sink: 'sink-3', queued: 1, skipped: [], deliveryIds: ['d1'] }
          : {
              sink: 'sink-3',
              queued: 0,
              skipped: [],
              deliveryIds: [],
              plan: {
                name: 'Accounts → HubSpot',
                subject: 'organisation',
                count: 1,
                ids: ['org-0'],
              },
            },
      );
    }),
  );
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
  await user.click(screen.getByRole('button', { name: 'Send to CRM' }));
  expect(writes).toEqual([]);
  await user.click(screen.getByRole('button', { name: 'Review send' }));
  expect(
    await screen.findByText('Write 1 company to Accounts → HubSpot (hubspot-companies)?'),
  ).toBeVisible();
  expect(writes[0]).toMatchObject({
    organisation_ids: ['domain:acme.com'],
    dry_run: true,
    confirm: false,
  });
  await user.click(screen.getByRole('button', { name: 'Send 1' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Sink verification expired');
  expect(screen.getByRole('dialog', { name: 'Send to CRM' })).toBeVisible();
  fail = false;
  await user.click(screen.getByRole('button', { name: 'Review send' }));
  await user.click(await screen.findByRole('button', { name: 'Send 1' }));
  expect(await screen.findByText('Queued 1 for Accounts → HubSpot')).toBeVisible();
  expect(writes.at(-1)).toMatchObject({
    confirm: true,
    dry_run: false,
    organisation_ids: ['org-0'],
    idempotency_key: writes[0]?.idempotency_key,
  });
});

const accountSink = {
  ...SINKS.find((s) => s.id === 'sink-3'),
  id: 'sink-3',
  name: 'Accounts → HubSpot',
};
const backupSink = { ...accountSink, id: 'sink-b', name: 'Other accounts' };

async function reviewCompanies() {
  const view = mountAt('/organisations');
  for (const o of companies)
    await view.user.click(await screen.findByRole('checkbox', { name: `Select ${o.name}` }));
  const open = screen.getByRole('button', { name: 'Send to CRM' });
  await waitFor(() => expect(open).toBeEnabled());
  await view.user.click(open);
  await view.user.click(screen.getByRole('button', { name: 'Review send' }));
  await screen.findByRole('button', { name: 'Send 1' });
  return view;
}

function preview(sink = accountSink) {
  return HttpResponse.json({
    sink: sink.id,
    queued: 0,
    deliveryIds: [],
    skipped: [{ id: 'org-1', reason: 'Outside the filter' }],
    plan: { name: sink.name, subject: 'organisation', count: 1, ids: ['org-0'] },
  });
}

it('confirms only the companies in the preview, even if skipped companies become eligible', async () => {
  const requests: unknown[] = [];
  server.use(
    http.post('/v1/sinks/:id/send', async ({ request }) => {
      const body = (await request.json()) as { confirm: boolean };
      requests.push(body);
      return body.confirm
        ? HttpResponse.json({ sink: accountSink.id, queued: 1, skipped: [], deliveryIds: ['d1'] })
        : preview();
    }),
  );
  const { user } = await reviewCompanies();
  await user.click(screen.getByRole('button', { name: 'Send 1' }));
  await screen.findByText('Queued 1 for Accounts → HubSpot');
  expect(requests).toMatchObject([
    { confirm: false, organisation_ids: ['domain:acme.com', 'domain:beta.com'] },
    { confirm: true, organisation_ids: ['org-0'] },
  ]);
});

it.each(['rename', 'remove'])('discards the CRM plan on destination %s', async (mode) => {
  let sinks = [accountSink, backupSink];
  server.use(
    http.get('/v1/sinks', () => HttpResponse.json({ sinks, total: sinks.length, limit: 200 })),
    http.post('/v1/sinks/:id/send', () => preview()),
  );
  const { user, queryClient } = await reviewCompanies();
  sinks = mode === 'rename' ? [{ ...accountSink, name: 'Renamed' }, backupSink] : [backupSink];
  await act(() => queryClient.refetchQueries({ queryKey: ['sinks'] }));
  const review = await screen.findByRole('button', { name: 'Review send' });
  expect(screen.queryByText(/^Write 1 company/)).toBeNull();
  if (mode === 'remove') {
    expect(screen.getByLabelText('Destination')).toHaveValue('');
    expect(review).toBeDisabled();
    await user.selectOptions(screen.getByLabelText('Destination'), backupSink.id);
  }
  expect(review).toBeEnabled();
});

it('reads the destinations again when the preview names one renamed elsewhere', async () => {
  const renamed = { ...accountSink, name: 'Renamed' };
  let reads = 0;
  server.use(
    http.get('/v1/sinks', () => {
      reads += 1;
      return HttpResponse.json({
        sinks: [reads === 1 ? accountSink : renamed],
        total: 1,
        limit: 200,
      });
    }),
    http.post('/v1/sinks/:id/send', () => preview(renamed)),
  );
  const { user } = mountAt('/organisations');
  for (const o of companies)
    await user.click(await screen.findByRole('checkbox', { name: `Select ${o.name}` }));
  const open = screen.getByRole('button', { name: 'Send to CRM' });
  await waitFor(() => expect(open).toBeEnabled());
  await user.click(open);
  await user.click(screen.getByRole('button', { name: 'Review send' }));
  await screen.findByRole('option', { name: /^Renamed/ });
  await user.click(screen.getByRole('button', { name: 'Review send' }));
  expect(await screen.findByText(/^Write 1 company to Renamed/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Send 1' })).toBeEnabled();
});

it('tracks lost confirmations independently across destinations', async () => {
  const confirmations: string[] = [];
  server.use(
    http.get('/v1/sinks', () =>
      HttpResponse.json({ sinks: [accountSink, backupSink], total: 2, limit: 200 }),
    ),
    http.post('/v1/sinks/:id/send', async ({ params, request }) => {
      const body = (await request.json()) as { confirm: boolean; idempotency_key: string };
      if (!body.confirm) return preview(params.id === accountSink.id ? accountSink : backupSink);
      confirmations.push(body.idempotency_key);
      return HttpResponse.error();
    }),
  );
  const { user } = await reviewCompanies();
  for (const sink of [accountSink, backupSink, accountSink, backupSink]) {
    if (confirmations.length) {
      await user.selectOptions(screen.getByLabelText('Destination'), sink.id);
      await user.click(screen.getByRole('button', { name: 'Review send' }));
    }
    await user.click(await screen.findByRole('button', { name: 'Send 1' }));
    await screen.findByText(/^Couldn't reach Datum/);
  }
  expect(confirmations).toHaveLength(4);
  expect(confirmations[0]).not.toBe(confirmations[1]);
  expect(confirmations.slice(2)).toEqual(confirmations.slice(0, 2));
});

it.each(['before', 'after'] as const)(
  'never sends a company on the preview of another (preview answered %s the list reloads)',
  async (when) => {
    const writes: { organisation_ids: string[]; confirm: boolean; idempotency_key: string }[] = [];
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      http.post('/v1/sinks/:id/send', async ({ request }) => {
        const body = (await request.json()) as (typeof writes)[number];
        writes.push(body);
        if (writes.length === 1 && when === 'after') await held;
        return HttpResponse.json({
          sink: 'sink-3',
          queued: 0,
          skipped: [],
          deliveryIds: [],
          plan: {
            name: 'Accounts → HubSpot',
            subject: 'organisation',
            count: 1,
            ids: body.organisation_ids,
          },
        });
      }),
    );
    const { user, queryClient } = mountAt('/organisations');
    await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
    await user.click(screen.getByRole('button', { name: 'Send to CRM' }));
    await user.click(screen.getByRole('button', { name: 'Review send' }));
    if (when === 'before') await screen.findByRole('button', { name: 'Send 1' });
    else await waitFor(() => expect(writes).toHaveLength(1));
    server.use(
      http.get('/v1/organisations', () =>
        HttpResponse.json({ ...list, organisations: companies.slice(1), total: 1 }),
      ),
    );
    await act(() => queryClient.invalidateQueries({ queryKey: ['organisations'] }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }));
    answer();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Ticking somebody else is not asking for the dialog again.
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Send to CRM' }));
    expect(screen.queryByRole('button', { name: 'Send 1' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Review send' }));
    await screen.findByRole('button', { name: 'Send 1' });
    expect(writes.map((w) => [w.confirm, w.organisation_ids])).toEqual([
      [false, ['domain:acme.com']],
      [false, ['domain:beta.com']],
    ]);
    expect(writes[1]?.idempotency_key).not.toBe(writes[0]?.idempotency_key);
  },
);

it('repeats the request of a confirmed send that may have arrived', async () => {
  const writes: { organisation_ids: string[]; confirm: boolean; idempotency_key: string }[] = [];
  let lose = () => {};
  const held = new Promise<void>((resolve) => {
    lose = resolve;
  });
  server.use(
    http.post('/v1/sinks/:id/send', async ({ request }) => {
      const body = (await request.json()) as (typeof writes)[number];
      writes.push(body);
      if (!body.confirm)
        return HttpResponse.json({
          sink: 'sink-3',
          queued: 0,
          skipped: [],
          deliveryIds: [],
          plan: {
            name: 'Accounts → HubSpot',
            subject: 'organisation',
            count: 2,
            ids: ['org-0', 'org-1'],
          },
        });
      if (writes.filter((w) => w.confirm).length === 1) {
        await held;
        return HttpResponse.error();
      }
      // The first arrived, so its own request is answered from the record.
      const first = writes.find((w) => w.confirm);
      return HttpResponse.json({
        sink: 'sink-3',
        queued: 2,
        skipped: [],
        deliveryIds: [],
        replayed: body.idempotency_key === first?.idempotency_key,
      });
    }),
  );
  const { user, queryClient } = mountAt('/organisations');
  const serve = (organisations: typeof companies) =>
    server.use(
      http.get('/v1/organisations', () =>
        HttpResponse.json({ ...list, organisations, total: organisations.length }),
      ),
    );
  const send = async (names: string[]) => {
    for (const name of names)
      await user.click(await screen.findByRole('checkbox', { name: `Select ${name}` }));
    await user.click(screen.getByRole('button', { name: 'Send to CRM' }));
    await user.click(screen.getByRole('button', { name: 'Review send' }));
    await user.click(await screen.findByRole('button', { name: 'Send 2' }));
  };
  await send(['Acme', 'Beta']);
  await waitFor(() => expect(writes).toHaveLength(2));
  serve([]);
  await act(() => queryClient.invalidateQueries({ queryKey: ['organisations'] }));
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Select Acme' })).toBeNull());
  lose();
  expect(await screen.findByText(/^Couldn't reach Datum/)).toBeVisible();
  serve(companies);
  await act(() => queryClient.invalidateQueries({ queryKey: ['organisations'] }));
  // Ticked the other way round, they are still the same companies.
  await send(['Beta', 'Acme']);
  expect(
    await screen.findByText('The earlier send did arrive. Nothing new was queued.'),
  ).toBeVisible();
  expect(screen.queryByText(/^Queued/)).toBeNull();
  // Still ticked and open, for a send of what they hold now.
  await user.click(screen.getByRole('button', { name: 'Review send' }));
  await user.click(await screen.findByRole('button', { name: 'Send 2' }));
  expect(await screen.findByText('Queued 2 for Accounts → HubSpot')).toBeVisible();
  const [first, again, anew] = writes.filter((w) => w.confirm);
  expect(again).toEqual(first);
  expect(anew?.organisation_ids).toEqual(first?.organisation_ids);
  expect(anew?.idempotency_key).not.toBe(first?.idempotency_key);
});

it('starts the CRM review again when one of the previewed companies leaves', async () => {
  const { user, queryClient } = mountAt('/organisations');
  server.use(
    http.post('/v1/sinks/:id/send', () =>
      HttpResponse.json({
        sink: 'sink-3',
        queued: 0,
        skipped: [],
        deliveryIds: [],
        plan: {
          name: 'Accounts → HubSpot',
          subject: 'organisation',
          count: 2,
          ids: ['org-0', 'org-1'],
        },
      }),
    ),
  );
  await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
  await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }));
  await user.click(screen.getByRole('button', { name: 'Send to CRM' }));
  await user.click(screen.getByRole('button', { name: 'Review send' }));
  await screen.findByRole('button', { name: 'Send 2' });
  server.use(
    http.get('/v1/organisations', () =>
      HttpResponse.json({ ...list, organisations: companies.slice(1), total: 1 }),
    ),
  );
  await act(() => queryClient.invalidateQueries({ queryKey: ['organisations'] }));
  expect(await screen.findByRole('button', { name: 'Review send' })).toBeVisible();
  expect(screen.queryByRole('button', { name: /^Send \d/ })).toBeNull();
});

it.each([false, true])(
  'only offers Undo for aliases actually added (mixed batch %s)',
  async (mixed) => {
    const rows = mixed
      ? [...companies, { ...companies[1], name: 'Gamma', id: 'org-2', key: 'domain:gamma.com' }]
      : companies;
    const removed: string[] = [];
    server.use(
      http.get('/v1/organisations', () =>
        HttpResponse.json({ ...list, organisations: rows, total: rows.length }),
      ),
      http.post('/v1/organisations/aliases', async ({ request }) => {
        const body = (await request.json()) as { alias: string };
        return HttpResponse.json({ ...body, changed: body.alias === 'domain:gamma.com' });
      }),
      http.post('/v1/organisations/aliases/remove', async ({ request }) => {
        const body = (await request.json()) as { alias: string };
        removed.push(body.alias);
        return HttpResponse.json({ ...body, changed: true });
      }),
    );
    const { user } = mountAt('/organisations');
    for (const o of rows)
      await user.click(await screen.findByRole('checkbox', { name: `Select ${o.name}` }));
    await user.click(screen.getByRole('button', { name: /Alias…/ }));
    await user.click(
      screen.getByRole('button', { name: mixed ? 'Alias 2 companies' : 'Alias 1 company' }),
    );
    if (!mixed) {
      await screen.findByText('These companies were already aliased.');
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
      return;
    }
    await screen.findByText('Aliased 1 company');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await user.click(await screen.findByRole('button', { name: 'Undo aliases' }));
    await screen.findByText('Aliases removed');
    expect(removed).toEqual(['domain:gamma.com']);
  },
);

it('aliases selected company keys to the chosen canonical company and supports Undo', async () => {
  const writes: unknown[] = [];
  server.use(
    http.post('/v1/organisations/aliases', async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({ changed: true });
    }),
    http.post('/v1/organisations/aliases/remove', async ({ request }) => {
      writes.push({ undo: await request.json() });
      return HttpResponse.json({ changed: true });
    }),
  );
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
  await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }));
  await user.click(screen.getByRole('button', { name: /Alias…/ }));
  await user.click(screen.getByRole('radio', { name: 'Beta' }));
  expect(writes).toEqual([]);
  expect(screen.getByText(/canonical company.*records will be updated/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Alias 1 company' }));
  await screen.findByText('Aliased 1 company');
  expect(writes[0]).toEqual({ canonical: 'domain:beta.com', alias: 'domain:acme.com' });
  await user.click(screen.getByRole('button', { name: 'Undo' }));
  expect(writes).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: 'Undo aliases' }));
  await waitFor(() => expect(writes[1]).toEqual({ undo: writes[0] }));
});

it('hides admin bulk actions from members', async () => {
  setAuth({ role: 'member' });
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
  expect(screen.queryByRole('button', { name: 'Send to CRM' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Alias…/ })).toBeNull();
});

it('exports the chosen keys using the stable organisation-key filter', async () => {
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
  const href =
    within(screen.getByRole('toolbar'))
      .getByRole('link', { name: 'Export CSV' })
      .getAttribute('href') ?? '';
  expect(
    decodeFilter(new URL(href, location.origin).searchParams.get('filter') ?? undefined),
  ).toEqual({ field: 'organisation.key', op: 'any_of', value: ['domain:acme.com'] });
});

it('explains a missing sink on hover and focus without offering a send', async () => {
  server.use(http.get('/v1/sinks', () => HttpResponse.json({ sinks: [] })));
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
  const button = screen.getByRole('button', { name: 'Send to CRM' });
  expect(button).toBeDisabled();
  const trigger = button.parentElement?.parentElement as HTMLElement;
  await user.hover(trigger);
  expect(await screen.findByText('No organization sink is set up yet.')).toBeVisible();
  await user.keyboard('{Escape}');
  await user.unhover(trigger);
  const matches = trigger.matches.bind(trigger);
  vi.spyOn(trigger, 'matches').mockImplementation(
    (selector) => selector === ':focus-visible' || matches(selector),
  );
  act(() => trigger.focus());
  expect(screen.getByText('No organization sink is set up yet.')).toBeVisible();
});

it('loads subsequent pages and opens excluded companies from the scope menu', async () => {
  server.use(
    http.get('/v1/organisations', ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.has('cursor')
          ? { ...list, organisations: [companies[1]] }
          : { ...list, organisations: [companies[0]], nextCursor: 'page-2' },
      ),
    ),
    http.get('/v1/organisations/exclusions', () =>
      HttpResponse.json({
        exclusions: [
          {
            key: 'domain:excluded.com',
            name: 'Excluded Company',
            excludedAt: '2026-10-22T00:00:00Z',
            excludedBy: { type: 'user', id: null },
            reason: null,
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('button', { name: 'Show more' }));
  expect(await screen.findByText('Beta')).toBeVisible();
  expect(screen.getByText('2 of 2 loaded')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitem', { name: 'Excluded organizations' }));
  expect(await screen.findByRole('link', { name: 'Excluded Company' })).toHaveAttribute(
    'href',
    '/organisations/domain%3Aexcluded.com',
  );
});

it('keeps every canonical choice and its name when a sort moves selections off the loaded page', async () => {
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/organisations', ({ request }) =>
      HttpResponse.json({
        ...list,
        organisations:
          new URL(request.url).searchParams.get('sort') === 'name'
            ? [{ ...companies[0], key: 'domain:gamma.com', name: 'Gamma' }]
            : companies,
      }),
    ),
    http.post('/v1/organisations/aliases', async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({ changed: true });
    }),
  );
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
  await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }));
  await user.click(screen.getByRole('button', { name: 'Warming up' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Name, A–Z' }));
  await screen.findByText('Gamma');
  expect(screen.queryByRole('checkbox', { name: 'Select Acme' })).toBeNull();
  await user.click(screen.getByRole('button', { name: /Alias…/ }));
  const dialog = screen.getByRole('dialog', { name: 'Alias companies' });
  expect(within(dialog).getAllByRole('radio')).toHaveLength(2);
  expect(within(dialog).getByRole('radio', { name: 'Acme' })).toBeChecked();
  await user.click(within(dialog).getByRole('radio', { name: 'Beta' }));
  expect(within(dialog).getByRole('radio', { name: 'Beta' })).toBeChecked();
  expect(writes).toEqual([]);
  await user.click(within(dialog).getByRole('button', { name: 'Alias 1 company' }));
  await waitFor(() =>
    expect(writes).toEqual([{ canonical: 'domain:beta.com', alias: 'domain:acme.com' }]),
  );
});

it.each(['disabled', 'archived'])(
  'discloses bulk alias cleanup with only %s copy holders',
  async (state) => {
    server.use(
      http.get('/v1/sinks', () =>
        HttpResponse.json({
          sinks:
            state === 'archived'
              ? []
              : SINKS.filter((s) => s.subject === 'organisation').map((s) => ({
                  ...s,
                  enabled: false,
                })),
        }),
      ),
    );
    const { user } = mountAt('/organisations');
    await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }));
    await user.click(screen.getByRole('button', { name: /Alias…/ }));
    const dialog = screen.getByRole('dialog', { name: 'Alias companies' });
    expect(dialog).toHaveTextContent(/existing CRM and warehouse copies/i);
    expect(dialog).toHaveTextContent(/disabled and archived/i);
    expect(dialog).toHaveTextContent(/Datum key cleared and headcount set to 0/i);
    expect(dialog).toHaveTextContent(/canonical company.*updated/i);
  },
);

it.each(['/organisations', '/organisations/domain:acme.com'])(
  'uses the merged sidebar and replacement Members views from %s',
  async (path) => {
    const { user } = mountAt(path);
    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    expect(within(nav).queryByText('Seen in 90 days')).toBeNull();
    expect(within(nav).queryByText('New this month')).toBeNull();
    expect(within(nav).queryByText('Not seen in 30 days')).toBeNull();
    expect(await within(nav).findByRole('link', { name: 'Home' })).toBeVisible();
    expect(
      await within(nav).findByRole('link', {
        name: 'Activity 14 unanswered questions in the last 90 days',
      }),
    ).toBeVisible();
    await user.click(within(nav).getByRole('link', { name: /^Members/ }));
    expect(await screen.findByRole('radio', { name: /Active 90d/ })).toBeVisible();
    expect(screen.getByRole('radio', { name: /Newcomers/ })).toBeVisible();
    expect(screen.getByRole('radio', { name: /Gone quiet/ })).toBeVisible();
  },
);

it.each(['Tag', 'Alias…'])(
  'keeps the %s draft on reload and drops it on a new selection',
  async (action) => {
    const { user, queryClient } = mountAt('/organisations');
    await user.click(await screen.findByRole('checkbox', { name: 'Select loaded organizations' }));
    const open = () =>
      user.click(
        within(screen.getByRole('toolbar')).getByRole('button', {
          name: action === 'Tag' ? 'Tag' : /Alias…/,
        }),
      );
    const tag = () => screen.getByLabelText('Organization tag name');
    const beta = () => screen.getByRole('radio', { name: 'Beta' });
    await open();
    if (action === 'Tag') await user.type(tag(), 'customer');
    else await user.click(beta());
    const gamma = { ...companies[0], name: 'Gamma', id: 'org-2', key: 'domain:gamma.com' };
    server.use(
      http.get('/v1/organisations', () =>
        HttpResponse.json({
          ...list,
          organisations: [gamma, ...companies.slice().reverse()],
          total: 3,
        }),
      ),
    );
    await act(() => queryClient.refetchQueries({ queryKey: ['organisations'] }));
    const tick = await screen.findByRole('checkbox', { name: 'Select Gamma' });
    if (action === 'Tag') expect(tag()).toHaveValue('customer');
    else expect(beta()).toBeChecked();
    await user.click(tick);
    expect(screen.queryByRole('dialog')).toBeNull();
    await open();
    if (action === 'Tag') expect(tag()).toHaveValue('');
    else expect(beta()).not.toBeChecked();
  },
);

it.each([
  ['Tag', 'Cancel'],
  ['Tag', 'Escape'],
  ['Alias', 'Cancel'],
  ['Alias', 'Escape'],
])('clears the company %s draft on %s even for the same companies', async (action, close) => {
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select loaded organizations' }));
  const open = () =>
    user.click(
      within(screen.getByRole('toolbar')).getByRole('button', {
        name: action === 'Tag' ? 'Tag' : /Alias…/,
      }),
    );
  await open();
  if (action === 'Tag') await user.type(screen.getByLabelText('Organization tag name'), 'customer');
  else await user.click(screen.getByRole('radio', { name: 'Beta' }));
  if (close === 'Cancel') await user.click(screen.getByRole('button', { name: 'Cancel' }));
  else await user.keyboard('{Escape}');
  await open();
  if (action === 'Tag') expect(screen.getByLabelText('Organization tag name')).toHaveValue('');
  else expect(screen.getByRole('radio', { name: 'Acme' })).toBeChecked();
});

it('keeps the reviewed send across reordered companies and unchanged sink reads', async () => {
  server.use(http.post('/v1/sinks/:id/send', () => preview()));
  const { queryClient } = await reviewCompanies();
  server.use(
    http.get('/v1/organisations', () =>
      HttpResponse.json({ ...list, organisations: companies.slice().reverse() }),
    ),
  );
  await act(() => queryClient.refetchQueries({ queryKey: ['organisations'] }));
  await act(() => queryClient.refetchQueries({ queryKey: ['sinks'] }));
  expect(screen.getByRole('button', { name: 'Send 1' })).toBeEnabled();
});

it('reports a pending tag failure once and keeps it out of the next selection', async () => {
  const held = deferredResponse();
  server.use(
    http.post('/v1/organisations/tags', async () => {
      await held.promise;
      return HttpResponse.json(
        { error: { code: 'CONFLICT', message: 'Tag changed elsewhere' } },
        { status: 409 },
      );
    }),
  );
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select Acme' }));
  const open = () =>
    user.click(within(screen.getByRole('toolbar')).getByRole('button', { name: 'Tag' }));
  await open();
  await user.type(screen.getByLabelText('Organization tag name'), 'customer');
  await user.click(screen.getByRole('button', { name: 'Apply' }));
  await user.click(screen.getByRole('checkbox', { name: 'Select Beta' }));
  held.resolve();
  await screen.findByText(/Tag changed elsewhere/);
  expect(screen.queryByRole('dialog')).toBeNull();
  await open();
  const dialog = within(screen.getByRole('dialog', { name: 'Tag companies' }));
  expect(dialog.getByLabelText('Organization tag name')).toHaveValue('');
  expect(dialog.queryByRole('alert')).toBeNull();
});
