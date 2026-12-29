import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';
import { server } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

function mountCircle(initial: Record<string, unknown>) {
  let config = { courseIds: [], attendanceEvents: [], ...initial };
  const patches: Record<string, unknown>[] = [];
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          { ...SOURCE_FIXTURES[0], kind: 'circle', connector: 'circle', name: 'Circle' },
        ],
      }),
    ),
    http.get('/v1/connections/c1', () => HttpResponse.json({ id: 'c1', credentials: [], config })),
    http.get('/v1/connections/c1/discover', () =>
      HttpResponse.json({
        details: {
          events: [
            { eventId: '30', spaceId: '20', name: 'Town Hall', startsAt: '2026-11-02T12:00:00Z' },
          ],
          nextPage: null,
        },
      }),
    ),
    http.patch('/v1/connections/c1', async ({ request }) => {
      const patch = (await request.json()) as { config: Record<string, unknown> };
      patches.push(patch.config);
      config = { ...config, ...patch.config };
      return HttpResponse.json({ id: 'c1' });
    }),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  async function selectEvent() {
    await user.click(screen.getByText('Live-event attendance'));
    await user.click(screen.getByRole('button', { name: 'Load events from Circle' }));
    await user.click(await screen.findByRole('checkbox', { name: /Town Hall/ }));
  }
  return { user, patches, selectEvent };
}

it('preserves an unsaved course selection across an attendance save and refresh', async () => {
  const { user, patches, selectEvent } = mountCircle({ headlessMemberId: '2', courseIds: ['10'] });
  await user.click(await screen.findByText('Course quiz results'));
  await user.type(screen.getByLabelText('Course IDs'), ', 11');
  await selectEvent();
  await user.click(screen.getByRole('button', { name: 'Save attendance events' }));
  await screen.findByRole('option', { name: 'Saved event 30', hidden: true });
  expect(screen.getByLabelText('Course IDs')).toHaveValue('10, 11');
  await user.click(screen.getByRole('button', { name: 'Save course settings' }));
  await waitFor(() =>
    expect(patches[1]).toEqual({ headlessMemberId: '2', courseIds: ['10', '11'] }),
  );
});

it('uses the admin just saved in courses when attendance locks the shared field', async () => {
  const { user, patches, selectEvent } = mountCircle({});
  await user.click(await screen.findByText('Course quiz results'));
  await user.click(screen.getByLabelText('Import quiz results'));
  await user.type(screen.getByLabelText('Course IDs'), '10');
  await user.type(screen.getByLabelText('Admin community member ID'), '2');
  await user.click(screen.getByRole('button', { name: 'Save course settings' }));
  await screen.findByText(/Circle selection saved/);
  await selectEvent();
  const admin = await screen.findByLabelText(/Admin community member ID/, {
    selector: 'input:disabled',
  });
  expect(admin).toHaveValue('2');
  await user.click(screen.getByRole('button', { name: 'Save attendance events' }));
  await waitFor(() =>
    expect(patches[1]).toEqual({ attendanceEvents: [{ eventId: '30', spaceId: '20' }] }),
  );
});
