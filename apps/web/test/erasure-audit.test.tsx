import { screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { HttpResponse, http, server } from './failing.js';
import { mountAt } from './render.js';
import { reset } from './server.js';

beforeEach(reset);
it('shows an erasure refusal with its actor, surface, route and erasure date and filters it', async () => {
  const filters: (string | null)[] = [];
  server.use(
    http.get('/v1/audit', ({ request }) => {
      filters.push(new URL(request.url).searchParams.get('kind'));
      return HttpResponse.json({
        total: 1,
        events: [
          {
            id: 'audit-refusal',
            action: 'member.write_refused',
            actor: { type: 'api', id: 'key-1' },
            subjects: {
              memberId: 'mem-1',
              surface: 'zapier',
              path: 'POST /v1/notes',
              erased_at: '2026-09-25T10:00:00Z',
            },
            reason: 'Erasure is permanent; writes to this member are refused.',
            createdAt: '2026-09-25T11:00:00Z',
          },
        ],
      });
    }),
  );
  const { user } = mountAt('/history');
  expect(await screen.findByText(/attempted a write to an erased member/)).toBeVisible();
  expect(screen.getByText(/key-1 · zapier · POST \/v1\/notes · erased/)).toBeVisible();
  expect(screen.getByText(/Erasure is permanent/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Undo this merge' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Erasure refusals' }));
  await waitFor(() => expect(filters).toContain('erasure-refusals'));
});
