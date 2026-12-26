import { render, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { usePageTitle } from '../src/lib/page-title.js';
import { ScreenFailure } from '../src/ui/Boundary.js';
import { mountAt } from './render.js';
import { MEMBER, reset, server, setAuth } from './server.js';

beforeEach(reset);

const tab = (title: string) => waitFor(() => expect(document.title).toBe(title));

it('names the browser tab after the page, and follows a move to another one', async () => {
  const { router, unmount } = mountAt('/members');
  await tab('Members · Datum');
  await router.navigate({ to: '/tags' });
  await tab('Tags · Datum');
  unmount();
  expect(document.title).toBe('Datum');
});

it('puts one member’s name before the list it belongs to', async () => {
  mountAt('/members/mem-1');
  await tab(`${MEMBER.name} · Members · Datum`);
});

it('tells the Members settings from the Members page', async () => {
  const { router } = mountAt('/settings?section=members');
  await tab('Members · Settings · Datum');
  await router.navigate({ to: '/settings', search: {} });
  await tab('Settings · Datum');
});

it('names the pages outside the shell', async () => {
  setAuth({ signedIn: false });
  mountAt('/members');
  await tab('Sign in · Datum');
});

it('follows sign-in when opening an invitation with a cached signed-out session', async () => {
  setAuth({ signedIn: false });
  const { router, user } = mountAt('/members');
  await tab('Sign in · Datum');
  await router.navigate({ to: '/invitations/$id', params: { id: 'inv-1' } });
  await screen.findByText(/address the invitation was sent to/);
  expect.soft(document.title).toBe('Sign in · Datum');
  await user.type(screen.getByLabelText('Work email'), 'ada@lattice.com');
  await user.click(await screen.findByRole('button', { name: 'Email me a link' }));
  await screen.findByRole('heading', { name: 'Check your inbox' });
  expect(document.title).toBe('Check your inbox · Datum');
});

it.each([
  ['/automations', 'Workflow reporting is unavailable.', 'Automations'],
  [
    '/destinations/webhooks',
    'Only workspace owners can manage webhooks.',
    'Webhooks · Destinations',
  ],
  [
    '/outbox/webhooks',
    'Only workspace owners can review these deliveries.',
    'Webhook deliveries · Outbox',
  ],
  ['/outbox?view=outcomes', 'Community outcomes', 'Community outcomes'],
  ['/outbox?view=outcomes&item=legacy', 'Record unavailable', 'Record unavailable'],
  ['/outbox?view=outcomes&item=gone', 'Record unavailable', 'Record unavailable'],
])('names the fallback at %s', async (path, message, title) => {
  setAuth({ role: 'member', workflows: false });
  server.use(
    http.get('/v1/community-actions/:id', ({ params }) =>
      params.id === 'legacy'
        ? HttpResponse.json({ record_type: 'intervention' })
        : new HttpResponse(null, { status: 404 }),
    ),
  );
  mountAt(path);
  await screen.findByText(message);
  expect(document.title).toBe(`${title} · Datum`);
});

it('names a screen failure outside the router and session', () => {
  render(<ScreenFailure reset={() => {}} />);
  expect(document.title).toBe('We couldn’t load this screen · Datum');
});

it('goes back to the page underneath when one that opened over it closes', () => {
  const Named = ({ title }: { title: string }) => {
    usePageTitle(title);
    return null;
  };
  const view = render(<Named title="Automations" />);
  const over = render(<Named title="…" />);
  // A page that is still loading its name doesn't put the placeholder in the tab.
  expect(document.title).toBe('Datum');
  over.rerender(<Named title="Welcome post" />);
  expect(document.title).toBe('Welcome post · Datum');
  // The page underneath changing its own name doesn't take the tab back.
  view.rerender(<Named title="Runs" />);
  expect(document.title).toBe('Welcome post · Datum');
  over.unmount();
  expect(document.title).toBe('Runs · Datum');
  view.unmount();
  expect(document.title).toBe('Datum');
});
