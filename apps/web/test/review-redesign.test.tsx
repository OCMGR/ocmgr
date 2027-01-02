import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpResponse, http, server } from './failing.js';
import { deferredResponse, mountAt } from './render.js';
import { bodyOf, ITEMS, maskItem, recorded, reset } from './server.js';

beforeEach(reset);
const high = () => [0, 1].map((index) => ({ ...ITEMS[index], id: `high-${index}`, score: 0.99 }));
const preview = {
  member: {
    name: 'Resulting person',
    sources: ['slack', 'github'],
    organisation: { key: 'domain:example.com', name: 'Example' },
  },
  segments: {
    entered: [{ id: 'seg-1', name: 'Regulars', before: 111, after: 112 }],
    left: [{ id: 'seg-2', name: 'Newcomers', before: 5, after: 4 }],
  },
};
function laneServer({ refuse = false, fail = false, skipCount = 0 } = {}) {
  const decided = new Set<string>();
  const batches: Record<string, unknown>[] = [];
  const undos: Record<string, unknown>[] = [];
  const arrived: ReturnType<typeof high> = [];
  server.use(
    http.get('/v1/review', ({ request }) => {
      const query = new URL(request.url).searchParams;
      const items = [...high(), ...arrived, ...ITEMS].filter(
        (item) =>
          !decided.has(item.id) &&
          item.score >= Number(query.get('min_score') ?? 0) &&
          item.score < Number(query.get('max_score') ?? 2),
      );
      return HttpResponse.json({
        items: items.map(maskItem),
        total: items.length,
        oldestOpenAt: new Date(Date.now() - 19 * 86400000).toISOString(),
      });
    }),
    http.post('/v1/review/*', async ({ request }) => {
      const body = (await request.json()) as { dry_run?: boolean };
      if (body.dry_run) return HttpResponse.json({ preview });
      return HttpResponse.json({ linkId: 'single-link', memberId: 'merged' });
    }),
    http.post('/v1/review\\:decide', async ({ request }) => {
      const body = (await request.json()) as { ids: string[] };
      batches.push(body);
      if (fail)
        return HttpResponse.json(
          { error: { code: 'DATABASE', message: 'offline' } },
          { status: 503 },
        );
      const refused = refuse
        ? [{ id: 'high-1', code: 'CONFLICT', message: 'A standing not-the-same assertion' }]
        : [];
      const accepted = body.ids.filter((id) => !refused.some((row) => row.id === id));
      for (const id of accepted) decided.add(id);
      return HttpResponse.json({
        groupId: 'batch-group',
        decided: accepted.map((id) => ({ reviewItemId: id, memberId: 'merged' })),
        refused,
        memberIdsChanged: [],
        auditIds: [],
        profilesRebuilt: 1,
      });
    }),
    http.post('/v1/audit-groups/:id/undo', async ({ request }) => {
      undos.push((await request.json()) as Record<string, unknown>);
      const removed = decided.size - skipCount;
      for (const id of [...decided].slice(0, removed)) decided.delete(id);
      const skipped = [...decided].map((linkId) => ({ linkId, reason: 'already undone' }));
      return HttpResponse.json({ ...(removed ? {} : { unchanged: true }), skipped, removed });
    }),
  );
  return {
    batches,
    undos,
    arrive: () => arrived.push({ ...ITEMS[2], id: 'high-2', score: 0.99 }),
  };
}

