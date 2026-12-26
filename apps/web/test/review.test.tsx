/**
 * The review queue, driven the way a reviewer drives it.
 *
 * These are the assertions that matter for this screen: that J and K move the
 * selection, that M sends exactly one decide with the reason the UI promised,
 * that the row leaves the queue before the response arrives, and that the
 * undo offered afterwards is the real `DELETE /v1/links/{id}` rather than a
 * button that only looks like one.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { bodyOf, ITEMS, maskItem, recorded, reset, server } from './server.js';

const queue = () => screen.getByTestId('queue-scroller');
const selected = () => queue().querySelector('[aria-current="true"]');

const decides = () => recorded.filter((r) => r.path.includes(':decide') && !bodyOf(r).dry_run);

beforeEach(() => {
  reset();
  globalThis.sessionStorage?.clear();
});

describe('the queue', () => {
  it('opens on the first pair, and names the person against the other account', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    // Not "Priya Raghunathan ↔ Priya Raghunathan": the point of the row is the
    // account on the right.
    expect(screen.queryByText('Priya Raghunathan ↔ Priya Raghunathan')).toBeNull();
    expect(selected()).toHaveTextContent('Priya Raghunathan ↔ priyar');
    expect(
      await screen.findByRole('heading', { name: 'Are these the same person?' }),
    ).toBeVisible();
    await user.keyboard('{Escape}');
  });

  it('says why this pair was held, in the wire’s words rather than the matcher’s', async () => {
    const { user } = mountAt('/review');
    await user.hover(await screen.findByRole('button', { name: 'How this score was calculated' }));
    // Not the gate line as the scorer wrote it — "linking these would make a
    // member of 7 identities, over the cap of 5" is a sentence about a data
    // model. The reviewer is told what it costs them.
    expect(
      await screen.findByText('Merging would give this person 7 linked accounts.'),
    ).toBeVisible();
  });

  it('J and K walk the list', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    await user.keyboard('j');
    await waitFor(() => expect(selected()).toHaveTextContent('Tomasz Wiśniewski ↔ tomwis'));

    await user.keyboard('j');
    await waitFor(() => expect(selected()).toHaveTextContent('Mei Tanaka ↔ Mei Tanaka'));

    await user.keyboard('k');
    await waitFor(() => expect(selected()).toHaveTextContent('Tomasz Wiśniewski ↔ tomwis'));

    // The list has three items; K at the top and J at the bottom stay put
    // rather than wrapping, because a reviewer holding a key should stop at the
    // end, not start again on items they have just passed.
    await user.keyboard('kk');
    await waitFor(() => expect(selected()).toHaveTextContent('Priya Raghunathan ↔ priyar'));
  });

  it.each(['open', 'skipped'])('opens a deep-linked pair on a later %s page', async (status) => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('*/v1/review', ({ request }) => {
        if (new URL(request.url).searchParams.get('min_score') === '0.95')
          return HttpResponse.json({ items: [], total: 0 });
        const later = new URL(request.url).searchParams.get('cursor') === 'page-2';
        return HttpResponse.json({
          items: (later ? ITEMS.slice(1) : ITEMS.slice(0, 1)).map((item) =>
            new URL(request.url).searchParams.has('unmask') ? item : maskItem(item),
          ),
          total: ITEMS.length,
          statusCounts: {},
          ...(later ? {} : { nextCursor: 'page-2' }),
        });
      }),
    );
    // A member page deep-links the pair it proposes. While the queue pages
    // towards it, the top of the queue is drawn — and the selection must not
    // settle there, or the reviewer arrives on the wrong pair with the right
    // buttons.
    const { user } = mountAt(`/review?item=rev-3&status=${status}`);
    await waitFor(() => expect(selected()).toHaveTextContent('Mei Tanaka ↔ Mei Tanaka'));
    await user.click(screen.getByRole('button', { name: 'Show addresses' }));
    await waitFor(() => expect(selected()).toHaveTextContent('Mei Tanaka ↔ Mei Tanaka'));
    await user.click(screen.getByRole('button', { name: 'Hide addresses' }));
    await waitFor(() => expect(selected()).toHaveTextContent('Mei Tanaka ↔ Mei Tanaka'));
  });

  it('moves a pair link on once the pair is decided, so Back and reload find a pair', async () => {
    const { user, router } = mountAt('/review?item=rev-2');
    await waitFor(() => expect(selected()).toHaveTextContent('Tomasz Wiśniewski ↔ tomwis'));
    await user.keyboard('n');
    await waitFor(() => expect(decides()).toHaveLength(1));
    expect(router.state.location.search).toMatchObject({ item: 'rev-3' });
    const status = await screen.findByLabelText('Which items');
    await user.selectOptions(status, 'linked');
    await waitFor(() => expect(status).toHaveValue('linked'));
    router.history.back();
    await waitFor(() => expect(status).toHaveValue('open'));
    expect(router.state.location.search).toMatchObject({ item: 'rev-3' });
    await waitFor(() => expect(selected()).toHaveTextContent('Mei Tanaka ↔ Mei Tanaka'));
    expect(screen.queryByText(/The item you followed is not in this queue/)).toBeNull();
  });

  it('waits for a new selection when a linked pair is missing', async () => {
    const { user } = mountAt('/review?item=rev-missing');
    await screen.findByText(/The item you followed is not in this queue/);
    expect(selected()).toBeNull();
    await user.keyboard('mns');
    expect(decides()).toHaveLength(0);
    await user.keyboard('j');
    await waitFor(() => expect(selected()).toHaveTextContent('Priya Raghunathan ↔ priyar'));
    await user.keyboard('s');
    await waitFor(() => expect(decides()).toHaveLength(1));
  });

  it.each(['regular', 'near-certain'])(
    'stops searching for a linked pair after a failed %s page',
    async (lane) => {
      const { server, http, HttpResponse } = await import('./failing.js');
      let laterPages = 0;
      server.use(
        http.get('*/v1/review', ({ request }) => {
          if (
            (new URL(request.url).searchParams.get('min_score') === '0.95') !==
            (lane === 'near-certain')
          )
            return HttpResponse.json({ items: [], total: 0 });
          if (new URL(request.url).searchParams.get('cursor') === 'page-2') {
            laterPages += 1;
            return HttpResponse.json(
              { error: { code: 'INTERNAL', message: 'the queue fell over' } },
              { status: 500 },
            );
          }
          return HttpResponse.json({
            items: ITEMS.slice(0, 1),
            total: ITEMS.length,
            statusCounts: {},
            nextCursor: 'page-2',
          });
        }),
      );
      mountAt('/review?item=rev-3&status=open');
      await waitFor(() => expect(laterPages).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(laterPages).toBe(1);
      // Nothing is selected: the top of the queue is not the pair the link named.
      expect(selected()).toBeNull();
      expect(await screen.findByText('Could not read the queue. Try again.')).toBeVisible();
    },
  );

  it('stops looking for a linked pair once it has been found and decided', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const decided = new Set<string>();
    let laterPages = 0;
    server.use(
      http.get('*/v1/review', ({ request }) => {
        if (new URL(request.url).searchParams.get('min_score') === '0.95')
          return HttpResponse.json({ items: [], total: 0 });
        const later = new URL(request.url).searchParams.get('cursor') === 'page-2';
        if (later) laterPages += 1;
        const items = (later ? ITEMS.slice(2) : ITEMS.slice(0, 2)).filter(
          (i) => !decided.has(i.id),
        );
        return HttpResponse.json({
          items,
          total: ITEMS.length - decided.size,
          statusCounts: {},
          ...(later ? {} : { nextCursor: 'page-2' }),
        });
      }),
      http.post('*/v1/review/:id\\:decide', async ({ request }) => {
        if (((await request.clone().json()) as { dry_run?: boolean }).dry_run)
          return HttpResponse.json({});
        const id = new URL(request.url).pathname.split('/').pop()?.replace(':decide', '') ?? '';
        decided.add(id);
        return HttpResponse.json({
          reviewItemId: id,
          decision: 'not_same',
          status: 'rejected',
          alreadyDecided: false,
          auditIds: ['audit-1'],
          profilesRebuilt: 0,
        });
      }),
    );
    // The link is served once the pair is on screen. Deciding it takes it out
    // of the queue, and that is not the link going missing: it must not page
    // through the rest of the queue looking for it, nor say it was not found.
    const { user } = mountAt('/review?item=rev-2');
    await waitFor(() => expect(selected()).toHaveTextContent('Tomasz Wiśniewski ↔ tomwis'));
    await user.keyboard('n');
    await waitFor(() => expect(decided.has('rev-2')).toBe(true));
    await waitFor(() => expect(screen.queryByText('Tomasz Wiśniewski ↔ tomwis')).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(laterPages).toBe(0);
    expect(screen.queryByText(/The item you followed is not in this queue/)).toBeNull();
  });

  it('a keystroke inside a text field is typing, not a decision', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    await user.keyboard('r');
    const box = await screen.findByRole('textbox');
    await user.clear(box);
    await user.type(box, 'jjmmnn skip');
    expect(box).toHaveValue('jjmmnn skip');
    expect(decides()).toHaveLength(0);
  });
});

