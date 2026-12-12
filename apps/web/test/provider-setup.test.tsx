import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, it, vi } from 'vitest';
import { meetupGroup, youtubeUploads } from '../src/screens/source-setup-guide.js';
import { mountAt } from './render.js';
import { recorded, server } from './server.js';
import { setupFixture } from './source-fixtures.js';

afterEach(() => vi.restoreAllMocks());
const field = (name: string, required = true) => ({ name, label: name, kind: 'string', required });
function provider(kind: string, inputs: ReturnType<typeof field>[]) {
  server.use(
    http.get('/v1/connectors/:kind', () =>
      HttpResponse.json({
        ...setupFixture(kind),
        inputs,
        auth: { kind: 'oauth2' },
      }),
    ),
  );
  vi.spyOn(window, 'open').mockReturnValue(null);
}

it.each([
  ['ocmgr-test', 'ocmgr-test'],
  ['https://www.meetup.com/ocmgr-test/?utm_source=test', 'ocmgr-test'],
])('normalizes Meetup target %s', (value, expected) => expect(meetupGroup(value)).toBe(expected));
it.each([
  'https://evil.example/ocmgr-test/',
  'https://www.meetup.com/test/events/123',
  'https://meetup.com.evil.example/test',
])('rejects unsupported Meetup target %s', (value) =>
  expect(() => meetupGroup(value)).toThrow('Use a Meetup'),
);
const channel = 'UCXMVxPYHc1c4cdf1gysPyMA';
const playlist = 'UUXMVxPYHc1c4cdf1gysPyMA';
it.each([
  channel,
  playlist,
  `https://www.youtube.com/channel/${channel}`,
  `https://www.youtube.com/playlist?list=${playlist}`,
])('normalizes YouTube target %s', (value) => expect(youtubeUploads(value)).toBe(playlist));
it.each([
  'https://youtube.com/@garethx',
  `https://evil.example/channel/${channel}`,
  'PL123',
  'UCshort',
])('rejects unsupported YouTube target %s', (value) =>
  expect(() => youtubeUploads(value)).toThrow('Use a YouTube'),
);

it('normalizes a channel URL, gates verification and creates a fresh authorization attempt on retry', async () => {
  provider('piece:youtube', [
    field('uploads_playlist'),
    { ...field('clientSecret'), kind: 'secret' },
  ]);
  let authorized = false;
  let attempt = 0;
  server.use(
    http.get('/v1/connections/:id', ({ params }) =>
      HttpResponse.json({
        id: params.id,
        config: { uploads_playlist: playlist, providerPin: 'retained' },
        credentials: authorized ? ['accessToken'] : ['clientSecret'],
      }),
    ),
    http.post('/v1/connections/:id/connect', () =>
      HttpResponse.json({
        human_url: `http://ocmgr.test/connect/piece%3Ayoutube/start?connection=created-source&attempt=${++attempt}`,
        what_to_say: 'Authorize your channel.',
      }),
    ),
  );
  const { user, queryClient } = mountAt('/sources/connect/piece:youtube');
  await user.type(
    await screen.findByLabelText('YouTube channel or uploads playlist'),
    `https://www.youtube.com/channel/${channel}`,
  );
  await user.type(screen.getByLabelText('clientSecret'), 'synthetic-secret');
  expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByText('Waiting for authorization in the other tab…');
  expect(screen.getByRole('link', { name: /Continue authorization/ })).toHaveAttribute(
    'href',
    'http://ocmgr.test/connect/piece%3Ayoutube/start?connection=created-source&attempt=1&expected_workspace=ws-1&expected_user=user-1',
  );
  expect(screen.getByLabelText('clientSecret')).toHaveValue('');
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
  ).toMatchObject({ config: { uploads_playlist: playlist } });
  authorized = true;
  await user.click(screen.getByRole('button', { name: 'Restart authorization' }));
  await waitFor(() => expect(attempt).toBe(2));
  expect(screen.getByRole('link', { name: /Continue authorization/ })).toHaveAttribute(
    'href',
    'http://ocmgr.test/connect/piece%3Ayoutube/start?connection=created-source&attempt=2&expected_workspace=ws-1&expected_user=user-1',
  );
  expect(window.open).toHaveBeenLastCalledWith(
    'http://ocmgr.test/connect/piece%3Ayoutube/start?connection=created-source&attempt=2&expected_workspace=ws-1&expected_user=user-1',
    '_blank',
    'noopener,noreferrer',
  );
  expect(recorded.filter((r) => r.method === 'POST' && r.path === '/v1/connections')).toHaveLength(
    1,
  );
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject({
    config: { providerPin: 'retained', uploads_playlist: playlist },
    replace: true,
  });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Verify' })).toBeEnabled(), {
    timeout: 4000,
  });
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
    ),
  ).not.toContain('synthetic-secret');
});

it('keeps polling retained credentials after restarting a revoked authorization', async () => {
  provider('piece:youtube', []);
  let status = 'active';
  let revokedReads = 0;
  let pausedReads = 0;
  server.use(
    http.get('/v1/connections/:id', () => {
      if (status === 'needs_reauth') revokedReads++;
      if (status === 'paused') pausedReads++;
      return HttpResponse.json({ status, config: {}, credentials: ['accessToken'] });
    }),
  );
  const { user } = mountAt('/sources/connect/piece:youtube');
  const received = 'Authorization is on file. Verify to check access.';
  await user.click(await screen.findByRole('button', { name: 'Connect' }));
  await screen.findByText(received);

  status = 'needs_reauth';
  await user.click(screen.getByRole('button', { name: 'Restart authorization' }));
  // One read prepares the settings replacement. Restarting must also read the grant again.
  await waitFor(() => expect(revokedReads).toBeGreaterThanOrEqual(2));
  expect(screen.getByText('Waiting for authorization in the other tab…')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled();

  status = 'paused';
  await waitFor(() => expect(pausedReads).toBeGreaterThan(0), { timeout: 4000 });
  expect(await screen.findByText(received)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Verify' })).toBeEnabled();
});

it.each(['webinars', 'events'])(
  'persists Zoom %s and locks the product after creating its authorization',
  async (product) => {
    provider('piece:zoom', [field('product', false), field('newRequiredField')]);
    const { user } = mountAt('/sources/connect/piece:zoom');
    const selector = await screen.findByLabelText('Zoom product');
    expect(selector).toHaveValue('webinars');
    await user.selectOptions(selector, product);
    await user.type(screen.getByLabelText('newRequiredField'), 'keep-visible');
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(selector).toBeDisabled());
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
    ).toMatchObject({ config: { product, newRequiredField: 'keep-visible' } });
  },
);

it('keeps Meetup manual token verification available after the token field is cleared', async () => {
  provider('meetup', [field('urlname'), { ...field('accessToken', false), kind: 'secret' }]);
  const { user } = mountAt('/sources/connect/meetup');
  await user.type(
    await screen.findByLabelText('Meetup group URL or name'),
    'https://www.meetup.com/ocmgr-test/',
  );
  expect(screen.queryByLabelText(/accessToken/)).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Advanced settings' }));
  await user.type(screen.getByLabelText(/accessToken/), 'synthetic-token');
  await user.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByText('142 users on the first page');
  expect(screen.getByLabelText(/accessToken/)).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Verify' })).toBeEnabled();
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
  ).toMatchObject({
    config: { urlname: 'ocmgr-test' },
    credentials: { accessToken: 'synthetic-token' },
  });
});