describe('approved review layout', () => {
  it('shows independent groups, a real preview, signals, conflicts and progress', async () => {
    laneServer();
    mountAt('/review');
    expect(await screen.findByText('High confidence ≥ 95%')).toHaveTextContent(
      'High confidence ≥ 95% · 2',
    );
    expect(screen.getByText('Needs judgment')).toHaveTextContent('Needs judgment · 3');
    expect(await screen.findByText('Resulting person')).toBeVisible();
    expect(screen.getByText('Regulars')).toBeVisible();
    expect(screen.getByText('111 → 112')).toBeVisible();
    expect(screen.getByText('Leaves segment')).toBeVisible();
    expect(screen.getByTestId('page-summary')).toHaveTextContent('oldest waiting 19 days');
    expect(screen.getByText(/strong signals/)).toBeVisible();
    expect(
      recorded.some(
        (row) => row.path === '/v1/audit' && row.search.get('action') === 'review.decided',
      ),
    ).toBe(true);
  });

  it('selects with X and checkboxes, confirms inline, and sends one batch then its group undo', async () => {
    const { batches, undos } = laneServer();
    const { user } = mountAt('/review');
    expect(await screen.findByRole('button', { name: 'Merge selected (0)' })).toBeDisabled();
    for (const box of screen.getAllByRole('checkbox', { name: /^Select (?!all)/ }))
      expect(box).not.toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'Select all high-confidence pairs' }));
    await screen.findByRole('button', { name: 'Merge selected (2)' });
    // The box just ticked still has focus. It takes no typing, so X is the queue's.
    expect(document.activeElement).toHaveAttribute('type', 'checkbox');
    await user.keyboard('x');
    expect(screen.getByRole('button', { name: 'Merge selected (1)' })).toBeVisible();
    expect(
      screen.getByRole('checkbox', { name: 'Select all high-confidence pairs' }),
    ).toBePartiallyChecked();
    await user.keyboard('b');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Merge selected (1)' }));
    await user.keyboard('{Enter}');
    expect(batches).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Merge 1' }));
    await waitFor(() =>
      expect(batches).toEqual([
        { ids: ['high-1'], decision: 'merge', reason: 'batch: high confidence lane' },
      ]),
    );
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(undos).toEqual([{ reason: 'undo batch merge', allow_relink: true }]),
    );
  });

  it.each([
    [2, 'No merges were undone.'],
    [1, 'Undid 1 merge. Skipped 1.'],
  ] as const)('reports an undo with %i skipped merges', async (skipCount, message) => {
    laneServer({ skipCount });
    const { user } = mountAt('/review');
    await user.click(
      await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
    );
    await user.click(screen.getByRole('button', { name: 'Merge selected (2)' }));
    await user.click(screen.getByRole('button', { name: 'Merge 2' }));
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText('Batch merge undone.')).not.toBeInTheDocument();
  });

  it('a batch merge carries the R reason and shows it before confirming (F-members-22)', async () => {
    const { batches } = laneServer();
    const { user } = mountAt('/review');
    await screen.findByRole('button', { name: /Merge selected/ });
    await user.keyboard('r');
    await user.type(await screen.findByRole('textbox', { name: 'Reason' }), 'Checked every pair.');
    await user.click(screen.getByRole('button', { name: 'Use this reason' }));
    for (const box of screen.getAllByRole('checkbox', { name: /^Select (?!all)/ }))
      if (!(box as HTMLInputElement).checked) await user.click(box);
    await user.click(screen.getByRole('button', { name: 'Merge selected (2)' }));
    expect(screen.getByText('Reason: “Checked every pair.”')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Merge 2' }));
    await waitFor(() => expect(batches).toHaveLength(1));
    expect(batches[0]).toMatchObject({ decision: 'merge', reason: 'Checked every pair.' });
  });

  it('selects only the pairs a search shows', async () => {
    laneServer();
    const { user } = mountAt('/review');
    await screen.findByRole('button', { name: 'Merge selected (0)' });
    await user.click(screen.getByRole('button', { name: 'Find in the loaded pairs' }));
    const find = await screen.findByLabelText('Find in the loaded pairs');
    await user.type(find, 'tomwis');
    await user.click(screen.getByRole('checkbox', { name: 'Select all high-confidence pairs' }));
    expect(screen.getByRole('button', { name: 'Merge selected (1)' })).toBeVisible();
    await user.clear(find);
    expect(await screen.findByRole('button', { name: 'Merge selected (1)' })).toBeVisible();
    // An empty box that loses focus stays where it is, under the same pointer.
    await user.click(screen.getByRole('checkbox', { name: /Select Tomasz/ }));
    expect(screen.getByLabelText('Find in the loaded pairs')).toHaveProperty('tagName', 'INPUT');
    expect(screen.getByRole('button', { name: 'Merge selected (0)' })).toBeVisible();
  });

  it.each([
    ['accepted', 'Decided: the same person'],
    ['rejected', 'Decided: not the same person'],
  ])('offers no decision on a pair already %s', async (status, heading) => {
    const memberId = status === 'accepted' ? 'mem-1' : undefined;
    server.use(
      http.get('/v1/review', () => {
        const item = maskItem(ITEMS[0] as (typeof ITEMS)[number]);
        return HttpResponse.json({
          items: [
            {
              ...item,
              status,
              a: { ...item.a, memberId: memberId ?? 'mem-1' },
              b: { ...item.b, memberId: memberId ?? 'mem-2' },
            },
          ],
          total: 1,
        });
      }),
    );
    const { user } = mountAt(`/review?status=${status}`);
    expect(await screen.findByRole('heading', { name: heading })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Yes, merge' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();
    await user.keyboard('mns');
    expect(recorded.filter((row) => row.path.includes(':decide'))).toEqual([]);
  });

  it('leaves pairs that arrive after a batch merge unticked', async () => {
    const { arrive } = laneServer();
    const { user } = mountAt('/review');
    await user.click(
      await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
    );
    arrive();
    await user.click(await screen.findByRole('button', { name: 'Merge selected (2)' }));
    await user.click(screen.getByRole('button', { name: 'Merge 2' }));
    expect(await screen.findByRole('checkbox', { name: /^Select (?!all)/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Merge selected (0)' })).toBeDisabled();
  });

  it('keeps refused pairs checked and shows their reasons', async () => {
    laneServer({ refuse: true });
    const { user } = mountAt('/review');
    await user.click(
      await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
    );
    await user.click(await screen.findByRole('button', { name: 'Merge selected (2)' }));
    await user.click(screen.getByRole('button', { name: 'Merge 2' }));
    expect(await screen.findByText('Merged 1 pair · 1 could not be merged')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Show 1 refused pair' }));
    expect(await screen.findByText(/A standing not-the-same assertion/)).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /Select Tomasz/ })).toBeChecked();
  });

  it('keeps the checked lane intact after a whole-call failure', async () => {
    laneServer({ fail: true });
    const { user } = mountAt('/review');
    await user.click(
      await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
    );
    await user.click(await screen.findByRole('button', { name: 'Merge selected (2)' }));
    await user.click(screen.getByRole('button', { name: 'Merge 2' }));
    expect(await screen.findByText('Nothing was merged. Try again.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Merge selected (2)' })).toBeEnabled();
  });

  it('disables merging on a dry-run conflict, including M', async () => {
    server.use(
      http.post('/v1/review/*', () =>
        HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Member was erased' } },
          { status: 409 },
        ),
      ),
    );
    const { user } = mountAt('/review');
    expect(await screen.findByText('This merge would be refused: Member was erased')).toBeVisible();
    expect(screen.getByRole('button', { name: /Yes, merge/ })).toBeDisabled();
    await user.keyboard('m');
    expect(
      recorded.filter((row) => row.path.includes(':decide') && !bodyOf(row).dry_run),
    ).toHaveLength(0);
  });

  it('opens consequence tooltips on hover and focus with working docs links', async () => {
    const { user } = mountAt('/review');
    const merge = await screen.findByRole('button', { name: /Yes, merge/ });
    expect(screen.queryByText(/Links the 2 accounts/)).toBeNull();
    await user.hover(merge);
    expect(await screen.findByText(/Links the 2 accounts/)).toBeVisible();
    expect(screen.getByRole('link', { name: /Learn more/ })).toHaveAttribute(
      'href',
      'https://ocmgr.com/docs/members/review#make-a-decision',
    );
    await user.unhover(merge);
    await waitFor(() => expect(screen.queryByText(/Links the 2 accounts/)).toBeNull());
    const matches = merge.matches.bind(merge);
    vi.spyOn(merge, 'matches').mockImplementation(
      (selector) => selector === ':focus-visible' || matches(selector),
    );
    act(() => {
      screen.getByTestId('queue-scroller').focus();
      merge.focus();
    });
    await waitFor(() => expect(screen.getByText(/Links the 2 accounts/)).toBeVisible());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText(/Links the 2 accounts/)).toBeNull());
  });
});