describe('deciding', () => {
  it('M sends one merge, with the reason, and moves on', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    await user.keyboard('m');

    await waitFor(() => expect(decides()).toHaveLength(1));
    const call = decides()[0];
    expect(call?.path).toContain('rev-1');
    expect(call?.body).toEqual({
      decision: 'merge',
      reason: 'Reviewed side by side in the queue.',
    });

    await waitFor(() => expect(screen.queryByText('Priya Raghunathan ↔ priyar')).toBeNull());
    await waitFor(() => expect(selected()).toHaveTextContent('Tomasz Wiśniewski ↔ tomwis'));
  });

  it('N and S send the decision they say they do', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    await user.keyboard('n');
    await waitFor(() => expect(decides()).toHaveLength(1));
    expect(bodyOf(decides()[0]).decision).toBe('not_same');

    await user.keyboard('s');
    await waitFor(() => expect(decides()).toHaveLength(2));
    expect(bodyOf(decides()[1]).decision).toBe('skip');
  });

  it('R changes the reason the next decision carries', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    await user.keyboard('r');
    const box = await screen.findByRole('textbox');
    await user.clear(box);
    await user.type(box, 'Confirmed with them in Slack.');
    await user.click(screen.getByRole('button', { name: 'Use this reason' }));

    await user.keyboard('m');
    await waitFor(() => expect(decides()).toHaveLength(1));
    expect(bodyOf(decides()[0]).reason).toBe('Confirmed with them in Slack.');
  });

  it('an R reason is shown until a decision uses it, then the next one is the default (F-members-22)', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    const bar = () => screen.getByTestId('pending-reason');
    expect(bar()).toHaveTextContent('the default');

    await user.keyboard('r');
    await user.type(
      await screen.findByRole('textbox', { name: 'Reason' }),
      'Met both at the meetup.',
    );
    await user.click(screen.getByRole('button', { name: 'Use this reason' }));
    expect(bar()).toHaveTextContent('Reason for the next decision: “Met both at the meetup.”');

    await user.keyboard('n');
    await waitFor(() => expect(decides()).toHaveLength(1));
    expect(bodyOf(decides()[0])).toMatchObject({
      decision: 'not_same',
      reason: 'Met both at the meetup.',
    });
    await waitFor(() => expect(bar()).toHaveTextContent('the default'));

    await user.keyboard('s');
    await waitFor(() => expect(decides()).toHaveLength(2));
    expect(bodyOf(decides()[1]).reason).toBe('Reviewed side by side in the queue.');
  });

  it('an R reason survives the screen being reloaded before the decision', async () => {
    const first = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await first.user.keyboard('r');
    await first.user.type(await screen.findByRole('textbox', { name: 'Reason' }), 'Same GitHub.');
    await first.user.click(screen.getByRole('button', { name: 'Use this reason' }));
    first.unmount();

    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    expect(screen.getByText('Reason for the next decision: “Same GitHub.”')).toBeVisible();
    await user.keyboard('m');
    await waitFor(() => expect(decides()).toHaveLength(1));
    expect(bodyOf(decides()[0]).reason).toBe('Same GitHub.');
  });

  it('keeps an unfinished reason private when another reviewer opens the same workspace', async () => {
    const first = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await first.user.keyboard('r');
    await first.user.type(await screen.findByRole('textbox', { name: 'Reason' }), 'Private draft');
    await first.user.click(screen.getByRole('button', { name: 'Use this reason' }));
    first.unmount();
    server.use(
      http.get('/auth/context', () =>
        HttpResponse.json({
          signedIn: true,
          methods: { magicLink: true, github: false, slack: false },
          user: { id: 'other-user', name: 'Other reviewer', email: 'other@example.test' },
          activeWorkspaceId: 'ws-1',
          workspaces: [{ id: 'ws-1', name: 'Workspace', slug: 'test', role: 'owner' }],
        }),
      ),
    );
    const second = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    expect(screen.queryByText(/Private draft/)).toBeNull();
    await second.user.keyboard('m');
    await waitFor(() => expect(decides()).toHaveLength(1));
    expect(bodyOf(decides()[0]).reason).toBe('Reviewed side by side in the queue.');
  });

  it('the toast after a merge offers a real undo, and taking it removes the link', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    await user.keyboard('m');
    const undo = await screen.findByRole('button', { name: 'Undo' });

    await user.click(undo);

    await waitFor(() => {
      const removals = recorded.filter((r) => r.method === 'DELETE');
      expect(removals).toHaveLength(1);
      expect(removals[0]?.path).toBe('/v1/links/link-new');
    });
    expect(await screen.findByText('Merge undone.')).toBeVisible();
  });

  it('moves to the next pair on the keypress, not to the top of the queue', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    let release: () => void = () => {};
    const sent: string[] = [];
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post('*/v1/review/:id\\:decide', async ({ request }) => {
        if (((await request.clone().json()) as { dry_run?: boolean }).dry_run)
          return HttpResponse.json({});
        const id = new URL(request.url).pathname.split('/').pop()?.replace(':decide', '') ?? '';
        sent.push(id);
        await held;
        return HttpResponse.json({
          reviewItemId: id,
          decision: 'not_same',
          status: 'rejected',
          alreadyDecided: false,
          auditIds: ['audit-1'],
          profilesRebuilt: 0,
        });
      }),
    );
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.keyboard('j');
    await waitFor(() => expect(selected()).toHaveTextContent('Tomasz Wiśniewski ↔ tomwis'));

    // The row leaves on keypress, so the next decision belongs to the pair
    // that slides into its place while the first request is in flight. Falling
    // back to the top would decide a pair the reviewer did not move to.
    await user.keyboard('n');
    await waitFor(() => expect(screen.queryByText('Tomasz Wiśniewski ↔ tomwis')).toBeNull());
    expect(selected()).toHaveTextContent('Mei Tanaka ↔ Mei Tanaka');
    await user.keyboard('n');
    release();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent).toEqual(['rev-2', 'rev-3']);
  });

  it('says the activity could not be read, not that neither account did anything', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('*/v1/activity/summary', () =>
        HttpResponse.json(
          { error: { code: 'DATABASE', message: 'database down' } },
          { status: 500 },
        ),
      ),
    );
    mountAt('/review');
    expect(await screen.findByText(/Could not read this pair’s activity/)).toBeVisible();
    expect(screen.queryByText(/Neither account has done anything/)).toBeNull();
  });

  // Per-call `mutate` callbacks fire for the latest call only, so each
  // decision needs its own refusal handling.
  it('says so when an earlier decision fails while a later one is in flight', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post('*/v1/review/:id\\:decide', async ({ request }) => {
        if (((await request.clone().json()) as { dry_run?: boolean }).dry_run)
          return HttpResponse.json({});
        const id = new URL(request.url).pathname.split('/').pop()?.replace(':decide', '') ?? '';
        if (id === 'rev-1') {
          await held;
          return HttpResponse.json(
            { error: { code: 'CONFLICT', message: 'somebody else decided this one' } },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          reviewItemId: id,
          decision: 'not_same',
          status: 'rejected',
          alreadyDecided: false,
          auditIds: ['audit-1'],
          profilesRebuilt: 0,
        });
      }),
    );
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.keyboard('n');
    await waitFor(() => expect(selected()).toHaveTextContent('Tomasz Wiśniewski ↔ tomwis'));
    await user.keyboard('n');
    release();
    expect(
      await screen.findByText('Somebody already said these are not the same person'),
    ).toBeVisible();
  });

  it('a failed decision puts the row back rather than swallowing it', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    server.use(
      http.post('*/v1/review/:id\\:decide', () =>
        HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'somebody else decided this one' } },
          { status: 409 },
        ),
      ),
    );

    await user.keyboard('m');

    expect(
      await screen.findByText('Somebody already said these are not the same person'),
    ).toBeVisible();
    expect(await screen.findByText('somebody else decided this one')).toBeVisible();
    await waitFor(() => expect(screen.getByText('Priya Raghunathan ↔ priyar')).toBeVisible());
  });
});

