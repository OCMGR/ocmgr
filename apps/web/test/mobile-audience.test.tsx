import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { bodyOf, ORGANISATIONS, recorded, reset, SEGMENTS, server, setAuth } from './server.js';

const company = {
  ...ORGANISATIONS[0],
  activeMembers90d: 11,
  activeMembersPrev90d: 6,
  activeTrend12w: [1, 2, 3],
  teamExcluded: 0,
  aliases: [],
  people: [],
};
beforeEach(() => {
  reset();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)',
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  server.use(
    http.get('/v1/organisations', () =>
      HttpResponse.json({ organisations: [company], total: 1, warmingCount: 1 }),
    ),
    http.get('/v1/organisations/:id', () => HttpResponse.json(company)),
  );
});
afterEach(() => vi.unstubAllGlobals());

it('shows organization metadata and real change, and changes the sort through a chip', async () => {
  const { user, router } = mountAt('/organisations');
  expect(await screen.findByText('14 members · 5 new in 12 weeks · Customer')).toBeVisible();
  expect(screen.getByText('▲ 5')).toBeVisible();
  await user.click(
    within(screen.getByRole('group', { name: 'Organization views' })).getByRole('button', {
      name: 'Most members',
    }),
  );
  await waitFor(() => expect(router.state.location.search.sort).toBe('members'));
  await user.type(screen.getByRole('searchbox', { name: 'Search organizations' }), 'Lattice');
  await waitFor(() => expect(router.state.location.search.q).toBe('Lattice'));
});

it('opens the existing alias and exclude flows from the accessible organization menu', async () => {
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('button', { name: 'Actions for Lattice' }));
  await user.click(screen.getByRole('menuitem', { name: 'Alias' }));
  expect(await screen.findByRole('dialog', { name: 'Alias to Lattice' })).toBeVisible();
  await user.keyboard('{Escape}');
  await user.click(screen.getByRole('button', { name: 'Organization actions' }));
  await user.click(screen.getByRole('menuitem', { name: 'Not an organization…' }));
  expect(await screen.findByRole('dialog', { name: 'Not an organization?' })).toHaveTextContent(
    '14 people keep their profiles',
  );
  expect(
    recorded.filter((r) => r.method === 'POST' && /aliases|exclude/.test(r.path)),
  ).toHaveLength(0);
});

it('reveals row actions with a horizontal pointer drag without navigating, and cancels a vertical drag', async () => {
  // jsdom does not supply PointerEvent's coordinates.
  vi.stubGlobal('PointerEvent', MouseEvent);
  const { router } = mountAt('/organisations');
  const menu = await screen.findByRole('button', { name: 'Actions for Lattice' });
  const row = menu.closest('td') as HTMLElement;
  const surface = row.querySelector('[style]') as HTMLElement;
  fireEvent.pointerDown(surface, { clientX: 250, clientY: 20, button: 0 });
  fireEvent.pointerMove(surface, { clientX: 245, clientY: 80 });
  fireEvent.pointerUp(surface);
  expect(surface.style.getPropertyValue('--swipe-offset')).toBe('0px');
  fireEvent.pointerDown(surface, { clientX: 250, clientY: 20, button: 0 });
  fireEvent.pointerMove(surface, { clientX: 70, clientY: 22 });
  fireEvent.pointerUp(surface);
  expect(surface.style.getPropertyValue('--swipe-offset')).toBe('-164px');
  fireEvent.click(within(row).getByRole('link', { name: /Lattice/ }));
  expect(router.state.location.pathname).toBe('/organisations');
  // A cancelled swipe emits no trailing click. The next tap on a menu
  // button must still open it.
  fireEvent.pointerDown(surface, { clientX: 180, clientY: 20, button: 0 });
  fireEvent.pointerMove(surface, { clientX: 120, clientY: 21 });
  fireEvent.pointerCancel(surface);
  fireEvent.pointerDown(menu, { button: 0 });
  fireEvent.click(menu);
  expect(await screen.findByRole('menuitem', { name: 'Alias' })).toBeVisible();
  expect(surface.style.getPropertyValue('--swipe-offset')).toBe('0px');
});

it('does not offer organization cleanup to viewers', async () => {
  setAuth({ role: 'viewer' });
  mountAt('/organisations');
  await screen.findByText('14 members · 5 new in 12 weeks · Customer');
  expect(screen.queryByRole('button', { name: 'Actions for Lattice' })).toBeNull();
});

it('groups moved segments and keeps the existing detail and usage links', async () => {
  mountAt('/segments');
  expect(await screen.findByText('Moved this week · 2')).toBeVisible();
  expect(screen.getByText('No change · 1')).toBeVisible();
  expect(
    within(screen.getByRole('table')).getByRole('link', { name: 'Champions' }),
  ).toHaveAttribute('href', '/segments?open=seg-1');
});

it('phrases a fresh segment count without a second time suffix', async () => {
  server.use(
    http.get('/v1/segments/seg-1', () =>
      HttpResponse.json({ ...SEGMENTS[0], evaluatedAt: new Date().toISOString() }),
    ),
  );
  mountAt('/segments?open=seg-1');
  expect(await screen.findByText(/counted just now$/)).toBeVisible();
});

