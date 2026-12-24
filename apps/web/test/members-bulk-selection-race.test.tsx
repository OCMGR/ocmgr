import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { MEMBER, reset, server } from './server.js';

beforeEach(() => {
  reset();
  localStorage.clear();
});

it.each(['tag reselect', 'tag filter return', 'cards filter return'] as const)(
  'preserves the newer Members selection after delayed %s completion',
  async (mode) => {
    let release = () => {};
    let started = false;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cardIds: string[] = [];
    let taggedIds: unknown;
    server.use(
      http.get('/v1/members', () =>
        HttpResponse.json({
          members: [1, 2].map((n) => ({ ...MEMBER, memberId: `mem-${n}`, name: `Person ${n}` })),
          total: 2,
          limit: 25,
          sort: 'most_active',
        }),
      ),
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            { id: 'slack-api', kind: 'slack', connector: 'slack', name: 'Slack', status: 'ready' },
          ],
        }),
      ),
      http.post('/v1/tags/champion/members', async ({ request }) => {
        taggedIds = await request.json();
        started = true;
        await pending;
        return HttpResponse.json({ changed: 2, unchanged: 0 });
      }),
      http.post('/v1/members/:id/send-card', async ({ params }) => {
        cardIds.push(String(params.id));
        started = true;
        await pending;
        return HttpResponse.json({
          memberId: params.id,
          channelId: 'D123',
          sent: params.id === 'mem-1',
          ...(params.id === 'mem-2' ? { reason: 'One card per person per minute' } : {}),
        });
      }),
    );
    const { user, router } = mountAt('/members');
    const checkbox = (n: number) => screen.getByRole('checkbox', { name: `Select Person ${n}` });
    await screen.findByText('Person 1');
    await user.click(screen.getByRole('checkbox', { name: 'Select everyone on this page' }));
    const bar = screen.getByRole('toolbar', { name: 'Bulk actions' });
    try {
      if (mode.startsWith('tag')) {
        await user.click(within(bar).getByRole('button', { name: 'Tag' }));
        await user.click(screen.getByRole('menuitemradio', { name: 'champion' }));
      } else {
        expect(bar.closest('.mobile-bottom-bar')).toBeNull();
        await user.click(within(bar).getByRole('button', { name: 'Notify me' }));
        await user.click(screen.getByRole('button', { name: 'Send cards' }));
      }
      await waitFor(() => expect(started).toBe(true));
      if (mode === 'tag reselect') {
        await user.click(checkbox(1));
        await user.click(checkbox(1));
      } else {
        // Route navigation remains possible while the card confirmation is busy.
        // Returning to the same filter must not revive its earlier action snapshot.
        await act(async () => router.navigate({ to: '/members', search: { source: 'github' } }));
        await waitFor(() => expect(checkbox(1)).not.toBeChecked());
        await act(async () => router.navigate({ to: '/members', search: {} }));
        await user.click(screen.getByRole('checkbox', { name: 'Select everyone on this page' }));
      }
      expect(checkbox(1)).toBeChecked();
      expect(checkbox(2)).toBeChecked();
      await act(async () => release());
      if (mode.startsWith('tag')) {
        await screen.findByText('Tagged 2 people champion');
        expect(taggedIds).toEqual({ member_ids: ['mem-1', 'mem-2'] });
      } else {
        await screen.findByText('Sent 1 of 2 — 1 skipped: One card per person per minute');
        expect(cardIds).toEqual(['mem-1', 'mem-2']);
      }
      expect(checkbox(1)).toBeChecked();
      expect(checkbox(2)).toBeChecked();
      expect(screen.getByTestId('selection-count')).toHaveTextContent('2 selected');
    } finally {
      await act(async () => release());
    }
  },
);
