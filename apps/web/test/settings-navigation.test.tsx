import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { SESSION_KEY } from '../src/api/session-cache.js';
import { settingsSections } from '../src/lib/settings.js';
import { mountAt } from './render.js';
import { recorded, reset, SETTINGS, server, setAuth, setHosting, WORKSPACES } from './server.js';

beforeEach(reset);

const navigation = () => within(screen.getByRole('navigation', { name: 'Settings sections' }));

describe('Settings sections', () => {
  it.each(settingsSections)('redirects /settings/$id to its section', async ({ id, label }) => {
    setHosting();
    if (id === 'agents')
      server.use(
        http.get('/v1/gateway-servers', () => HttpResponse.json({ servers: [], nextCursor: null })),
        http.get('/v1/resolutions', () => HttpResponse.json({ resolutions: [], nextCursor: null })),
      );
    const { router } = mountAt(`/settings/${id}?section=general#details`);
    await waitFor(() => expect(router.state.location.pathname).toBe('/settings'));
    expect(router.state.location.search).toMatchObject({ section: id });
    expect(router.state.location.hash).toBe('details');
    const nav = within(await screen.findByRole('navigation', { name: 'Settings sections' }));
    expect(await nav.findByRole('link', { name: label })).toHaveAttribute('aria-current', 'page');
  });

  it('keeps routing drafts when redirecting a section path', async () => {
    const { router } = mountAt('/settings/routing?rule=new&source=github&team=true');
    expect(await screen.findByRole('textbox', { name: 'Name' })).toBeVisible();
    expect(router.state.location.search).toMatchObject({
      section: 'routing',
      rule: 'new',
      source: 'github',
      team: true,
    });
  });

  it('opens General by default without loading unrelated administration lists', async () => {
    mountAt('/settings');
    expect(await screen.findByRole('heading', { name: 'Workspace', level: 2 })).toBeVisible();
    expect(navigation().getByRole('link', { name: 'General' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.queryByRole('heading', { name: 'API keys' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Routing' })).toBeNull();
    expect(
      recorded.some((r) =>
        ['/v1/api-keys', '/auth/organization/list-members', '/v1/routing-rules'].includes(r.path),
      ),
    ).toBe(false);
  });

  it('links sections, selects only the current item and supports browser back', async () => {
    const { user, router } = mountAt('/settings');
    await screen.findByRole('heading', { name: 'Workspace', level: 2 });
    await user.click(navigation().getByRole('link', { name: 'Access' }));
    expect(await screen.findByRole('heading', { name: 'Access', level: 2 })).toBeVisible();
    expect(router.state.location.search).toMatchObject({ section: 'access' });
    expect(navigation().getByRole('link', { name: 'Access' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(navigation().getByRole('link', { name: 'General' })).not.toHaveAttribute('aria-current');
    expect(screen.queryByRole('textbox', { name: 'Team email domains' })).toBeNull();
    expect(navigation().queryByRole('link', { name: 'Destinations' })).toBeNull();
    const destinations = screen.getByRole('link', { name: 'Destinations' });
    expect(destinations).toHaveAttribute('href', '/destinations');
    await user.click(destinations);
    expect(await screen.findByRole('heading', { name: 'Destinations', level: 1 })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'API keys' })).toBeNull();
    router.history.back();
    expect(await screen.findByRole('heading', { name: 'Access', level: 2 })).toBeVisible();
  });

  it('reveals key creation and agent instructions only when requested', async () => {
    const { user } = mountAt('/settings?section=access');
    await screen.findByText('claude.ai');
    expect(screen.queryByLabelText('What is it for')).toBeNull();
    expect(screen.queryByText('https://ocmgr.test/mcp/ws-1')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Create API key' }));
    expect(screen.getByLabelText('What is it for')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('What is it for')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Connect an agent' }));
    expect(screen.getByText('https://ocmgr.test/mcp/ws-1')).toBeVisible();
    expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/api-keys')).toBe(false);
  });

  it('keeps old routing handoff links working and clears their draft when switching section', async () => {
    const { user, router } = mountAt('/settings?rule=new&source=github&team=true');
    expect(await screen.findByRole('textbox', { name: 'Name' })).toBeVisible();
    expect(navigation().getByRole('link', { name: 'Routing' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await user.click(navigation().getByRole('link', { name: 'General' }));
    expect(router.state.location.search).toEqual({ section: 'general' });
    expect(await screen.findByRole('heading', { name: 'Workspace', level: 2 })).toBeVisible();
  });

  it('takes the handed-off rule out of the address when its form closes', async () => {
    const { user, router } = mountAt('/settings?section=routing&rule=new&source=github');
    await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Stars');
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    await waitFor(() => expect(router.state.location.search).toEqual({ section: 'routing' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'New rule' })).toBeVisible();
  });

  it('keeps a rule link that did not open the form, and one a member cannot use', async () => {
    const { user, router } = mountAt('/settings?section=routing&rule=new&source=github');
    await user.click(await screen.findByRole('button', { name: 'Close dialog' }));
    await waitFor(() => expect(router.state.location.search).toEqual({ section: 'routing' }));
    const link = { section: 'routing' as const, rule: 'new' as const, source: 'slack' };
    await act(() => router.navigate({ to: '/settings', search: link }));
    expect(router.state.location.search).toEqual(link);
    for (const name of ['New rule', /^Edit /]) {
      await user.click(screen.getAllByRole('button', { name })[0] as HTMLElement);
      await user.click(await screen.findByRole('button', { name: 'Close dialog' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    expect(router.state.location.search).toEqual(link);
    cleanup();

    setAuth({ role: 'member' });
    const member = mountAt('/settings?section=routing&rule=new&source=github');
    expect(await screen.findByRole('heading', { name: 'Routing' })).toBeVisible();
    await waitFor(() => expect(member.queryClient.isFetching()).toBe(0));
    expect(member.router.state.location.search).toMatchObject({ rule: 'new', source: 'github' });
  });

  it.each(['section=billing', 'billing=done', 'billing=cancel'])(
    'opens Usage for the old billing link ?%s',
    async (search) => {
      mountAt(`/settings?${search}`);
      expect(await screen.findByTestId('usage')).toBeVisible();
      expect(navigation().getByRole('link', { name: 'Usage' })).toHaveAttribute(
        'aria-current',
        'page',
      );
    },
  );

  it('falls back to General for an unknown section', async () => {
    mountAt('/settings?section=unknown');
    expect(await screen.findByRole('heading', { name: 'Workspace', level: 2 })).toBeVisible();
  });

  it('cancels both Workspace edits and refuses invalid reply windows', async () => {
    const { user } = mountAt('/settings');
    const domains = await screen.findByRole('textbox', { name: 'Team email domains' });
    await waitFor(() => expect(domains).toHaveValue('lattice.dev'));
    const hours = screen.getByRole('textbox', { name: /Flag unanswered questions after/ });
    fireEvent.change(domains, { target: { value: 'example.com' } });
    fireEvent.change(hours, { target: { value: '0.5' } });
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('whole number of hours');
    expect(hours).toHaveAccessibleDescription(/whole number of hours/);
    expect(recorded.some((r) => r.path === '/v1/settings' && r.method === 'PATCH')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(domains).toHaveValue('lattice.dev');
    expect(hours).toHaveValue('4');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    // A refusal about the domains is not the reply window's fault.
    server.use(
      http.patch('/v1/settings', () =>
        HttpResponse.json(
          { error: { code: 'USAGE', message: 'example is not a domain.' } },
          { status: 400 },
        ),
      ),
    );
    fireEvent.change(domains, { target: { value: 'example' } });
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('example is not a domain.');
    expect(hours).not.toHaveAccessibleDescription();
  });
});

describe('Settings review regressions', () => {
  it('warns before discarding Workspace edits on section navigation', async () => {
    const { user } = mountAt('/settings');
    const domains = await screen.findByRole('textbox', { name: 'Team email domains' });
    await waitFor(() => expect(domains).toBeEnabled());
    fireEvent.change(domains, { target: { value: 'example.com' } });
    await user.click(navigation().getByRole('link', { name: 'Access' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unsaved changes' });
    await user.click(within(dialog).getByRole('button', { name: 'Stay here' }));
    expect(domains).toHaveValue('example.com');
    await user.click(navigation().getByRole('link', { name: 'Access' }));
    await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
    expect(await screen.findByRole('heading', { name: 'Access', level: 2 })).toBeVisible();
  });

  it('shows Workspace settings to members without offering edits the API refuses', async () => {
    setAuth({ role: 'member' });
    mountAt('/settings');
    expect(
      await screen.findByText('Only a workspace owner can change these settings.'),
    ).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Team email domains' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: /Flag unanswered questions after/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('keeps a one-time API key until it is dismissed and reports clipboard failures honestly', async () => {
    const { user, queryClient } = mountAt('/settings?section=access');
    await user.click(await screen.findByRole('button', { name: 'Create API key' }));
    await user.type(screen.getByLabelText('What is it for'), 'ci');
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    const secret = await screen.findByText('ocmgr_live_beefbeef_thisisthesecretpart');
    expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    await user.click(navigation().getByRole('link', { name: 'Members' }));
    const dialog = await screen.findByRole('dialog', { name: 'Keep your new credential' });
    await user.click(within(dialog).getByRole('button', { name: 'Stay here' }));
    expect(secret).toBeVisible();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('denied'));
    await user.click(screen.getByRole('button', { name: 'Copy API key' }));
    expect(await screen.findByText('Could not copy. Select the text and copy it.')).toBeVisible();
    expect(screen.queryByText('Copied.')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'I’ve saved it' }));
    await user.click(navigation().getByRole('link', { name: 'Members' }));
    expect(await screen.findByRole('heading', { name: 'Members', level: 2 })).toBeVisible();
    expect(secret).not.toBeInTheDocument();
    expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
  });

  it.each(['workspace switch', 'unmount'])('discards a late key after %s', async (boundary) => {
    setAuth({ workspaces: WORKSPACES });
    const { user, unmount, queryClient, reload } = mountAt('/settings?section=access');
    let finish: () => void = () => {};
    const response = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const post = vi.spyOn(api, 'POST');
    server.use(
      http.post('/v1/api-keys', async () => {
        await response;
        return HttpResponse.json({ token: 'test-only-late-key' }, { status: 201 });
      }),
    );
    try {
      await user.click(await screen.findByRole('button', { name: 'Create API key' }));
      await user.type(screen.getByLabelText('What is it for'), 'ci');
      await user.click(screen.getByRole('button', { name: 'Create key' }));
      expect(post).toHaveBeenCalledOnce();
      if (boundary === 'workspace switch') {
        setAuth({ activeWorkspaceId: 'ws-2' });
        await act(() => queryClient.refetchQueries({ queryKey: SESSION_KEY }));
        expect(reload).toHaveBeenCalledOnce();
      } else {
        unmount();
      }
      await act(async () => {
        finish();
        await post.mock.results[0]?.value;
      });
      expect(screen.queryByText('test-only-late-key')).toBeNull();
      expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    } finally {
      finish();
      post.mockRestore();
    }
  });

  it('cannot lose a key response by navigating while creation is in flight', async () => {
    let finish: (() => void) | undefined;
    const response = new Promise<void>((resolve) => {
      finish = resolve;
    });
    server.use(
      http.post('/v1/api-keys', async () => {
        await response;
        return HttpResponse.json({
          id: 'delayed-key',
          name: 'ci',
          token: 'test-only-delayed-secret',
          scopes: ['read', 'write'],
        });
      }),
    );
    try {
      const { user } = mountAt('/settings?section=access');
      await user.click(await screen.findByRole('button', { name: 'Create API key' }));
      await user.type(screen.getByLabelText('What is it for'), 'ci');
      await user.click(screen.getByRole('button', { name: 'Create key' }));
      await user.click(navigation().getByRole('link', { name: 'General' }));
      const dialog = await screen.findByRole('dialog', { name: 'Please wait' });
      expect(within(dialog).queryByRole('button', { name: 'Discard changes' })).toBeNull();
      finish?.();
      expect(await screen.findByText('test-only-delayed-secret')).toBeInTheDocument();
      expect(await screen.findByRole('dialog', { name: 'Keep your new credential' })).toBeVisible();
    } finally {
      finish?.();
    }
  });
});

it('releases reverted workspace fields before a refresh', async () => {
  const { user, queryClient } = mountAt('/settings');
  const domains = await screen.findByRole('textbox', { name: 'Team email domains' });
  await waitFor(() => expect(domains).toHaveValue('lattice.dev'));
  const hours = screen.getByRole('textbox', { name: /Flag unanswered questions after/ });
  fireEvent.change(domains, { target: { value: 'temp.dev' } });
  fireEvent.change(domains, { target: { value: 'lattice.dev' } });
  fireEvent.change(hours, { target: { value: '54' } });
  await act(async () => {
    queryClient.setQueryData(['workspace-settings'], {
      ...SETTINGS,
      teamDomains: ['lattice.dev', 'team.dev'],
    });
  });
  await waitFor(() => expect(domains).toHaveValue('lattice.dev\nteam.dev'));
  expect(hours).toHaveValue('54');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/settings')?.body).toEqual({
      reply_sla_hours: 54,
      expected: { reply_sla_hours: SETTINGS.replySlaHours },
    }),
  );
});
