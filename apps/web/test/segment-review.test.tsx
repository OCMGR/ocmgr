import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { bodyOf, recorded, reset, SEGMENTS, server, setAuth, WORKSPACES } from './server.js';

beforeEach(() => {
  reset();
  localStorage.clear();
});

const saves = () => recorded.filter((r) => r.path === '/v1/segments/seg-1' && r.method === 'PATCH');

describe('PR 99 segment review regressions', () => {
  it('disables the existing editor until its initial read succeeds', async () => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('/v1/segments/seg-1', async () => {
        await pending;
        return HttpResponse.json(SEGMENTS[0]);
      }),
    );
    mountAt('/segments?open=seg-1&tab=filter');
    try {
      expect(await screen.findByRole('status', { name: 'Loading editor' })).toBeVisible();
      expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      expect(saves()).toHaveLength(0);
    } finally {
      await act(async () => release());
    }
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Champions'),
    );
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeEnabled();
  });

  it('shows a failed read, retries, and preserves the loaded definition and statuses on save', async () => {
    server.use(
      http.get('/v1/segments/seg-1', () =>
        HttpResponse.json(
          { error: { code: 'DATABASE', message: 'Segment read failed' } },
          { status: 503 },
        ),
      ),
    );
    const { user } = mountAt('/segments?open=seg-1&tab=filter');
    expect(await screen.findByText("Couldn't load this segment.")).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.queryByText('No filter: only people added by hand.')).toBeNull();
    server.use(http.get('/v1/segments/seg-1', () => HttpResponse.json(SEGMENTS[0])));
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    const name = await screen.findByRole('textbox', { name: 'Name' });
    await waitFor(() => expect(name).toHaveValue('Champions'));
    await user.clear(name);
    await user.type(name, 'Renamed champions');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(bodyOf(saves()[0])).toMatchObject({
      name: 'Renamed champions',
      definition: SEGMENTS[0]?.definition,
      statuses: SEGMENTS[0]?.statuses,
    });
  });

  it('labels snoozing as inclusive and keeps status, search, table and export in agreement', async () => {
    const { user } = mountAt('/segments?open=seg-1');
    const toggle = await screen.findByRole('button', { name: 'Include snoozed' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('button', { name: /^Snoozed/ })).toBeNull();
    await user.click(await screen.findByRole('button', { name: /^Contacted/ }));
    await user.type(screen.getByRole('searchbox', { name: 'Search in this segment' }), 'priya');
    await user.click(screen.getByRole('button', { name: 'Use this segment' }));
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: 'Export' }).getAttribute('href')).toContain(
        'query=priya',
      ),
    );
    await user.keyboard('{Escape}');
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'Use this segment' }));
    const exportQuery = new URL(
      screen.getByRole('menuitem', { name: 'Export' }).getAttribute('href') ?? '',
      'http://ocmgr.test',
    ).searchParams;
    expect(exportQuery.get('show_snoozed')).toBe('true');
    expect(exportQuery.get('segment_status')).toBe('contacted');
    expect(exportQuery.get('query')).toBe('priya');
    await waitFor(() =>
      expect(
        recorded.some(
          (r) =>
            r.path === '/v1/members' &&
            r.search.has('include') &&
            ['segment', 'segment_status', 'query', 'show_snoozed', 'team'].every(
              (key) => r.search.get(key) === exportQuery.get(key),
            ),
        ),
      ).toBe(true),
    );
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Remove filter: Include snoozed' }));
    await user.click(screen.getByRole('button', { name: 'Use this segment' }));
    expect(screen.getByRole('menuitem', { name: 'Export' }).getAttribute('href')).not.toContain(
      'show_snoozed=true',
    );
  });

  it('honours saved columns and persists picker changes with Status always visible', async () => {
    localStorage.setItem(
      'ocmgr.columns.segment-members.["user-1","ws-1"]',
      JSON.stringify(['organisation', 'activity']),
    );
    const { user, unmount } = mountAt('/segments?open=seg-1');
    await screen.findByRole('button', { name: /^Status for / });
    for (const name of ['Accounts', 'Tags', 'Segments', 'Status', 'Last seen']) {
      expect(screen.getByRole('columnheader', { name })).toBeVisible();
    }
    expect(screen.queryByRole('columnheader', { name: 'Organization' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Activity · 12 weeks' })).toBeNull();
    await waitFor(() =>
      expect(
        recorded.some(
          (r) =>
            r.path === '/v1/members' &&
            ['accounts', 'tags', 'segments', 'status'].every((value) =>
              r.search.get('include')?.split(',').includes(value),
            ),
        ),
      ).toBe(true),
    );
    await user.click(screen.getByRole('button', { name: 'Columns' }));
    const menu = screen.getByRole('menu');
    expect(within(menu).queryByRole('menuitemradio', { name: 'Status' })).toBeNull();
    await user.click(within(menu).getByRole('menuitemradio', { name: 'Tags' }));
    await user.click(within(menu).getByRole('menuitemradio', { name: 'Activity · 12 weeks' }));
    expect(screen.queryByRole('columnheader', { name: 'Tags' })).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'Activity · 12 weeks' })).toBeVisible();
    expect(screen.getByRole('columnheader', { name: 'Status' })).toBeVisible();
    unmount();
    mountAt('/segments?open=seg-1');
    await screen.findByRole('button', { name: /^Status for / });
    expect(screen.queryByRole('columnheader', { name: 'Tags' })).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'Activity · 12 weeks' })).toBeVisible();
  });

  it('ignores columns from another workspace, another person and the old shared key', async () => {
    const key = 'ocmgr.columns.segment-members';
    localStorage.setItem(key, '["activity"]');
    localStorage.setItem(`${key}.["user-1","ws-1"]`, '["lastSeen"]');
    localStorage.setItem(`${key}.["user-2","ws-2"]`, '["organisation"]');
    setAuth({ activeWorkspaceId: 'ws-2', workspaces: WORKSPACES });
    mountAt('/segments?open=seg-1');
    await screen.findByRole('button', { name: /^Status for / });
    for (const name of ['Activity · 12 weeks', 'Last seen', 'Organization']) {
      expect(screen.getByRole('columnheader', { name })).toBeVisible();
    }
    expect(localStorage.getItem(`${key}.["user-1","ws-2"]`)).toBe('["accounts","tags","segments"]');
    expect(localStorage.getItem(`${key}.["user-1","ws-1"]`)).toBe('["lastSeen"]');
  });

  it.each(['escape', 'save'])(
    'returns Add a status focus on %s with dialog semantics',
    async (reason) => {
      const { user } = mountAt('/segments?open=seg-1');
      const trigger = await screen.findByRole('button', { name: 'Add a status' });
      await user.click(trigger);
      expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
      expect(screen.getByRole('dialog', { name: 'Add a status' })).toBeVisible();
      expect(screen.getByRole('textbox', { name: 'New status' })).toHaveFocus();
      if (reason === 'escape') await user.keyboard('{Escape}');
      else await user.keyboard('Speaking{Enter}');
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(screen.queryByRole('dialog')).toBeNull();
    },
  );

  it.each(['row status', 'More actions'])(
    'navigates the %s menu and restores focus after selection and Escape',
    async (kind) => {
      const { user } = mountAt('/segments?open=seg-1');
      const trigger = await screen.findByRole('button', {
        name: kind === 'row status' ? /^Status for / : 'More actions',
      });
      trigger.focus();
      await user.keyboard('{ArrowDown}');
      const menu = screen.getByRole('menu');
      const items = within(menu).getAllByRole(kind === 'row status' ? 'menuitemradio' : 'menuitem');
      expect(items[0]).toHaveFocus();
      await user.keyboard('{End}');
      expect(items.at(-1)).toHaveFocus();
      await user.keyboard('{ArrowDown}');
      expect(items[0]).toHaveFocus();
      await user.keyboard('{ArrowUp}');
      expect(items.at(-1)).toHaveFocus();
      await user.keyboard('{Home}{ArrowDown}');
      expect(items[1]).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(trigger).toHaveFocus();
      expect(screen.queryByRole('menu')).toBeNull();
      await user.keyboard('{Enter}{Escape}');
      expect(trigger).toHaveFocus();
      expect(screen.queryByRole('menu')).toBeNull();
    },
  );

  it('uses the merged shared Menu focus fix for bulk status Escape and selection', async () => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post('/v1/segments/seg-1/members/mem-1/status', async () => {
        await pending;
        return HttpResponse.json({});
      }),
    );
    const { user } = mountAt('/segments?open=seg-1');
    await screen.findByRole('button', { name: /^Status for / });
    await user.click(await screen.findByRole('checkbox', { name: 'Select everyone on this page' }));
    const trigger = screen.getByRole('button', { name: 'Set status' });
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('menuitemradio', { name: 'Contacted' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}');
    try {
      await user.click(screen.getByRole('menuitemradio', { name: 'Blocked' }));
      expect(screen.queryByRole('menu')).toBeNull();
      expect(trigger).toHaveFocus();
    } finally {
      await act(async () => release());
    }
  });
});