describe('the breakdown', () => {
  it('E opens the per-signal weights with the gate that held it', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    await user.keyboard('e');
    const dialog = await screen.findByRole('dialog', {
      name: 'How this score was calculated',
    });
    // Plain words first: the gate as a sentence, no code.
    expect(
      within(dialog).getByText(
        (_, el) =>
          el?.tagName === 'LI' &&
          el.textContent === 'Merging would give this person 7 linked accounts.',
      ),
    ).toBeVisible();
    expect(within(dialog).getByText(/^cluster_size:/)).not.toBeVisible();
    // The matcher's notation is one toggle away.
    await user.click(within(dialog).getByText('Technical details'));
    expect(within(dialog).getByText(/: \+2\.40$/)).toBeVisible();
    expect(
      within(dialog).getByText(/cluster_size: linking these would make a member of 7 identities/),
    ).toBeVisible();
  });

  it('? explains the keys', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.keyboard('?');
    expect(await screen.findByRole('dialog', { name: 'Keys' })).toBeVisible();
  });
});

describe('the high-confidence lane', () => {
  it('hides an empty lane and never offers a lower batch threshold', async () => {
    mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    expect(screen.queryByRole('button', { name: /Accept all|Merge selected/ })).toBeNull();
    expect(
      recorded.some((r) => r.path === '/v1/review' && r.search.get('min_score') === '0.95'),
    ).toBe(true);
  });
});

