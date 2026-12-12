import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

beforeEach(() => {
  reset();
  localStorage.clear();
});

describe.each(['filter', 'reselect', 'unchanged'] as const)('%s selection', (selectionChange) => {
  it.each(['tag', 'status', 'clear snooze'] as const)(
    'preserves a new segment selection when an earlier %s action completes',
    async (action) => {
      let release = () => {};
      let started = false;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.post(
          action === 'tag' ? '/v1/tags/:id/members' : '/v1/segments/seg-1/members/mem-1/status',
          async () => {
            started = true;
            await pending;
            return HttpResponse.json({ changed: 1, unchanged: 0 });
          },
        ),
      );
      const { user } = mountAt('/segments?open=seg-1');
      const checkbox = () => screen.getByRole('checkbox', { name: 'Select Priya Raghunathan' });
      await screen.findByRole('checkbox', { name: 'Select Priya Raghunathan' });
      try {
        await user.click(checkbox());
        if (action === 'tag') {
          await user.click(
            within(screen.getByRole('region', { name: 'Bulk actions' })).getByRole('button', {
              name: 'Tag',
            }),
          );
          await user.type(screen.getByRole('textbox', { name: 'New tag' }), 'reviewed{Enter}');
        } else if (action === 'status') {
          await user.click(screen.getByRole('button', { name: 'Set status' }));
          await user.click(screen.getByRole('menuitemradio', { name: 'Blocked' }));
        } else {
          await user.click(screen.getByRole('button', { name: 'Clear snooze' }));
        }
        await waitFor(() => expect(started).toBe(true));
        if (selectionChange !== 'unchanged') {
          if (selectionChange === 'filter')
            await user.click(screen.getByRole('button', { name: 'Include snoozed' }));
          else await user.click(checkbox());
          await waitFor(() => expect(checkbox()).not.toBeChecked());
          await user.click(checkbox());
        }
        expect(checkbox()).toBeChecked();
        await act(async () => release());
        if (action === 'tag') await screen.findByText('Tagged 1 of 1 “reviewed”.');
        else if (action === 'status') await screen.findByText('Marked 1 “Blocked”.');
        else
          await waitFor(() => {
            const button = screen.queryByRole('button', { name: 'Clear snooze' });
            if (button !== null) expect(button).toBeEnabled();
          });
        if (selectionChange === 'unchanged') expect(checkbox()).not.toBeChecked();
        else expect(checkbox()).toBeChecked();
      } finally {
        await act(async () => release());
      }
    },
  );
});
