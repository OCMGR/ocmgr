import { act, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeFilter } from '../src/lib/filter-url.js';
import { mountAt } from './render.js';
import { bodyOf, recorded, reset, SEGMENTS, server } from './server.js';

const segment = {
  ...SEGMENTS[0],
  id: 'seg-1',
  name: 'Cross-platform regulars',
  sentence: 'People with 3 or more linked accounts',
  definition: { filter: { all: [{ field: 'contact.identity_count', op: 'gte', value: 3 }] } },
  memberCount: 111,
  teamExcluded: 12,
  owner: { kind: 'user', id: 'user-1', name: 'Ada Lovelace' },
  sizeHistory: [
    { weekStart: '2026-10-05', memberCount: 90 },
    { weekStart: '2026-10-12', memberCount: 111 },
  ],
  usedBy: { routingRules: 2, sinks: [{ kind: 'hubspot', label: 'HubSpot', count: 1 }], reports: 1 },
  refresh: { inProgress: false, pagesDone: 1, queuedAt: null },
};
function keyboardFocus(node: HTMLElement) {
  const matches = node.matches.bind(node);
  vi.spyOn(node, 'matches').mockImplementation(
    (selector) => selector === ':focus-visible' || matches(selector),
  );
  act(() => node.focus());
}
const failure = () =>
  HttpResponse.json(
    { error: { code: 'DATABASE', message: 'Database unavailable' } },
    { status: 503 },
  );
const writes = (path: string) => recorded.filter((r) => r.path === path && r.method === 'POST');

beforeEach(() => {
  reset();
  localStorage.clear();
  server.use(
    http.get('/v1/segments', () => HttpResponse.json({ segments: [segment], total: 1 })),
    http.get('/v1/segments/seg-1', () => HttpResponse.json(segment)),
  );
});

describe('approved segments list', () => {
  it('uses B7 summaries, usage, owner and history without per-row reads', async () => {
    const { user } = mountAt('/segments');
    expect(await screen.findByText(segment.sentence)).toBeVisible();
    expect(screen.getByText(/1 saved audience/)).toBeVisible();
    expect(screen.getByText('You')).toBeVisible();
    expect(screen.getByRole('img', { name: 'Size by week: 90, 111' })).toBeVisible();
    expect(screen.getByRole('link', { name: '2 routing rules' })).toHaveAttribute(
      'href',
      expect.stringContaining('routing'),
    );
    expect(screen.getByRole('link', { name: '1 sink · HubSpot' })).toHaveAttribute(
      'href',
      expect.stringContaining('destinations'),
    );
    // Two uses, then the rest behind a count with their names (DESIGN.md rule 9).
    expect(screen.getByText('+1')).toHaveAttribute('title', '1 report');
    expect(recorded.filter((r) => r.path === '/v1/segments/seg-1')).toHaveLength(0);
    await user.click(screen.getByRole('link', { name: '+12' }));
    expect(await screen.findByRole('combobox', { name: 'Movement window' })).toHaveValue('7');
  });
  it('seeds templates without saving and supports keyboard tooltip focus', async () => {
    const { user, router } = mountAt('/segments');
    const template = await screen.findByRole('link', { name: 'Gone quiet' });
    keyboardFocus(template);
    expect(await screen.findByRole('dialog', { name: 'Gone quiet' })).toHaveTextContent(
      'Opens New segment with this filter filled in.',
    );
    await user.keyboard('{Escape}');
    await user.click(template);
    await waitFor(() => expect(router.state.location.search.open).toBe('new'));
    const filter = decodeFilter(router.state.location.search.filter as string);
    expect(filter).toMatchObject({
      all: [
        { field: 'activity.count', where: { within_last_days: 90 } },
        { field: 'activity.last_at' },
      ],
    });
    expect(await screen.findByRole('textbox', { name: 'Name' })).toHaveValue('Gone quiet');
    expect(writes('/v1/segments')).toHaveLength(0);
  });
  it('has an honest empty state and hover help', async () => {
    server.use(http.get('/v1/segments', () => HttpResponse.json({ segments: [], total: 0 })));
    const { user } = mountAt('/segments');
    const empty = await screen.findByText('No segments yet.');
    await user.hover(empty);
    expect(await screen.findByRole('dialog', { name: 'No segments yet.' })).toHaveTextContent(
      'A segment is a filter you keep',
    );
    expect(screen.getByRole('link', { name: 'New segment' })).toBeVisible();
  });
  it('shows loading rows then a retryable error', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('/v1/segments', async () => {
        await gate;
        return failure();
      }),
    );
    const { user } = mountAt('/segments');
    expect(await screen.findAllByTestId('segment-skeleton')).toHaveLength(5);
    release();
    expect(await screen.findByText("Segments can't be read right now.")).toBeVisible();
    expect(screen.queryByText('No segments yet.')).toBeNull();
    server.use(
      http.get('/v1/segments', () => HttpResponse.json({ segments: [segment], total: 1 })),
    );
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(segment.sentence)).toBeVisible();
  });
  it('refreshes an unevaluated row and keeps unknown sizes distinct from empty', async () => {
    server.use(
      http.get('/v1/segments', () =>
        HttpResponse.json({
          segments: [{ ...segment, evaluatedAt: undefined, memberCount: 0 }],
          total: 1,
        }),
      ),
    );
    const { user } = mountAt('/segments');
    await user.click(await screen.findByRole('button', { name: 'Refresh now' }));
    await waitFor(() => expect(writes('/v1/segments/seg-1/refresh')).toHaveLength(1));
    expect(screen.queryByRole('link', { name: 'Edit filter' })).toBeNull();
  });
});