describe('the keyboard, when something else is in front of it', () => {
  it('does not decide a pair behind the ⌘K palette', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    await user.keyboard('{Meta>}k{/Meta}');
    const palette = await screen.findByRole('dialog', { name: 'Search members' });
    expect(palette).toBeVisible();

    // Focus is in the palette's field, so this is typing.
    await user.keyboard('mn');
    expect(decides()).toHaveLength(0);

    // And with focus off the field — clicked on the backdrop, tabbed away, or
    // simply never taken — the queue behind the modal is still not decidable.
    (document.activeElement as HTMLElement | null)?.blur();
    await user.keyboard('m');
    expect(decides()).toHaveLength(0);
  });

  it('does not decide a pair behind the breakdown', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.keyboard('e');
    await screen.findByRole('dialog', { name: 'How this score was calculated' });
    await user.keyboard('m');
    expect(decides()).toHaveLength(0);
  });
});

describe('when the undo itself fails', () => {
  it('says the merge still stands, rather than nothing at all', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    await user.keyboard('m');
    const undo = await screen.findByRole('button', { name: 'Undo' });

    server.use(
      http.delete('/v1/links/:id', () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL', message: 'the link store is unreachable' } },
          { status: 500 },
        ),
      ),
    );
    await user.click(undo);

    // The toast dismisses itself on the click, so without this the reviewer is
    // left believing they reversed a merge that is still there.
    expect(
      await screen.findByText('That undo did not go through — the merge still stands.'),
    ).toBeVisible();
    expect(await screen.findByText(/the link store is unreachable/)).toBeVisible();
    expect(screen.queryByText('Merge undone.')).toBeNull();
  });
});