describe('review read states', () => {
  it('shows skeletons and no made-up header count while loading', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('/v1/review', async () => {
        await held;
        return HttpResponse.json({ items: [], total: 0 });
      }),
    );
    mountAt('/review');
    expect(await screen.findAllByRole('status', { name: 'Loading pairs' })).toHaveLength(2);
    expect(screen.queryByTestId('page-summary')?.textContent ?? '').toBe('');
    release();
    expect(await screen.findByText('Nothing to review.')).toBeVisible();
  });

  it('hides an empty lane and shows the empty screen', async () => {
    server.use(http.get('/v1/review', () => HttpResponse.json({ items: [], total: 0 })));
    mountAt('/review');
    expect(await screen.findByText('Nothing to review.')).toBeVisible();
    expect(screen.queryByText(/High confidence/)).toBeNull();
    expect(screen.getByTestId('page-summary')).toHaveTextContent('Nothing waiting.');
  });

  it('retries a failed queue and lane without calling them empty', async () => {
    server.use(
      http.get('/v1/review', () =>
        HttpResponse.json({ error: { code: 'DATABASE', message: 'offline' } }, { status: 503 }),
      ),
    );
    const { user } = mountAt('/review');
    expect(await screen.findByText(/Could not load the high-confidence pairs/)).toBeVisible();
    expect(screen.queryByText('Nothing to review.')).toBeNull();
    server.use(http.get('/v1/review', () => HttpResponse.json({ items: [], total: 0 })));
    await user.click(screen.getAllByRole('button', { name: 'Retry' })[1] as HTMLElement);
    expect(await screen.findByText('Nothing to review.')).toBeVisible();
  });

  it('keeps pair emails scoped, forgets a reveal on navigation and hides locally', async () => {
    server.use(
      http.get('/v1/members/:id', ({ params }) =>
        HttpResponse.json({
          identities: [],
          emails: [
            String(params.id).includes('slack')
              ? 'priya.raghunathan@lattice.com'
              : 'p.raghunathan@lattice.com',
            'unrelated@example.com',
          ],
        }),
      ),
    );
    const { user } = mountAt('/review');
    await user.click(await screen.findByRole('button', { name: 'Show addresses' }));
    expect(await screen.findByText('priya.raghunathan@lattice.com')).toBeVisible();
    expect(screen.queryByText('unrelated@example.com')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Hide addresses' }));
    expect(screen.queryByText('priya.raghunathan@lattice.com')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show addresses' }));
    await screen.findByText('priya.raghunathan@lattice.com');
    fireEvent.click(screen.getByText('Tomasz Wiśniewski ↔ tomwis'));
    expect(screen.queryByText('priya.raghunathan@lattice.com')).toBeNull();
  });
});

