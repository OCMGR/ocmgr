import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth, WORKSPACES } from './server.js';

let phone = true;
const listeners = new Set<() => void>();
beforeEach(() => {
  reset();
  phone = true;
  listeners.clear();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)' && phone,
    media: query,
    addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
  }));
});
afterEach(() => vi.unstubAllGlobals());

function desktop() {
  act(() => {
    phone = false;
    for (const listener of listeners) listener();
  });
}

describe('phone admin', () => {
  it('filters the shared settings list and opens a section with a working back link', async () => {
    const { user, router } = mountAt('/settings');
    const search = await screen.findByRole('searchbox', { name: 'Find a setting' });
    const nav = within(screen.getByRole('navigation', { name: 'Settings sections' }));
    expect(document.querySelector('.settings-layout')).toHaveAttribute(
      'data-phone-section',
      'false',
    );
    await user.type(search, 'matching');
    expect(nav.getByRole('link', { name: 'Matching' })).not.toHaveClass('settings-search-miss');
    expect(nav.getByRole('link', { name: 'Security' })).toHaveClass('settings-search-miss');
    await user.clear(search);
    await user.type(search, 'nothing matches');
    expect(screen.getByText(/No settings match/)).toHaveAttribute('role', 'status');
    await user.clear(search);
    await user.click(nav.getByRole('link', { name: 'Matching' }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ section: 'matching' }),
    );
    expect(document.querySelector('.settings-layout')).toHaveAttribute(
      'data-phone-section',
      'true',
    );
    await user.click(
      within(document.querySelector('main') as HTMLElement).getAllByRole('link', {
        name: 'Settings',
      })[0] as HTMLElement,
    );
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    expect(document.querySelector('.settings-layout')).toHaveAttribute(
      'data-phone-section',
      'false',
    );
    desktop();
    expect(screen.getByTestId('page-summary')).toHaveTextContent('Lattice Community');
  });

  it('keeps a routing handoff open instead of showing the settings index', async () => {
    mountAt('/settings?rule=new&source=github');
    expect(await screen.findByRole('textbox', { name: 'Name' })).toBeInTheDocument();
    expect(document.querySelector('.settings-layout')).toHaveAttribute(
      'data-phone-section',
      'true',
    );
  });

  it('groups audit days, keeps count and time metadata, and uses the existing merge filter and undo', async () => {
    const today = new Date();
    today.setHours(10, 42, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const kinds: (string | null)[] = [];
    server.use(
      http.get('/v1/audit', ({ request }) => {
        kinds.push(new URL(request.url).searchParams.get('kind'));
        return HttpResponse.json({
          total: 2,
          events: [
            {
              id: 'merge',
              action: 'link.added',
              actor: { type: 'user', id: 'user-1' },
              subjects: { linkId: 'link-1' },
              createdAt: today.toISOString(),
              accounts: [
                { identityId: 'a', label: 'slack:ada', memberId: 'person', name: 'Ada' },
                { identityId: 'b', label: 'github:ada', memberId: 'person', name: 'Ada' },
              ],
            },
            {
              id: 'note',
              action: 'note.added',
              actor: { type: 'user', id: 'user-1' },
              subjects: {},
              createdAt: yesterday.toISOString(),
            },
          ],
        });
      }),
    );
    const { user } = mountAt('/history');
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Yesterday' })).toBeInTheDocument();
    expect(screen.getByText(/2 accounts ·/)).toHaveTextContent('10:42');
    expect(screen.getByTestId('page-summary')).toHaveTextContent(
      'Every change by a person or an agent',
    );
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Merges' }));
    await waitFor(() => expect(kinds).toContain('merges'));
    expect(screen.getAllByRole('button', { name: 'Undo this merge…' })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Undo this merge…' }));
    expect(await screen.findByRole('dialog', { name: 'Undo this merge' })).toHaveTextContent(
      'slack:ada',
    );
  });

  it('uses one CSV picker and keeps mapping edits and browser import available', async () => {
    const { user } = mountAt('/import');
    expect(await screen.findByRole('heading', { name: 'Import' })).toBeInTheDocument();
    const picker = screen.getByLabelText('Choose a CSV');
    const click = vi.spyOn(picker, 'click');
    await user.click(screen.getByRole('button', { name: 'Choose file' }));
    expect(click).toHaveBeenCalledOnce();
    fireEvent.change(picker, {
      target: {
        files: [
          new File(['email,full_name\nada@example.test,Ada\n'], 'people.csv', { type: 'text/csv' }),
        ],
      },
    });
    expect(await screen.findByLabelText('Map full_name')).toHaveValue('full_name');
    fireEvent.change(screen.getByLabelText('Map full_name'), { target: { value: '' } });
    await user.click(screen.getByRole('button', { name: 'Use this mapping' }));
    expect(await screen.findByRole('button', { name: 'Import rows' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'Import a Slack export →' })).toHaveAttribute(
      'href',
      '/sources/connect/slack-export',
    );
    desktop();
    expect(screen.getByRole('heading', { name: 'Import CSV' })).toBeInTheDocument();
    expect(screen.getByTestId('page-summary')).toHaveTextContent(
      'Your file is read on this device',
    );
  });

  it('shows live sign-in counts and opens the existing passkey and authenticator controls', async () => {
    server.use(
      http.get('/auth/two-factor/status', () =>
        HttpResponse.json({
          enabled: true,
          totpEnabled: true,
          passkeys: 2,
          passkeysAllowed: true,
          backupCodesRemaining: 8,
        }),
      ),
    );
    const { user } = mountAt('/account');
    const overview = within(await screen.findByRole('region', { name: 'Sign-in' }));
    const keys = await overview.findByRole('button', { name: /Passkeys/ });
    expect(keys).toHaveTextContent('2');
    const factor = overview.getByRole('button', { name: /Two-step sign-in/ });
    expect(within(factor).getByText('On')).toHaveClass('text-healthy');
    await user.click(keys);
    expect(keys).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById('account-sign-in-details')).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Add passkey' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close sign-in details' }));
    expect(keys).toHaveFocus();
    await user.click(factor);
    expect(factor).toHaveAttribute('aria-expanded', 'true');
    expect(keys).toHaveAttribute('aria-expanded', 'false');
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(
      await screen.findByRole('dialog', { name: 'Remove your authenticator app?' }),
    ).toBeInTheDocument();
  });

  it('does not turn a failed sign-in status into an Off state', async () => {
    server.use(
      http.get('/auth/two-factor/status', () =>
        HttpResponse.json({ message: 'Unavailable' }, { status: 503 }),
      ),
    );
    const { user } = mountAt('/account');
    const overview = within(await screen.findByRole('region', { name: 'Sign-in' }));
    expect(await overview.findByText('Unavailable')).toBeInTheDocument();
    expect(overview.queryByText('Off')).toBeNull();
    await user.click(overview.getByRole('button', { name: /Two-step sign-in/ }));
    const details = document.getElementById('account-sign-in-details');
    expect(details).not.toHaveTextContent('Not set up');
    expect(details).not.toHaveTextContent('None');
  });

  it('switches workspace with the shared mutation and marks the current workspace', async () => {
    setAuth({ workspaces: WORKSPACES });
    const { user, reload } = mountAt('/account');
    const workspaces = within(await screen.findByRole('region', { name: 'Your workspaces' }));
    expect(workspaces.getByRole('button', { name: 'Lattice Community' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    await user.click(workspaces.getByRole('button', { name: 'Second Community' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(recorded.find((r) => r.path === '/auth/organization/set-active')?.body).toEqual({
      organizationId: 'ws-2',
    });
  });

  it('opens the existing photo picker, preserves profile editing and signs out', async () => {
    const { user } = mountAt('/account');
    await screen.findByRole('button', { name: 'Edit photo' });
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const click = vi.spyOn(picker, 'click');
    await user.click(screen.getByRole('button', { name: 'Edit photo' }));
    expect(click).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: 'Edit name and photo options' }));
    expect(document.getElementById('account-profile-details')).toHaveClass('flex');
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveClass('w-full', 'md:w-56');
    expect(screen.getAllByRole('link', { name: 'Back' })[0]).toHaveAttribute('href', '/');
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(recorded.some((r) => r.path === '/auth/sign-out')).toBe(true));
  });
});