describe('finding a pair in the queue', () => {
  it('narrows the rows, the keyboard and the count together', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    await user.click(screen.getByRole('button', { name: 'Find in the loaded pairs' }));
    const box = await screen.findByLabelText('Find in the loaded pairs');
    await user.type(box, 'tomwis');

    await waitFor(() => expect(screen.queryByText('Priya Raghunathan ↔ priyar')).toBeNull());
    expect(screen.getByText('Tomasz Wiśniewski ↔ tomwis')).toBeVisible();
    expect(screen.getByText('1 of the 3 loaded')).toBeVisible();

    // The detail pane follows the visible list, so M cannot land on a pair that
    // has been filtered off the screen.
    (document.activeElement as HTMLElement | null)?.blur();
    await user.keyboard('m');
    await waitFor(() => expect(decides()).toHaveLength(1));
    expect(decides()[0]?.path).toContain('rev-2');
  });

  it('is a find over what is loaded, and says so when it finds nothing', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.click(screen.getByRole('button', { name: 'Find in the loaded pairs' }));
    await user.type(await screen.findByLabelText('Find in the loaded pairs'), 'nobody');
    expect(await screen.findByText(/Nothing in the 3 pairs loaded so far matches/)).toBeVisible();
    // No request went out for it: there is no search parameter on /v1/review.
    expect(recorded.filter((r) => r.search.has('query'))).toHaveLength(0);
  });

  it('does not put a bulk merge behind a magnifying glass', async () => {
    mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    expect(screen.queryByRole('button', { name: 'Accept everything above a score' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Accept all ≥ 95%/ })).toBeNull();
  });
});