it('keeps ambiguous member-level addresses masked', async () => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({ emails: ['priya@lattice.com', 'p-other-account@lattice.com'] }),
    ),
  );
  const { user } = mountAt('/review');
  await user.click(await screen.findByRole('button', { name: 'Show addresses' }));
  await screen.findByRole('button', { name: 'Hide addresses' });
  expect(screen.queryByText('p-other-account@lattice.com')).toBeNull();
  expect(screen.getAllByText('p***@lattice.com')).toHaveLength(2);
});

it('reports a forbidden reveal and keeps both sides masked', async () => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json(
        { error: { code: 'FORBIDDEN', message: 'No write scope' } },
        { status: 403 },
      ),
    ),
  );
  const { user } = mountAt('/review');
  await user.click(await screen.findByRole('button', { name: 'Show addresses' }));
  expect(await screen.findByText("You can't see addresses in this workspace")).toBeVisible();
  expect(screen.getAllByText('p***@lattice.com')).toHaveLength(2);
});

it('leaves the initial preview usable when the preview read fails', async () => {
  server.use(
    http.post('/v1/review/*', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'offline' } }, { status: 503 }),
    ),
  );
  mountAt('/review');
  expect(await screen.findByText('Resulting member')).toBeVisible();
  expect(screen.queryByText('Enters segment')).toBeNull();
  expect(screen.getByRole('button', { name: /Yes, merge/ })).toBeEnabled();
});

it('offers per-member splits to writers and hides batch Undo', async () => {
  laneServer();
  server.use(
    http.get('/auth/context', () =>
      HttpResponse.json({
        signedIn: true,
        user: { id: 'writer', name: 'Writer', email: 'writer@example.test' },
        activeWorkspaceId: 'ws-1',
        workspaces: [{ id: 'ws-1', name: 'Fixture', slug: 'fixture', role: 'member' }],
        methods: {},
      }),
    ),
  );
  const { user } = mountAt('/review');
  await user.click(
    await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
  );
  await user.click(await screen.findByRole('button', { name: 'Merge selected (2)' }));
  await user.click(screen.getByRole('button', { name: 'Merge 2' }));
  const results = await screen.findByRole('region', { name: 'Batch results' });
  expect(screen.queryByText("Each merge can be split from the member's page.")).toBeNull();
  const member = within(results).getByRole('link', { name: 'View member' });
  expect(member).toHaveAttribute('href', '/members/merged');
  await user.hover(member);
  expect(await screen.findByText("Each merge can be split from the member's page.")).toBeVisible();
  expect(screen.getByRole('link', { name: /Learn more/ })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/members/review#make-a-decision',
  );
  expect(screen.queryByRole('button', { name: /Undo/ })).toBeNull();
});

