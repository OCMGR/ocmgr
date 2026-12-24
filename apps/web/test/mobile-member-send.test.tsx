/**
 * The member page's "Send to…" (a Slack card or a Claude routine) sits in the
 * desktop header, which phones replace with the `⋯` menu. The phone must
 * still reach it, as the organization page's phone buttons already do.
 */
import { act, screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

beforeEach(() => {
  reset();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)',
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => vi.unstubAllGlobals());

it('offers Send to… on a phone, from the member actions menu', async () => {
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Member actions' }));
  const menu = await screen.findByRole('menu');
  await user.click(within(menu).getByRole('menuitemradio', { name: 'Send to…' }));
  expect(await screen.findByRole('dialog', { name: /^Send / })).toBeInTheDocument();
});

it('restores keyboard focus and clears the send draft on close and member navigation', async () => {
  const { user, router } = mountAt('/members/mem-1');
  const trigger = await screen.findByRole('button', { name: 'Member actions' });
  trigger.focus();
  await user.keyboard('{Enter}');
  await user.tab(); // Add tag
  await user.tab(); // Send to…
  expect(screen.getByRole('menuitemradio', { name: 'Send to…' })).toHaveFocus();
  await user.keyboard('{Enter}');
  const dialog = await screen.findByRole('dialog', { name: /^Send / });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(dialog).toHaveFocus();
  await user.type(within(dialog).getByRole('textbox'), 'Old member note');
  await user.keyboard('{Escape}');
  expect(trigger).toHaveFocus();
  await user.click(trigger);
  await user.click(screen.getByRole('menuitemradio', { name: 'Send to…' }));
  const note = screen.getByRole('textbox', { name: 'A line of your own (optional)' });
  expect(note).toHaveValue('');
  await user.type(note, 'Do not carry this forward');
  await act(() => router.navigate({ to: '/members/$id', params: { id: 'mem-2' } }));
  expect(screen.queryByRole('dialog', { name: /^Send / })).toBeNull();
  await user.click(await screen.findByRole('button', { name: 'Member actions' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Send to…' }));
  expect(screen.getByRole('textbox', { name: 'A line of your own (optional)' })).toHaveValue('');
});

it('uses selectable colleagues and preserves a refused card send without reporting success', async () => {
  const bodies: unknown[] = [];
  server.use(
    http.get('/v1/connections/:id/discover', () =>
      HttpResponse.json({
        targets: [
          { id: 'U_TEAM', name: 'Teammate', kind: 'user', selectable: true },
          { id: 'U_OTHER', name: 'Community member', kind: 'user', selectable: false },
        ],
      }),
    ),
    http.post('/v1/members/:id/send-card', async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json(
        { error: { code: 'FORBIDDEN', message: 'This destination is no longer on your team.' } },
        { status: 403 },
      );
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Member actions' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Send to…' }));
  const dialog = screen.getByRole('dialog', { name: /^Send / });
  await user.click(within(dialog).getByRole('button', { name: 'To a colleague' }));
  const picker = within(dialog).getByRole('combobox', { name: 'Person' });
  await within(picker).findByRole('option', { name: 'Teammate' });
  expect(within(picker).queryByRole('option', { name: 'Community member' })).toBeNull();
  await user.selectOptions(picker, 'U_TEAM');
  await user.click(within(dialog).getByRole('button', { name: 'Send the card' }));
  expect(
    await within(dialog).findByText('This destination is no longer on your team.'),
  ).toBeVisible();
  expect(bodies).toEqual([{ connection_id: 'c1', user_id: 'U_TEAM' }]);
  expect(screen.queryByText(/card is in Slack/)).toBeNull();
});
