import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { MEMBER, reset, server } from './server.js';

beforeEach(reset);
it('shows the cap marker in member search counts', async () => {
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
  const { user } = mountAt('/review');
  await screen.findByText('Priya Raghunathan ↔ priyar');
  await user.keyboard('{Meta>}k{/Meta}');
  await screen.findByRole('textbox', { name: 'Search members' });
  expect(await screen.findByText(/Members · 10,000\+/)).toBeInTheDocument();
});