it('loads the rest of the checked lane and sends it in groups, with one Undo for them all', async () => {
  const batches: string[][] = [];
  const undone: string[] = [];
  const all = Array.from({ length: 501 }, (_, index) => ({
    ...ITEMS[0],
    id: `batch-${index}`,
    score: 0.99,
  }));
  server.use(
    http.get('/v1/review', ({ request }) => {
      const q = new URL(request.url).searchParams;
      const lane = q.has('min_score');
      const next = q.has('cursor');
      return HttpResponse.json({
        items: lane ? (next ? all.slice(6) : all.slice(0, 6)).map(maskItem) : [],
        total: q.has('max_score') ? 0 : 501,
        ...(lane && !next ? { nextCursor: 'remaining' } : {}),
      });
    }),
    http.post('/v1/review\\:decide', async ({ request }) => {
      const { ids } = (await request.json()) as { ids: string[] };
      batches.push(ids);
      return HttpResponse.json({
        groupId: `group-${batches.length}`,
        decided: ids.map((id) => ({ reviewItemId: id })),
        refused: [],
        memberIdsChanged: [],
        auditIds: [],
        profilesRebuilt: 0,
      });
    }),
    http.post('/v1/audit-groups/:id/undo', ({ params }) => {
      undone.push(String(params.id));
      return HttpResponse.json({
        removed: batches[undone.length - 1]?.length,
        skipped: [],
        unchanged: false,
      });
    }),
  );
  const { user } = mountAt('/review');
  expect(await screen.findByRole('button', { name: 'Merge selected (0)' })).toBeDisabled();
  await user.click(screen.getByRole('checkbox', { name: 'Select all high-confidence pairs' }));
  expect(screen.getByRole('button', { name: 'Show the other 495' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Merge selected (501)' }));
  await user.click(screen.getByRole('button', { name: 'Merge 501' }));
  await waitFor(() =>
    expect(batches.map((ids) => ids.length)).toEqual([100, 100, 100, 100, 100, 1]),
  );
  expect(await screen.findByRole('button', { name: 'Undo batch 6' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(undone).toEqual([6, 5, 4, 3, 2, 1].map((n) => `group-${n}`)));
  expect(await screen.findAllByRole('button', { name: 'Undone' })).toHaveLength(6);
  expect(screen.getByText('Batch merge undone.')).toBeVisible();
}, 15000);

it('keeps status fixed during a batch and restores decisions with its receipt', async () => {
  laneServer();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.post('/v1/review\\:decide', async () => {
      await held;
      return HttpResponse.json({ groupId: 'held-group', decided: [], refused: [] });
    }),
  );
  const { user } = mountAt('/review');
  await user.click(
    await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
  );
  await user.click(await screen.findByRole('button', { name: 'Merge selected (2)' }));
  await user.click(screen.getByRole('button', { name: 'Merge 2' }));
  try {
    expect(screen.getByRole('combobox', { name: 'Which items' })).toBeDisabled();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Which items' }), 'skipped');
    expect(screen.getByRole('combobox', { name: 'Which items' })).toHaveValue('open');
    expect(screen.getByRole('button', { name: /Yes, merge/ })).toBeDisabled();
  } finally {
    release();
  }
  expect(await screen.findByRole('button', { name: 'Undo batch 1' })).toBeVisible();
  await waitFor(() => expect(screen.getByRole('button', { name: /Yes, merge/ })).toBeEnabled());
  expect(screen.getByRole('combobox', { name: 'Which items' })).toBeEnabled();
});

it('scrolls and announces the actual high-confidence pair on each keyboard move', async () => {
  laneServer();
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
  const { user } = mountAt('/review');
  await screen.findByRole('button', { name: 'Merge selected (0)' });
  const scroller = screen.getByTestId('queue-scroller');
  await waitFor(() =>
    expect(scroller.querySelector('[aria-live]')).toHaveTextContent('Selected pair: Priya'),
  );
  scroll.mockClear();
  act(() => scroller.focus());
  await user.keyboard('j');
  expect(scroller.querySelector('[aria-live]')).toHaveTextContent('Selected pair: Tomasz');
  expect(scroll.mock.instances).toContain(document.getElementById('queue-high-1'));
  scroll.mockRestore();
});

it('refetches the next mounted preview after the optimistic single merge settles', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let merged = false;
  const nextReads: boolean[] = [];
  server.use(
    http.post('/v1/review/*', async ({ request }) => {
      const body = (await request.json()) as { dry_run?: boolean };
      if (body.dry_run) {
        if (request.url.includes(ITEMS[1]?.id ?? 'missing')) nextReads.push(merged);
        return HttpResponse.json({
          preview: {
            ...preview,
            member: { ...preview.member, name: merged ? 'Updated graph' : 'Before merge' },
          },
        });
      }
      await held;
      merged = true;
      return HttpResponse.json({ linkId: 'single-link', memberId: 'merged' });
    }),
  );
  const { user } = mountAt('/review');
  await screen.findByText('Before merge');
  await user.click(screen.getByRole('button', { name: /Yes, merge/ }));
  try {
    await waitFor(() => expect(nextReads).toEqual([false]));
  } finally {
    release();
  }
  expect(await screen.findByText('Updated graph')).toBeVisible();
  expect(nextReads).toEqual([false, true]);
});

it('submits explicitly checked loaded pairs without reading an unchecked page', async () => {
  const { batches } = laneServer();
  let laterReads = 0;
  const all = Array.from({ length: 7 }, (_, index) => ({
    ...ITEMS[0],
    id: `high-${index}`,
    score: 0.99,
  }));
  server.use(
    http.get('/v1/review', ({ request }) => {
      const q = new URL(request.url).searchParams;
      if (q.has('cursor')) {
        laterReads++;
        return HttpResponse.json(
          { error: { code: 'DATABASE', message: 'unchecked page failed' } },
          { status: 503 },
        );
      }
      return HttpResponse.json({
        items: q.has('max_score') ? [] : all.slice(0, 6).map(maskItem),
        total: q.has('max_score') ? 0 : 7,
        ...(q.has('min_score') ? { nextCursor: 'unchecked' } : {}),
      });
    }),
  );
  const { user } = mountAt('/review');
  await screen.findByRole('button', { name: 'Merge selected (0)' });
  await user.click(screen.getAllByRole('checkbox', { name: /Select Priya/ })[0] as HTMLElement);
  await user.click(screen.getByRole('button', { name: 'Merge selected (1)' }));
  await user.click(screen.getByRole('button', { name: 'Merge 1' }));
  await waitFor(() => expect(batches).toHaveLength(1));
  expect(batches[0]?.ids).toEqual(['high-0']);
  expect(laterReads).toBe(0);
});

it('keeps an explicit tick hidden by a search during a merge', async () => {
  const { batches } = laneServer();
  const { user } = mountAt('/review');
  await user.click(await screen.findByRole('checkbox', { name: /Select Priya/ }));
  await user.click(screen.getByRole('checkbox', { name: /Select Tomasz/ }));
  await user.click(screen.getByRole('button', { name: 'Find in the loaded pairs' }));
  const find = await screen.findByLabelText('Find in the loaded pairs');
  await user.type(find, 'tomwis');
  await user.click(screen.getByRole('button', { name: 'Merge selected (1)' }));
  await user.click(screen.getByRole('button', { name: 'Merge 1' }));
  await screen.findByRole('button', { name: 'Undo batch 1' });
  expect(batches[0]).toMatchObject({ ids: ['high-1'] });
  await user.clear(find);
  expect(await screen.findByRole('checkbox', { name: /Select Priya/ })).toBeChecked();
});

it('keeps only refused and unsent ticks after a later batch fails', async () => {
  const pairs = Array.from({ length: 501 }, (_, index) => ({
    ...ITEMS[0],
    score: 0.99,
    id: String(index),
  }));
  let calls = 0;
  server.use(
    http.get('/v1/review', ({ request }) => {
      const q = new URL(request.url).searchParams;
      const rows = calls ? [pairs[0], pairs[500], { ...ITEMS[1], id: 'new', score: 0.99 }] : pairs;
      const more = !calls && !q.has('cursor');
      return HttpResponse.json({
        items: q.has('min_score')
          ? (calls ? rows : more ? pairs.slice(0, 6) : pairs.slice(6)).map(maskItem)
          : [],
        total: q.has('max_score') ? 0 : rows.length,
        ...(more && q.has('min_score') ? { nextCursor: 'more' } : {}),
      });
    }),
    http.post('/v1/review:decide', async ({ request }) => {
      const { ids } = (await request.json()) as { ids: string[] };
      if (++calls > 1)
        return HttpResponse.json(
          { error: { code: 'DATABASE', message: 'offline' } },
          { status: 503 },
        );
      return HttpResponse.json({
        groupId: 'first',
        decided: ids.slice(1).map((reviewItemId) => ({ reviewItemId })),
        refused: [{ id: ids[0], code: 'CONFLICT', message: 'Refused' }],
        memberIdsChanged: [],
        auditIds: [],
        profilesRebuilt: 0,
      });
    }),
  );
  const { user } = mountAt('/review');
  await user.click(
    await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
  );
  await user.click(screen.getByRole('button', { name: 'Merge selected (501)' }));
  await user.click(screen.getByRole('button', { name: 'Merge 501' }));
  await screen.findByText(/The next batch could not be merged/);
  expect(await screen.findByRole('checkbox', { name: /Select Tomasz/ })).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Merge selected (2)' })).toBeEnabled();
});

it('keeps the unloaded part of Select all when a search narrows the merge', async () => {
  const pending = deferredResponse();
  const sent: string[][] = [];
  const rows = [...high(), { ...ITEMS[2], id: 'later', score: 0.99 }];
  server.use(
    http.get('/v1/review', ({ request }) => {
      const q = new URL(request.url).searchParams;
      const lane = q.has('min_score');
      const page = q.has('cursor') ? rows.slice(2) : rows.slice(0, 2);
      return HttpResponse.json({
        items: lane ? page.map(maskItem) : [],
        total: q.has('max_score') ? 0 : rows.length,
        ...(lane && !q.has('cursor') ? { nextCursor: 'later' } : {}),
      });
    }),
    http.post('/v1/review\\:decide', async ({ request }) => {
      const { ids } = (await request.json()) as { ids: string[] };
      sent.push(ids);
      await pending.promise;
      return HttpResponse.json({
        groupId: 'one',
        decided: ids.map((reviewItemId) => ({ reviewItemId })),
        refused: [],
      });
    }),
  );
  const { user } = mountAt('/review');
  await user.click(
    await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
  );
  await user.click(screen.getByRole('button', { name: 'Find in the loaded pairs' }));
  const find = await screen.findByLabelText('Find in the loaded pairs');
  await user.type(find, 'tomwis');
  await user.click(screen.getByRole('button', { name: 'Merge selected (1)' }));
  await user.click(screen.getByRole('button', { name: 'Merge 1' }));
  try {
    await waitFor(() => expect(sent).toEqual([['high-1']]));
    await user.clear(find);
  } finally {
    pending.resolve();
  }
  await screen.findByRole('button', { name: 'Undo batch 1' });
  expect(screen.getByRole('checkbox', { name: /Select Priya/ })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: /Select Tomasz/ })).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Merge selected (2)' })).toBeEnabled();
});

function resizeLane() {
  const listeners = new Set<() => void>();
  let phone = false;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: phone && query === '(max-width: 767px)',
    media: query,
    addEventListener: (_: string, listener: () => void) => {
      if (query === '(max-width: 767px)') listeners.add(listener);
    },
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
  return async () => {
    act(() => {
      phone = true;
      for (const notify of listeners) notify();
    });
    await screen.findByRole('button', { name: /2 near-certain pairs/ });
    act(() => {
      phone = false;
      for (const notify of listeners) notify();
    });
  };
}

it('keeps a remounted lane busy and applies a decision received after resize', async () => {
  const resize = resizeLane();
  const pending = deferredResponse();
  laneServer();
  server.use(
    http.post('/v1/review\\:decide', async () => {
      await pending.promise;
      return HttpResponse.json({
        groupId: 'one',
        decided: [{ reviewItemId: 'high-0' }],
        refused: [],
      });
    }),
  );
  try {
    const { user } = mountAt('/review');
    await user.click(await screen.findByRole('checkbox', { name: /Select Priya/ }));
    await user.click(screen.getByRole('button', { name: 'Merge selected (1)' }));
    await user.click(screen.getByRole('button', { name: 'Merge 1' }));
    await screen.findByText(/Merging 1/);
    await resize();
    const box = await screen.findByRole('checkbox', { name: /Select Priya/ });
    expect(box).toBeDisabled();
    pending.resolve();
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).not.toBeChecked();
  } finally {
    pending.resolve();
    vi.unstubAllGlobals();
  }
});

