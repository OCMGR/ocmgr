import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { reset, SEGMENTS, server } from './server.js';

beforeEach(() => {
  reset();
  localStorage.clear();
});

describe('PR 143 review regressions', () => {
  it.each(['members', 'filter'])('explains manual membership on the %s tab', async (tab) => {
    server.use(
      http.get('/v1/segments/seg-1', () =>
        HttpResponse.json({ ...SEGMENTS[0], memberCount: 13, explicitCount: 3, filterCount: 10 }),
      ),
      http.post('/v1/segments/preview', () => HttpResponse.json({ count: 10, sample: [] })),
    );
    const { user } = mountAt(`/segments?open=seg-1&tab=${tab}`);
    const manual = await screen.findByText('3 added by hand');
    await user.hover(manual);
    const help = await screen.findByRole('dialog', { name: '3 added by hand' });
    expect(help).toHaveTextContent(
      'Saved size includes manual members; the live preview counts only filter matches.',
    );
    expect(within(help).getByRole('link', { name: /Learn more/ })).toHaveAttribute(
      'href',
      'https://ocmgr.com/docs/segments#add-and-remove-people-by-hand',
    );
    if (tab === 'filter') {
      await waitFor(() => expect(screen.getByTestId('preview-count')).toHaveTextContent('10'));
      await user.unhover(manual);
      const saved = screen.getByText(/^Saved:/);
      await user.hover(saved);
      const savedHelp = await screen.findByRole('dialog', { name: /^Saved:/ });
      expect(savedHelp).toHaveTextContent('manual members');
      expect(savedHelp).not.toHaveTextContent('meet when');
      expect(saved).toHaveTextContent('13');
    } else {
      expect(screen.getByTestId('segment-member-count')).toHaveTextContent('13 people');
    }
  });

  it('shows Movement help on the link, with one tab stop and normal Enter navigation', async () => {
    const { user, router } = mountAt('/segments?open=seg-1');
    const movement = await screen.findByRole('link', { name: /^Movement / });
    expect(movement.querySelector('[tabindex], a, button')).toBeNull();
    const matches = movement.matches.bind(movement);
    vi.spyOn(movement, 'matches').mockImplementation(
      (selector) => selector === ':focus-visible' || matches(selector),
    );
    act(() => movement.focus());
    expect(await screen.findByRole('dialog', { name: /^Movement / })).toHaveTextContent(
      'Who entered or left',
    );
    await user.keyboard('{Escape}{Tab}');
    expect(
      within(movement.closest('nav') as HTMLElement).getByRole('link', { name: 'Activity' }),
    ).toHaveFocus();
    await user.tab({ shift: true });
    expect(movement).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(router.state.location.search.tab).toBe('history'));
  });

  it('uses recorded causes for legacy departures and never invents an arrival', async () => {
    const cases = [
      {
        name: 'Manual unknown',
        kind: 'explicit',
        direction: 'left',
        reason: null,
        expected: 'Reason not recorded',
      },
      {
        name: 'Filter unknown',
        kind: 'filter',
        direction: 'left',
        reason: { by: 'legacy-hook' },
        expected: 'Reason not recorded',
      },
      {
        name: 'Refreshed away',
        kind: 'filter',
        direction: 'left',
        reason: { by: 'segment.refresh.requested' },
        expected: 'no longer matches the filter',
      },
      {
        name: 'Restored tag',
        kind: 'filter',
        direction: 'left',
        reason: { by: 'segment.recovered' },
        expected: 'filter works again, no longer matches',
      },
      {
        name: 'Manual removal',
        kind: 'explicit',
        direction: 'left',
        reason: { by: 'removed' },
        expected: 'removed by hand',
      },
      {
        name: 'Filter removal',
        kind: 'filter',
        direction: 'left',
        reason: { by: 'segment.removed' },
        expected: 'removed by hand',
      },
      {
        name: 'Promotion',
        kind: 'filter',
        direction: 'left',
        reason: { by: 'promoted-to-explicit' },
        expected: 'kept by hand',
      },
      {
        name: 'Edited filter',
        kind: 'filter',
        direction: 'left',
        reason: { by: 'segment.updated' },
        expected: 'filter changed',
      },
      {
        name: 'Merged',
        kind: 'explicit',
        direction: 'left',
        reason: { by: 'merged' },
        expected: 'linked accounts',
      },
      {
        name: 'Explicit arrival',
        kind: 'explicit',
        direction: 'entered',
        expected: 'added by hand',
      },
      {
        name: 'Filter arrival',
        kind: 'filter',
        direction: 'entered',
        expected: 'matched the filter',
      },
      {
        name: 'Recorded change',
        kind: 'filter',
        direction: 'left',
        change: { summary: 'no activity in 30 days', cause: 'time' },
        expected: 'no activity in 30 days',
      },
    ];
    server.use(
      http.get('/v1/segments/seg-1/history', () =>
        HttpResponse.json({
          transitions: cases.map(({ expected: _, ...row }, i) => ({
            ...row,
            memberId: `mem-${i}`,
            at: '2026-10-19T09:12:00Z',
          })),
          totals: { entered: 2, left: 8 },
        }),
      ),
    );
    mountAt('/segments?open=seg-1&tab=history');
    for (const { name, expected } of cases) {
      const person = await screen.findByRole('link', { name });
      expect(within(person.closest('tr') as HTMLElement).getByText(expected)).toBeVisible();
    }
    expect(screen.queryByText('sweep')).toBeNull();
    expect(screen.queryByText('promoted-to-explicit')).toBeNull();
  });

  it('keeps nested Match none depth explanations in a linked tooltip', async () => {
    server.use(
      http.get('/v1/segments/seg-1', () =>
        HttpResponse.json({
          ...SEGMENTS[0],
          definition: {
            filter: {
              all: [
                { not: { any: [{ field: 'contact.company', op: 'contains', value: 'Acme' }] } },
              ],
            },
          },
        }),
      ),
    );
    const { user } = mountAt('/segments?open=seg-1&tab=filter');
    const level = await screen.findByText('level 2 of 4');
    expect(screen.queryByText(/none uses two levels/i)).toBeNull();
    await user.hover(level);
    const help = await screen.findByRole('dialog', { name: 'level 2 of 4' });
    expect(help).toHaveTextContent('Match none uses two levels');
    expect(within(help).getByRole('link', { name: /Learn more/ })).toHaveAttribute(
      'href',
      'https://ocmgr.com/docs/segments/filters#limits',
    );
  });
});
