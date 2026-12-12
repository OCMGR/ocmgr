import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';
import { MEMBER, server } from './server.js';

it('shows current quiz outcomes with freshness and preserves an unavailable result', async () => {
  const fields: string[] = [];
  server.use(
    http.get('/v1/members/:id', ({ request }) => {
      fields.push(new URL(request.url).searchParams.get('fields') ?? '');
      return HttpResponse.json({
        ...MEMBER,
        identities: [
          {
            ...MEMBER.identities[0],
            source: 'circle',
            quizResults: {
              records: [
                {
                  courseId: '10',
                  quizId: '20',
                  attemptId: '30',
                  result: 'passed',
                  attemptCreatedAt: '2026-09-30T12:00:00Z',
                  observedAt: '2026-10-01T12:00:00Z',
                },
                {
                  courseId: '10',
                  quizId: '21',
                  attemptId: '31',
                  result: null,
                  attemptCreatedAt: '2026-09-30T12:00:00Z',
                  observedAt: '2026-10-01T12:00:00Z',
                },
              ],
              hasMore: false,
            },
          },
        ],
      });
    }),
  );
  const { user } = mountAt('/members/mem-1?tab=accounts');
  await user.click(await screen.findByText('Latest quiz results (2)'));
  expect(screen.getByText(/Course 10 · quiz 20: passed · synced/)).toBeVisible();
  expect(screen.getByText(/Course 10 · quiz 21: result unavailable · synced/)).toBeVisible();
  expect(screen.getByText('Current provider results, not completion history.')).toBeVisible();
  expect(fields.some((value) => value.includes('quizResults'))).toBe(true);
});