it('keeps the reason if the lane unmounts before the first merge request', async () => {
  const resize = resizeLane();
  const pending = deferredResponse();
  const { batches } = laneServer();
  server.use(
    http.get('/v1/review', async ({ request }) => {
      const q = new URL(request.url).searchParams;
      if (q.has('cursor')) await pending.promise;
      return HttpResponse.json({
        items: q.has('min_score')
          ? high()
              .slice(q.has('cursor') ? 1 : 0, q.has('cursor') ? 2 : 1)
              .map(maskItem)
          : [],
        total: q.has('max_score') ? 0 : 2,
        ...(q.has('min_score') && !q.has('cursor') ? { nextCursor: 'other' } : {}),
      });
    }),
  );
  try {
    const { user } = mountAt('/review');
    await user.click(
      await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
    );
    await user.keyboard('r');
    await user.type(await screen.findByRole('textbox', { name: 'Reason' }), 'Checked in person');
    await user.click(screen.getByRole('button', { name: 'Use this reason' }));
    await user.click(screen.getByRole('button', { name: 'Merge selected (2)' }));
    expect(await screen.findByRole('button', { name: 'Collecting…' })).toBeDisabled();
    expect(screen.queryByRole('group', { name: 'Confirm batch merge' })).toBeNull();
    await resize();
    pending.resolve();
    await user.click(await screen.findByRole('button', { name: 'Merge selected (2)' }));
    expect(batches).toEqual([]);
    expect(await screen.findByText('Reason: “Checked in person”')).toBeVisible();
  } finally {
    pending.resolve();
    vi.unstubAllGlobals();
  }
});