describe('the head of the detail pane', () => {
  it('shows the reason, without the words "Held for you because"', async () => {
    const { user } = mountAt('/review');
    await user.hover(await screen.findByRole('button', { name: 'How this score was calculated' }));
    // "Held for you because" repeats what every item means; the reason itself
    // is the useful information.
    expect(
      await screen.findByText('Merging would give this person 7 linked accounts.'),
    ).toBeVisible();
    expect(screen.queryByText(/Held for you because/)).toBeNull();
  });

  it('puts the buttons on the title row, so the reason has the pane to itself', async () => {
    mountAt('/review');
    const heading = await screen.findByRole('heading', { name: 'Are these the same person?' });
    const merge = screen.getByRole('button', { name: /Yes, merge/ });
    const titleRow = heading.parentElement;
    expect(titleRow).not.toBeNull();
    expect(titleRow?.contains(merge), 'the merge button shares a row with the title').toBe(true);
    // …and the chip and the reason are on a row of their own, below it.
    const chip = screen.getByText('87% likely');
    expect(titleRow?.contains(chip)).toBe(false);
  });

  it('says "Yes, merge", and M still does it', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    expect(screen.getByRole('button', { name: /Yes, merge/ })).toBeVisible();
    // A merge is a removable link; the copy must not claim permanence.
    expect(screen.queryByRole('button', { name: /Yes, same person/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: /Yes, merge/ }));
    await waitFor(() => expect(decides()).toHaveLength(1));
    expect(bodyOf(decides()[0]).decision).toBe('merge');
  });
});

describe('the verdict column', () => {
  it('is icons, with the word left to the accessibility tree', async () => {
    mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    // Name and Handle both agree on this pair.
    const verdicts = await screen.findAllByRole('img', { name: 'Match' });
    expect(verdicts.length).toBeGreaterThan(0);
    expect(verdicts[0]).toHaveAttribute('aria-label', 'Match');
    // Comparison glyphs have accessible labels without repeating each label
    // visibly beside its glyph.
    const table = verdicts[0]?.closest('[class*="rounded-panel"]');
    expect(table?.textContent).not.toContain('Match');
    expect(table?.textContent).not.toContain('Conflict');
    expect(table?.textContent).not.toContain('Similar');
  });
});

