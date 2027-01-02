import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceAvatar, workspaceInitials } from '../src/ui/WorkspaceAvatar.js';
import { mountAt } from './render.js';
import { bodyOf, recorded, SETTINGS, server, setAuth, WORKSPACES } from './server.js';

const FROM_SLACK = '/auth/workspace-logo/ws-1?v=a1';
const UPLOADED = '/auth/workspace-logo/ws-1?v=b2';
const [first, second] = WORKSPACES as [(typeof WORKSPACES)[number], (typeof WORKSPACES)[number]];

/** Settings and the session answer from one place, as the server's do. */
function logoState(source: 'upload' | 'connection' | null, foundFrom: string | null) {
  setAuth({
    workspaces: [
      { ...first, logo: source === 'upload' ? UPLOADED : source ? FROM_SLACK : null },
      second,
    ],
  });
  server.use(
    http.get('/v1/settings', () => HttpResponse.json({ ...SETTINGS, logo: { source, foundFrom } })),
  );
}

const section = async () =>
  (await screen.findByRole('heading', { name: 'Logo' })).closest('section') as HTMLElement;
const png = (size = 4) => new File([new Uint8Array(size)], 'logo.png', { type: 'image/png' });

describe('workspace initials', () => {
  it.each([
    ['Lumen community', 2, 'LC'],
    ['Lumen community', 1, 'L'],
    ['Hookdeck', 2, 'H'],
    ['  the "Big" (one) ', 2, 'TB'],
    ['🦊 fox club', 2, '🦊F'],
    ['(ﬁeld) Community', 1, 'F'],
    ['ßeta Community', 2, 'SC'],
    ['“#️⃣rank” Club', 2, '#️⃣C'],
    ['*️⃣star Community', 1, '*️⃣'],
    ['... (e\u0301cole) Paris', 2, 'E\u0301P'],
    ['', 2, ''],
  ])('%s at %i is %s', (name, limit, expected) => {
    expect(workspaceInitials(name, limit)).toBe(expected);
  });
});

describe('the workspace avatar', () => {
  it('shows initials in the sidebar with no logo, and the logo in every menu row that has one', async () => {
    logoState('connection', 'slack');
    mountAt('/settings');
    const trigger = await screen.findByRole('button', { name: /Lattice Community/ });
    expect(trigger.querySelector('img')).toHaveAttribute('src', FROM_SLACK);
    await userEvent.click(trigger);
    const [one, two] = screen.getAllByRole('menuitemradio');
    expect(one?.querySelector('img')).toHaveAttribute('src', FROM_SLACK);
    expect(two?.querySelector('img')).toBeNull();
    expect(two).toHaveTextContent('SC');
  });

  it.each([null, '/auth/workspace-logo/ws-2?v=a1'])(
    'retries a failed image after visiting %s, but not on an ordinary rerender',
    (other) => {
      const avatar = (logo: string | null) => (
        <WorkspaceAvatar workspace={{ name: 'Lumen Community', logo }} size={22} />
      );
      const { container, rerender } = render(avatar(FROM_SLACK));
      const image = () => container.querySelector('img');
      fireEvent.error(image() as HTMLImageElement);
      rerender(avatar(FROM_SLACK));
      expect(image()).toBeNull();
      rerender(avatar(other));
      rerender(avatar(FROM_SLACK));
      expect(image()).toHaveAttribute('src', FROM_SLACK);
    },
  );

  it('falls back to initials when the image does not load', async () => {
    logoState('connection', 'slack');
    mountAt('/settings');
    const trigger = await screen.findByRole('button', { name: /Lattice Community/ });
    fireEvent.error(trigger.querySelector('img') as HTMLImageElement);
    expect(trigger.querySelector('img')).toBeNull();
    expect(trigger).toHaveTextContent('LC');
  });

  it.each(['https://cdn.example/logo.png', '//cdn.example/x', '/auth/workspace-logo/../avatar'])(
    'never asks for %s',
    async (logo) => {
      setAuth({ workspaces: [{ ...first, logo }, second] });
      mountAt('/settings');
      const trigger = await screen.findByRole('button', { name: /Lattice Community/ });
      expect(trigger.querySelector('img')).toBeNull();
    },
  );
});