it('shows the segment movement preview and keeps the use flow reachable in the hero', async () => {
  const { user } = mountAt('/segments?open=seg-1');
  expect(await screen.findByRole('heading', { name: /This week/ })).toBeVisible();
  const movement = screen.getByRole('table', { name: 'Segment movement' });
  expect(await within(movement).findByRole('link', { name: 'Priya Raghunathan' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Use this segment' }));
  expect(await screen.findByRole('menuitem', { name: 'Notify me' })).toBeInTheDocument();
});

it('edits a sentence card and saves through the replacing phone action bar', async () => {
  const { user, router } = mountAt('/segments?open=seg-1&tab=filter');
  const edit = await screen.findByRole('button', { name: 'Edit condition: Last seen' });
  expect(edit).toHaveTextContent('30 days');
  expect(screen.queryByRole('navigation', { name: 'Phone navigation' })).toBeNull();
  await user.click(edit);
  const days = screen.getByRole('spinbutton', { name: 'Value for Last seen' });
  fireEvent.change(days, { target: { value: '45' } });
  await user.click(screen.getByRole('button', { name: 'Done' }));
  expect(screen.getByRole('button', { name: 'Edit condition: Last seen' })).toHaveTextContent(
    '45 dayswas 30',
  );
  await user.click(screen.getByRole('button', { name: 'Save rules' }));
  await waitFor(() => expect(router.state.location.search.tab).toBe('members'));
  const save = recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/segments/seg-1');
  expect(bodyOf(save)).toMatchObject({
    definition: {
      filter: {
        all: [
          { field: 'contact.company', op: 'contains', value: 'Acme' },
          { field: 'contact.last_seen', op: 'within_last', value: { days: 45 } },
        ],
      },
    },
  });
  expect(await screen.findByRole('navigation', { name: 'Phone navigation' })).toBeVisible();
});

it('shows the segment conflict beside the disabled Save rules button', async () => {
  const { user, queryClient } = mountAt('/segments?open=seg-1&tab=filter');
  await user.click(await screen.findByText('Name and description'));
  await user.type(await screen.findByRole('textbox', { name: 'Name' }), ' edited');
  queryClient.setQueryData(['segment', 'seg-1'], { ...SEGMENTS[0], name: 'Changed elsewhere' });
  const reset = await screen.findByRole('button', { name: 'Reset conflicting edits' });
  const save = screen.getByRole('button', { name: 'Save rules' });
  expect(save).toBeDisabled();
  expect(save.parentElement).toContainElement(reset);
  await user.click(reset);
  expect(save).toBeEnabled();
});

it('opens the discard confirmation on rules Cancel and keeps unsaved changes', async () => {
  const { user } = mountAt('/segments?open=seg-1&tab=filter');
  await user.click(await screen.findByText('Name and description'));
  const name = await screen.findByRole('textbox', { name: 'Name' });
  await user.type(name, ' edited');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  const dialog = await screen.findByRole('dialog', { name: 'Discard changes?' });
  await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
  expect(name).toHaveValue(`${SEGMENTS[0]?.name} edited`);
});

it('opens a folded name on its error and keeps it open while the person corrects it', async () => {
  server.use(
    http.patch('/v1/segments/:id', () =>
      HttpResponse.json(
        { error: { code: 'CONFLICT', message: 'A segment called “Speakers” already exists.' } },
        { status: 409 },
      ),
    ),
  );
  const { user } = mountAt('/segments?open=seg-1&tab=filter');
  const fold = await screen.findByText('Name and description');
  const section = fold.closest('details');
  await user.click(fold);
  const name = await screen.findByRole('textbox', { name: 'Name' });
  await user.type(name, ' edited');
  await user.click(fold);
  expect(section).not.toHaveAttribute('open');
  await user.click(screen.getByRole('button', { name: 'Save rules' }));
  expect(await screen.findByText(/already exists/)).toBeVisible();
  expect(section).toHaveAttribute('open');
  await user.type(name, '!');
  expect(screen.queryByText(/already exists/)).toBeNull();
  expect(section).toHaveAttribute('open');
});

it('opens the name again when a new segment is refused over it', async () => {
  const { user } = mountAt('/segments?open=new');
  const fold = await screen.findByText('Name and description');
  const section = fold.closest('details');
  expect(section).toHaveAttribute('open');
  await user.type(await screen.findByRole('textbox', { name: 'Name' }), String(SEGMENTS[0]?.name));
  await user.click(fold);
  expect(section).not.toHaveAttribute('open');
  await user.click(screen.getByRole('button', { name: 'Create segment' }));
  expect(await screen.findByText(/already exists/)).toBeVisible();
  expect(section).toHaveAttribute('open');
});

it('switches tag counts by kind, and the row menu opens the existing editor', async () => {
  const { user } = mountAt('/tags');
  await user.click(await screen.findByRole('button', { name: 'Companies 2' }));
  expect(screen.getByRole('link', { name: '12 organizations tagged champion' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Actions for tag champion' }));
  await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
  expect(await screen.findByRole('textbox', { name: 'Tag name' })).toHaveValue('champion');
});

it('keeps the empty Activity kind on Tags', async () => {
  const { user } = mountAt('/tags');
  await screen.findByText('champion');
  await user.click(screen.getByRole('button', { name: 'Activity 0' }));
  expect(screen.getByText('No tags of this kind yet.')).toBeVisible();
  expect(screen.queryByTestId('tags-empty')).toBeNull();
});
