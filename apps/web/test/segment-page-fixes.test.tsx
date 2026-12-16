import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { MEMBER, reset, SEGMENT_FIELDS, SEGMENTS, server } from './server.js';

beforeEach(reset);

const withPurpose = () =>
  server.use(
    http.get('/v1/segments/:id', ({ params }) =>
      params.id === 'fields'
        ? HttpResponse.json({ fields: SEGMENT_FIELDS })
        : HttpResponse.json({
            ...SEGMENTS[0],
            id: 'seg-1',
            description: 'People to invite to the field tour',
            definition: { filter: { field: 'contact.company', op: 'contains', value: 'Acme' } },
            explicitCount: 0,
            memberCount: 3,
            filterCount: 3,
            evaluatedAt: '2026-11-07T10:00:00.000Z',
            enteredLast7d: 0,
            leftLast7d: 0,
          }),
    ),
  );

it('shows what the segment is for under its name', async () => {
  withPurpose();
  mountAt('/segments?open=seg-1');
  expect(await screen.findByTestId('segment-purpose')).toHaveTextContent(
    'People to invite to the field tour',
  );
});

it('goes back to Members after saving an edited filter', async () => {
  withPurpose();
  const { user, router } = mountAt('/segments?open=seg-1&tab=filter');
  const name = await screen.findByLabelText('Name');
  await user.type(name, ' 2');
  await user.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(router.state.location.search).toMatchObject({ tab: 'members' }));
});

it('says why a Use this segment action is disabled, in the item', async () => {
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [] })));
  const { user } = mountAt('/segments?open=seg-1');
  await user.click(await screen.findByRole('button', { name: 'Use this segment' }));
  const notify = await screen.findByRole('menuitem', { name: 'Notify me' });
  expect(notify).toBeDisabled();
  expect(notify).toHaveAccessibleDescription('Connect Slack or Teams to use this action.');
});

it('says why a card cannot be sent, and links to both messaging providers', async () => {
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [] })));
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  expect(await screen.findByText(/Connect Slack or Teams to send cards\./)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Connect Slack' })).toHaveAttribute(
    'href',
    '/sources/connect/slack',
  );
  expect(screen.getByRole('link', { name: 'Connect Microsoft Teams' })).toHaveAttribute(
    'href',
    '/sources/connect/teams',
  );
});

it('marks capped member status chips as lower bounds', async () => {
  server.use(
    http.get('/v1/members', () =>
      HttpResponse.json({
        members: [MEMBER],
        total: 10000,
        totalCapped: true,
        limit: 25,
        sort: 'last_seen',
      }),
    ),
  );
  mountAt('/segments?open=seg-1&tab=members');
  expect(await screen.findByRole('button', { name: /All\s*10,000\+/ })).toBeInTheDocument();
});