describe('Settings, General, Logo', () => {
  beforeEach(() => logoState(null, null));

  it('uploads the chosen file as base64 and draws the new logo', async () => {
    mountAt('/settings');
    const logo = within(await section());
    expect(await logo.findByText('Showing initials')).toBeVisible();
    expect(logo.getByText('Upload an image, or connect a source that has a logo.')).toBeVisible();
    expect(logo.queryByRole('button', { name: 'Remove' })).toBeNull();
    server.use(
      http.patch('/v1/settings', async ({ request }) => {
        recorded.push({
          method: 'PATCH',
          path: '/v1/settings',
          body: await request.json(),
        } as never);
        logoState('upload', null);
        return HttpResponse.json(SETTINGS);
      }),
    );
    await userEvent.upload(logo.getByLabelText('Logo image'), png());
    expect(await logo.findByText('Uploaded logo')).toBeVisible();
    expect(logo.getByText('Remove it to go back to your initials.')).toBeVisible();
    expect(bodyOf(recorded.find((r) => r.method === 'PATCH'))).toEqual({ logo: 'AAAAAA==' });
    await waitFor(async () =>
      expect((await section()).querySelector('img')).toHaveAttribute('src', UPLOADED),
    );
  });

  it('names the source that comes back when the upload is removed', async () => {
    logoState('upload', 'slack');
    mountAt('/settings');
    const logo = within(await section());
    expect(await logo.findByText('Remove it to go back to the one from Slack.')).toBeVisible();
    expect(logo.getByRole('button', { name: 'Replace logo' })).toBeEnabled();
    server.use(
      http.patch('/v1/settings', async ({ request }) => {
        recorded.push({
          method: 'PATCH',
          path: '/v1/settings',
          body: await request.json(),
        } as never);
        logoState('connection', 'slack');
        return HttpResponse.json(SETTINGS);
      }),
    );
    await userEvent.click(logo.getByRole('button', { name: 'Remove' }));
    expect(await logo.findByText('From Slack')).toBeVisible();
    expect(bodyOf(recorded.find((r) => r.method === 'PATCH'))).toEqual({ logo: null });
  });

  it('says why a file was refused and keeps the current logo', async () => {
    logoState('connection', 'slack');
    mountAt('/settings');
    const logo = within(await section());
    await logo.findByText('From Slack');
    server.use(
      http.patch('/v1/settings', () =>
        HttpResponse.json(
          { error: { code: 'USAGE', message: 'That file is not an image Datum can read.' } },
          { status: 400 },
        ),
      ),
    );
    await userEvent.upload(logo.getByLabelText('Logo image'), png());
    expect(await logo.findByRole('alert')).toHaveTextContent(
      'That file is not an image Datum can read.',
    );
    expect(logo.getByText('From Slack')).toBeVisible();
  });

  it('refuses a file over 8 MB without sending it', async () => {
    mountAt('/settings');
    const logo = within(await section());
    await logo.findByText('Showing initials');
    await userEvent.upload(logo.getByLabelText('Logo image'), png(8 * 1024 * 1024 + 1));
    expect(await logo.findByRole('alert')).toHaveTextContent('over 8 MB');
    expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
  });

  it('shows a member where the logo is from, and no buttons', async () => {
    setAuth({ role: 'member' });
    logoState('connection', 'slack');
    mountAt('/settings');
    const logo = within(await section());
    expect(await logo.findByText('From Slack')).toBeVisible();
    expect(logo.getByText('Only a workspace owner can change the logo.')).toBeVisible();
    expect(logo.queryByRole('button')).toBeNull();
  });
});