function pagedLane(lastPage: () => Promise<Response>) {
  const { batches } = laneServer();
  server.use(
    http.get('/v1/review', ({ request }) => {
      const q = new URL(request.url).searchParams;
      if (q.has('cursor')) return lastPage();
      const lane = q.has('min_score');
      return HttpResponse.json({
        items: lane ? high().slice(0, 1).map(maskItem) : [],
        total: q.has('max_score') ? 0 : 2,
        ...(lane ? { nextCursor: 'rest' } : {}),
      });
    }),
  );
  return batches;
}

async function reviewAll() {
  const view = mountAt('/review');
  await view.user.click(
    await screen.findByRole('checkbox', { name: 'Select all high-confidence pairs' }),
  );
  await view.user.click(screen.getByRole('button', { name: 'Merge selected (2)' }));
  return view;
}

it('excludes a new pair arriving on the last page after the merge question opens', async () => {
  let later = high().slice(1);
  const batches = pagedLane(async () =>
    HttpResponse.json({ items: later.map(maskItem), total: 2 }),
  );
  const { user } = await reviewAll();
  const confirm = await screen.findByRole('button', { name: 'Merge 2' });
  later = [{ ...ITEMS[2], id: 'new', score: 0.99 }];
  await user.click(confirm);
  await waitFor(() => expect(batches).toHaveLength(1));
  expect(batches[0]?.ids).toEqual(['high-0', 'high-1']);
});