describe('the stored photo row', () => {
  const photoRow = () => screen.getByText('Photo').parentElement as HTMLElement;
  it('loads only same-origin thumbnails for the exact review accounts', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.click(await screen.findByText('Tomasz Wiśniewski ↔ tomwis'));
    const images = [...photoRow().querySelectorAll('img')];
    expect(images).toHaveLength(2);
    for (const image of images) {
      const url = new URL(image.src);
      expect(url.origin).toBe(location.origin);
      expect(url.pathname).toMatch(/^\/v1\/members\/.+\/avatar$/);
      expect(url.searchParams.get('identity')).toBeTruthy();
      expect(image).toHaveAttribute('loading', 'lazy');
    }
    if (!images[0]) throw new Error('missing image');
    fireEvent.error(images[0]);
    expect(photoRow().querySelectorAll('img')).toHaveLength(1);
  });
  it('uses initials when no stored photo is available', async () => {
    mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    expect(photoRow().querySelectorAll('img')).toHaveLength(0);
    expect(within(photoRow()).getAllByText('No photo')).toHaveLength(2);
  });
  it.each([
    'https://remote.example.com/photo.png',
    'http://169.254.169.254/latest/meta-data/',
    'javascript:alert(1)',
  ])('never renders a source URL: %s', async (avatarUrl) => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { ITEMS } = await import('./server.js');
    const item = structuredClone(ITEMS[1]) as { a: Record<string, unknown> };
    item.a.avatarUrl = avatarUrl;
    item.a.hasAvatar = false;
    server.use(
      http.get('/v1/review', () =>
        HttpResponse.json({ items: [item], total: 1, limit: 25, status: 'open' }),
      ),
    );
    mountAt('/review');
    await screen.findByText('Tomasz Wiśniewski ↔ tomwis');
    expect(photoRow().querySelectorAll('img')).toHaveLength(1);
    for (const image of document.querySelectorAll('img'))
      expect(new URL(image.src).origin).toBe(location.origin);
  });
});

describe('the detail pane’s own copy', () => {
  it('opens the breakdown from the score, and says nothing else about it', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    const score = screen.getByRole('button', { name: 'How this score was calculated' });
    expect(score).toHaveTextContent('87% likely');
    await user.click(score);
    expect(
      await screen.findByRole('dialog', { name: 'How this score was calculated' }),
    ).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByText(/See how this score was calculated/)).toBeNull();
    expect(screen.queryByText(/Merges can be undone at any time/)).toBeNull();
    expect(screen.getByTestId('page-summary')).toHaveTextContent('143 pairs waiting');
    expect(screen.getByTestId('page-summary').textContent).not.toContain('in bulk');
  });
});

describe('email addresses', () => {
  it('keeps the queue masked until addresses are requested', async () => {
    mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    // The page reads, not the bulk-accept count, which asks for `limit=1` and
    // wants nothing but a total.
    const reads = recorded.filter((r) => r.path === '/v1/review' && r.search.get('limit') === '25');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((r) => !r.search.has('unmask'))).toBe(true);
  });

  it('shows the whole address in the compare table on demand', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/members/:id', ({ params }) =>
        HttpResponse.json({
          identities: [],
          emails: [
            String(params.id).includes('slack')
              ? 'priya.raghunathan@lattice.com'
              : 'p.raghunathan@lattice.com',
          ],
        }),
      ),
    );
    const { user } = mountAt('/review');
    await screen.findAllByText('p***@lattice.com');
    await user.click(screen.getByRole('button', { name: 'Show addresses' }));
    // `priya.raghunathan@` and `p.raghunathan@` both mask to `p***@lattice.com`,
    // so comparing them requires unmasking.
    expect(await screen.findByText('priya.raghunathan@lattice.com')).toBeVisible();
    expect(await screen.findByText('p.raghunathan@lattice.com')).toBeVisible();
    expect(screen.queryByText(/p\*\*\*@lattice\.com/)).toBeNull();
  });

  it('the member page reveals addresses only on demand and can hide them again', async () => {
    const { user } = mountAt('/members/mem-1');
    expect(await screen.findByText('p***@lattice.com')).toBeVisible();
    expect(screen.queryByText('priya.raghunathan@lattice.com')).toBeNull();
    expect(
      recorded
        .filter((r) => r.path === '/v1/members/mem-1')
        .every((r) => !(r.search.get('fields') ?? '').split(',').includes('emails')),
    ).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Show addresses' }));
    expect(await screen.findByText('priya.raghunathan@lattice.com')).toBeVisible();
    const reads = recorded.filter((r) => r.path === '/v1/members/mem-1');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.at(-1)?.search.get('fields')?.split(',')).toContain('emails');
    await user.click(screen.getByRole('button', { name: 'Edit profile' }));
    await user.click(screen.getByRole('button', { name: 'Correct email' }));
    expect(screen.getByLabelText('New email')).toHaveValue('priya.raghunathan@lattice.com');
    await user.click(screen.getByRole('button', { name: 'Hide addresses' }));
    expect(screen.queryByLabelText('New email')).toBeNull();
    expect(screen.getByText('p***@lattice.com')).toBeVisible();
    expect(screen.queryByText('priya.raghunathan@lattice.com')).toBeNull();
  });

  /**
   * The bulk-accept count reads the queue for a `total` and nothing else, so it
   * has no business asking for anybody's address.
   */
  it('does not unmask the lane or queue counts', async () => {
    mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    const reads = recorded.filter((r) => r.path === '/v1/review');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((r) => !r.search.has('unmask'))).toBe(true);
  });
});