describe('approved segment detail', () => {
  it('creates a CRM sink off, then verifies before enabling delivery', async () => {
    const calls: { method: string; path: string; body?: unknown }[] = [];
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            { id: 'crm-1', name: 'HubSpot', kind: 'piece', connector: 'piece:hubspot' },
          ],
        }),
      ),
      http.post('/v1/sinks', async ({ request }) => {
        calls.push({ method: 'POST', path: 'create', body: await request.json() });
        return HttpResponse.json({ id: 'sink-new' });
      }),
      http.post('/v1/sinks/sink-new/verify', () => {
        calls.push({ method: 'POST', path: 'verify' });
        return HttpResponse.json({ ok: true });
      }),
      http.patch('/v1/sinks/sink-new', async ({ request }) => {
        calls.push({ method: 'PATCH', path: 'enable', body: await request.json() });
        return HttpResponse.json({ id: 'sink-new' });
      }),
    );
    const { user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('button', { name: 'Use this segment' }));
    await user.click(screen.getByRole('menuitem', { name: 'Sync to CRM' }));
    expect(calls).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Create sink' }));
    await screen.findByRole('button', { name: 'Switch on delivery' });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: 'create',
        body: {
          name: `${segment.name} → HubSpot`,
          mapping: 'hubspot',
          connection_id: 'crm-1',
          filter: { segment_id: 'seg-1' },
          enabled: false,
        },
      },
    ]);
    await user.click(screen.getByRole('button', { name: 'Switch on delivery' }));
    await waitFor(() =>
      expect(calls.slice(1)).toEqual([
        { method: 'POST', path: 'verify' },
        { method: 'PATCH', path: 'enable', body: { enabled: true } },
      ]),
    );
  });
  it('does not enable a CRM sink when verification fails', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            { id: 'crm-1', name: 'Salesforce', kind: 'piece', connector: 'piece:salesforce' },
          ],
        }),
      ),
      http.post('/v1/sinks', () => HttpResponse.json({ id: 'sink-new' })),
      http.post('/v1/sinks/sink-new/verify', () =>
        HttpResponse.json({ ok: false, message: 'Mapping needs attention' }),
      ),
    );
    const { user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('button', { name: 'Use this segment' }));
    await user.click(screen.getByRole('menuitem', { name: 'Sync to CRM' }));
    await user.click(screen.getByRole('button', { name: 'Create sink' }));
    await user.click(await screen.findByRole('button', { name: 'Switch on delivery' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Mapping needs attention');
    expect(recorded.some((r) => r.method === 'PATCH' && r.path === '/v1/sinks/sink-new')).toBe(
      false,
    );
  });
  it('resolves missing history names without linking erased members', async () => {
    server.use(
      http.get('/v1/segments/seg-1/history', () =>
        HttpResponse.json({
          totals: { entered: 0, left: 1 },
          transitions: [
            { memberId: 'erased', direction: 'left', kind: 'filter', at: '2026-10-19T09:12:00Z' },
          ],
        }),
      ),
      http.get('/v1/members/erased', () =>
        HttpResponse.json(
          { error: { code: 'NOT_FOUND', message: 'Member not found' } },
          { status: 404 },
        ),
      ),
    );
    mountAt('/segments?open=seg-1&tab=history');
    expect(await screen.findByText('Erased member')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Erased member' })).toBeNull();
    expect(screen.queryByText('erased')).toBeNull();
  });
  it('shows B8 changes, totals, direction and window across keyboard selection', async () => {
    const reads: URL[] = [];
    server.use(
      http.get('/v1/segments/seg-1/history', ({ request }) => {
        reads.push(new URL(request.url));
        return HttpResponse.json({
          totals: { entered: 14, left: 3 },
          transitions: [
            {
              memberId: 'mem-1',
              name: 'Priya Raghunathan',
              title: 'Engineer',
              organisation: { id: 'org-1', name: 'Acme' },
              kind: 'filter',
              direction: 'entered',
              at: '2026-10-19T09:12:00Z',
              change: {
                summary: 'linked a 3rd account (GitHub)',
                field: 'contact.identity_count',
                from: 2,
                to: 3,
              },
              sizeAfter: 111,
            },
            {
              memberId: 'gone',
              name: 'Erased member',
              kind: 'explicit',
              direction: 'left',
              at: '2026-10-18T09:12:00Z',
            },
            {
              memberId: 'status-only',
              name: 'Status only',
              kind: 'status',
              direction: 'status',
              at: '2026-10-18T09:12:00Z',
            },
          ],
        });
      }),
    );
    const { user } = mountAt('/segments?open=seg-1&tab=history');
    expect(await screen.findByText('linked a 3rd account (GitHub)')).toBeVisible();
    expect(screen.getByText('accounts 2 → 3')).toBeVisible();
    expect(screen.getByText('Engineer at Acme')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Erased member' })).toBeNull();
    expect(screen.queryByText('Status only')).toBeNull();
    expect(reads[0]?.searchParams.get('include')).toBe('title,organisation');
    const all = screen.getByRole('radio', { name: 'All17' });
    all.focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(reads.at(-1)?.searchParams.get('direction')).toBe('entered'));
    expect(screen.getByRole('radio', { name: 'Entered14' })).toHaveFocus();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Movement window' }), 'all');
    await waitFor(() => expect(reads.at(-1)?.searchParams.has('since')).toBe(false));
  });
  it('has empty and failed movement states with recovery', async () => {
    server.use(http.get('/v1/segments/seg-1/history', failure));
    const { user } = mountAt('/segments?open=seg-1&tab=history');
    expect(await screen.findByText("Couldn't load movement")).toBeVisible();
    server.use(
      http.get('/v1/segments/seg-1/history', () =>
        HttpResponse.json({ transitions: [], totals: { entered: 0, left: 0 } }),
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await user.click(await screen.findByRole('button', { name: 'Show all time' }));
    expect(await screen.findByText('No movement yet.')).toBeVisible();
  });
  it('changes scope on the members table without changing the headline', async () => {
    const { user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('button', { name: 'Community' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Team only' }));
    await waitFor(() =>
      expect(
        recorded.some(
          (r) =>
            r.path === '/v1/members' &&
            r.search.get('segment') === 'seg-1' &&
            r.search.get('team') === 'true',
        ),
      ).toBe(true),
    );
    expect(screen.getByTestId('segment-member-count')).toHaveTextContent('111 people');
  });
  it('counts All and each status in the scope selected for the member table', async () => {
    const tableReads: URLSearchParams[] = [];
    server.use(
      http.get('/v1/members', ({ request }) => {
        const query = new URL(request.url).searchParams;
        const scope = query.get('team');
        const counts = scope === 'all' ? [7, 4, 2] : scope === 'true' ? [2, 1, 0] : [5, 3, 2];
        const status = query.get('segment_status');
        if (query.get('segment') === 'seg-1' && query.get('limit') !== '1') tableReads.push(query);
        return HttpResponse.json({
          members: [],
          total: counts[status === 'contacted' ? 1 : status === 'blocked' ? 2 : 0],
        });
      }),
    );
    const { user } = mountAt('/segments?open=seg-1&tab=members');
    for (const [scope, team, all, contacted, blocked] of [
      ['Community', 'false', 5, 3, 2],
      ['Everyone', 'all', 7, 4, 2],
      ['Team only', 'true', 2, 1, 0],
    ] as const) {
      if (scope !== 'Community') {
        await user.click(
          screen.getByRole('button', { name: scope === 'Everyone' ? 'Community' : 'Everyone' }),
        );
        await user.click(screen.getByRole('menuitemradio', { name: scope }));
      }
      await waitFor(() => {
        expect(tableReads.at(-1)?.get('team')).toBe(team);
        expect(screen.getByTestId('segment-members-all')).toHaveTextContent(`All${all}`);
        expect(screen.getByRole('button', { name: /Contacted/ })).toHaveTextContent(
          `Contacted${contacted}`,
        );
        expect(screen.getByRole('button', { name: /Blocked/ })).toHaveTextContent(
          `Blocked${blocked}`,
        );
      });
    }
  });
  it('confirms Slack posting, discovers channels and creates the segment rule', async () => {
    const { user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('button', { name: 'Use this segment' }));
    await user.click(screen.getByRole('menuitem', { name: 'Post entries to Slack' }));
    expect(writes('/v1/routing-rules')).toHaveLength(0);
    await screen.findByRole('option', { name: '#support' });
    await user.selectOptions(screen.getByLabelText('Channel'), 'C0SUPPORT');
    await user.click(screen.getByRole('button', { name: 'Create rule' }));
    await waitFor(() => expect(writes('/v1/routing-rules')).toHaveLength(1));
    expect(bodyOf(writes('/v1/routing-rules')[0])).toMatchObject({
      event_types: ['segment.entered'],
      filter: { segment: 'seg-1' },
      destination_connection_id: 'c1',
      destination_channel_id: 'C0SUPPORT',
      enabled: true,
    });
  });
  it('loads the header skeleton and offers retry after a status failure', async () => {
    let release = () => {};
    const pending = new Promise<void>((r) => {
      release = r;
    });
    server.use(
      http.get('/v1/segments/seg-1', async () => {
        await pending;
        return failure();
      }),
    );
    mountAt('/segments?open=seg-1');
    expect(await screen.findByRole('status', { name: 'Loading segment' })).toBeVisible();
    release();
    expect(await screen.findByText("Couldn't load this segment.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
  });
});

describe('approved segment editor', () => {
  it('shows the server sentence, organizations, share and saved count; always previews community', async () => {
    const requests: unknown[] = [];
    server.use(
      http.post('/v1/segments/preview', async ({ request }) => {
        requests.push(await request.json());
        return HttpResponse.json({
          count: 804,
          sentence: segment.sentence,
          sample: [
            {
              memberId: 'mem-1',
              name: 'Priya',
              organisation: { id: 'org-1', key: 'acme', name: 'Acme' },
            },
          ],
        });
      }),
    );
    const { user } = mountAt('/segments?open=seg-1&tab=filter');
    expect(await screen.findByText('804')).toBeVisible();
    expect(screen.getByTestId('preview-sentence')).toHaveTextContent(segment.sentence);
    expect(screen.getByText('Acme')).toBeVisible();
    expect(requests[0]).toMatchObject({ team: false });
    expect(screen.getByText(/Saved:/)).toHaveTextContent('111');
    keyboardFocus(screen.getByText('In words'));
    expect(await screen.findByRole('dialog', { name: 'In words' })).toHaveTextContent(
      'The same sentence shows',
    );
    await user.keyboard('{Escape}');
    await user.type(screen.getByRole('textbox', { name: 'Name' }), ' edited');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('dialog', { name: 'Discard changes?' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue(
      'Cross-platform regulars edited',
    );
  });
  it('starts explicit-only and saves a new segment with the API', async () => {
    const { user, router } = mountAt('/segments?open=new');
    expect(await screen.findByText('Only people added by hand')).toBeVisible();
    expect(screen.getByTestId('preview-count')).toHaveTextContent('—');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Conference speakers');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(writes('/v1/segments')).toHaveLength(1));
    expect(bodyOf(writes('/v1/segments')[0])).toMatchObject({
      name: 'Conference speakers',
      definition: {},
      statuses: [],
    });
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ open: 'seg-new', tab: 'members' }),
    );
  });
  it('has loading and failed preview states, and retries', async () => {
    let release = () => {};
    const pending = new Promise<void>((r) => {
      release = r;
    });
    server.use(
      http.post('/v1/segments/preview', async () => {
        await pending;
        return failure();
      }),
    );
    const { user } = mountAt('/segments?open=seg-1&tab=filter');
    expect(await screen.findByRole('status', { name: 'Loading preview' })).toBeVisible();
    release();
    expect(await screen.findByText('Preview unavailable')).toBeVisible();
    server.use(
      http.post('/v1/segments/preview', () =>
        HttpResponse.json({ count: 0, sentence: segment.sentence, sample: [] }),
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No matches')).toBeVisible();
    expect(screen.queryByRole('link', { name: /See all/ })).toBeNull();
  });
});
