import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { MEMBER, reset, server } from './server.js';

beforeEach(reset);
it.each([
  ['New member', 'New member'],
  [' \t\u00a0', 'Level 1'],
  ['', 'Level 1'],
])('shows points, level and freshness for %j', async (name, level) => {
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
            gamification: {
              observedAt: '2026-10-01T12:00:00Z',
              stats: {
                totalPoints: 0,
                currentLevel: 1,
                currentLevelName: name,
                pointsToNextLevel: 10,
                levelProgress: 0,
              },
            },
          },
          {
            ...MEMBER.identities[1],
            source: 'circle',
            gamification: {
              observedAt: '2026-10-01T12:00:00Z',
              stats: null,
            },
          },
        ],
      });
    }),
  );
  mountAt('/members/mem-1?tab=accounts');
  expect(
    await screen.findByText(
      new RegExp(`0 points · ${level} · 0% to next level · 10 points to go · synced`),
    ),
  ).toBeVisible();
  expect(screen.getByText(/Gamification unavailable · synced/)).toBeVisible();
  expect(fields.some((value) => value.includes('gamification'))).toBe(true);
});
