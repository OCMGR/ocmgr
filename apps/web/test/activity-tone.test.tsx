import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

beforeEach(() => reset());

const event = (id: string, label: string, confidence: number) => ({
  id,
  ref: id,
  memberId: 'm1',
  identityId: 'i1',
  actor: 'github:ada',
  source: 'github',
  type: 'issue',
  occurredAt: '2026-09-24T00:00:00Z',
  tags: [],
  tone: { label, confidence },
  toneCalibrated: true,
});

describe('activity tone chip', () => {
  it('reads a label under half confidence as unclear, keeping the guess in the title', async () => {
    server.use(
      http.get('/v1/activity', () =>
        HttpResponse.json({
          events: [event('sure', 'negative', 0.9), event('unsure', 'negative', 0.42)],
          limit: 25,
        }),
      ),
    );
    mountAt('/activity');
    const sure = await screen.findByText('Tone: negative');
    expect(sure).toHaveAttribute('title', 'Confidence 90%');
    // A coin-flip label is not shown as if it were certain.
    const unsure = screen.getByText('Tone: unclear');
    expect(unsure).toHaveAttribute('title', 'Leaning negative, confidence 42%');
    expect(screen.getAllByText(/^Tone: /)).toHaveLength(2);
  });

  it('filters by unclear, the one name an unsure label is selectable by', async () => {
    const asked: (string | null)[] = [];
    server.use(
      http.get('/v1/activity', ({ request }) => {
        asked.push(new URL(request.url).searchParams.get('tone'));
        return HttpResponse.json({ events: [event('unsure', 'negative', 0.42)], limit: 25 });
      }),
    );
    mountAt('/activity?tone=unclear');
    await screen.findByText('Tone: unclear');
    expect(asked).toContain('unclear');
  });
});