it('keeps the question and its exact IDs through a reordered, growing lane reload', async () => {
  const { batches } = laneServer();
  const { user, queryClient } = await reviewAll();
  await screen.findByRole('button', { name: 'Merge 2' });
  const rows = [{ ...ITEMS[2], id: 'new', score: 0.99 }, ...high().reverse()];
  server.use(
    http.get('/v1/review', () => HttpResponse.json({ items: rows.map(maskItem), total: 3 })),
  );
  await act(() => queryClient.refetchQueries({ queryKey: ['review', 'open', 0.95] }));
  await waitFor(() => expect(screen.getByText('High confidence ≥ 95%')).toHaveTextContent('· 3'));
  const question = screen.getByRole('group', { name: 'Confirm batch merge' });
  expect(question).toHaveTextContent('Merge 2 pairs?');
  await user.click(within(question).getByRole('button', { name: 'Merge 2' }));
  await waitFor(() => expect(batches).toHaveLength(1));
  expect(batches[0]?.ids).toEqual(['high-0', 'high-1']);
});

it.each(['ticks', 'search', 'filter', 'cancel'])(
  'drops the batch question on %s',
  async (change) => {
    const { batches } = laneServer();
    const { user } = await reviewAll();
    await screen.findByRole('button', { name: 'Merge 2' });
    if (change === 'ticks')
      await user.click(screen.getByRole('checkbox', { name: /Select Tomasz/ }));
    if (change === 'search') {
      await user.click(screen.getByRole('button', { name: 'Find in the loaded pairs' }));
      await user.type(await screen.findByLabelText('Find in the loaded pairs'), 'tomwis');
    }
    if (change === 'filter') await user.selectOptions(screen.getByLabelText('Score floor'), '0.9');
    if (change === 'cancel') await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: 'Confirm batch merge' })).toBeNull();
    expect(batches).toEqual([]);
  },
);

it('discards a loading review when a tick changes and leaves the new ticks alone', async () => {
  const held = deferredResponse();
  const batches = pagedLane(async () => {
    await held.promise;
    return HttpResponse.json({ items: high().slice(1).map(maskItem), total: 2 });
  });
  const { user } = await reviewAll();
  try {
    expect(screen.getByRole('button', { name: /Collecting/ })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /Select Priya/ }));
  } finally {
    held.resolve();
  }
  await screen.findByRole('checkbox', { name: /Select Tomasz/ });
  expect(screen.queryByRole('group', { name: 'Confirm batch merge' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Merge selected (1)' })).toBeEnabled();
  expect(batches).toEqual([]);
});

it('reports a failed page read before asking for a batch merge', async () => {
  const batches = pagedLane(async () =>
    HttpResponse.json({ error: { code: 'DATABASE', message: 'offline' } }, { status: 503 }),
  );
  await reviewAll();
  expect(await screen.findByText(/Could not load the high-confidence pairs/)).toBeVisible();
  expect(screen.queryByRole('group', { name: 'Confirm batch merge' })).toBeNull();
  expect(batches).toEqual([]);
});

it('asks about the number actually collected when the last page shrinks', async () => {
  const batches = pagedLane(async () => HttpResponse.json({ items: [], total: 1 }));
  const { user } = await reviewAll();
  const question = await screen.findByRole('group', { name: 'Confirm batch merge' });
  expect(question).toHaveTextContent('Merge 1 pair?');
  await user.click(within(question).getByRole('button', { name: 'Merge 1' }));
  await waitFor(() => expect(batches).toHaveLength(1));
  expect(batches[0]?.ids).toEqual(['high-0']);
});

it('lets the server refuse reviewed pairs even if they all disappear on reload', async () => {
  const { batches } = laneServer({ refuse: true });
  const { user, queryClient } = await reviewAll();
  await screen.findByRole('button', { name: 'Merge 2' });
  server.use(http.get('/v1/review', () => HttpResponse.json({ items: [], total: 0 })));
  await act(() => queryClient.refetchQueries({ queryKey: ['review', 'open', 0.95] }));
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: /Select Priya/ })).toBeNull());
  await user.click(screen.getByRole('button', { name: 'Merge 2' }));
  await screen.findByRole('button', { name: 'Show 1 refused pair' });
  expect(batches[0]?.ids).toEqual(['high-0', 'high-1']);
});