describe('the keyboard, before anything has been clicked', () => {
  it('decides the first pair on S alone, because the list has focus on load', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    // No click anywhere first: this is what a reviewer who opens the screen and
    // reaches for the keyboard actually does.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('queue-scroller')));
    await user.keyboard('s');
    await waitFor(() => expect(decides()).toHaveLength(1));
    expect(bodyOf(decides()[0]).decision).toBe('skip');
    expect(decides()[0]?.path).toContain('rev-1');
  });
});

describe('the activity strip', () => {
  it('gives every source row the same three columns, so the bars compare', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/activity/summary', ({ request }) => {
        const member = new URL(request.url).searchParams.get('member_id');
        const source = member === 'mem-slack:priya.r' ? 'discourse' : 'github';
        const total = source === 'discourse' ? 128 : 126;
        return HttpResponse.json({
          sources: [{ source, total, buckets: [...Array<number>(12).fill(0), total] }],
        });
      }),
    );
    mountAt('/review');

    const counts = [
      await screen.findByText('128 posts'),
      await screen.findByText('126 contributions'),
    ];
    // A fixed count column, not `w-max`: the class is the assertion, because
    // jsdom lays nothing out and cannot be asked for a width.
    for (const count of counts) expect(count.className).toContain('w-count');
    // …and the bar lanes are siblings of an identical fixed label and count, so
    // the only thing that can differ between two rows is the bars.
    const lanes = counts.map((c) => c.previousElementSibling);
    expect(lanes[0]?.className).toBe(lanes[1]?.className);
  });

  it('reads one member once when both sides already belong to it', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const merged = {
      ...ITEMS[0],
      status: 'accepted',
      b: { ...ITEMS[0]?.b, memberId: ITEMS[0]?.a.memberId },
    };
    server.use(
      http.get('/v1/review', () =>
        HttpResponse.json({ items: [merged], total: 1, statusCounts: {} }),
      ),
      http.get('/v1/activity/summary', () =>
        HttpResponse.json({
          sources: [{ source: 'discourse', total: 5, buckets: [...Array<number>(12).fill(0), 5] }],
        }),
      ),
    );
    mountAt('/review?status=accepted');
    expect(await screen.findByText('5 posts')).toBeVisible();
    expect(screen.queryByText('10 posts')).toBeNull();
  });
});

/*
 * A typed score floor such as `?min=0.5` must be visible and removable even
 * when the menu has no matching preset.
 */
it('names a floor the menu does not list, and can take it off', async () => {
  const { user } = mountAt('/review?min=0.5');
  const floor = await screen.findByLabelText('Score floor');
  expect((floor as HTMLSelectElement).value).toBe('0.5');
  await user.selectOptions(floor, 'Most likely first');
  await waitFor(() =>
    expect(
      recorded.some(
        (r) =>
          r.path === '/v1/review' &&
          r.search.get('status') === 'open' &&
          !r.search.has('min_score'),
      ),
    ).toBe(true),
  );
});

it('names the status it is showing, including the merged items, and can go back to open', async () => {
  const { user } = mountAt('/review?status=linked');
  const which = await screen.findByLabelText('Which items');
  expect((which as HTMLSelectElement).value).toBe('linked');
  await user.selectOptions(which, 'open');
  await waitFor(() =>
    expect(recorded.some((r) => r.path === '/v1/review' && r.search.get('status') === 'open')).toBe(
      true,
    ),
  );
});
