import { screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';
import { server } from './server.js';

function activity(refs: { ref: string; type?: string; title?: string; url?: string }[]) {
  server.use(
    http.get('/v1/activity', () =>
      HttpResponse.json({
        events: refs.map((event, i) => ({
          id: `event-${i}`,
          memberId: 'mem-1',
          identityId: 'i1',
          actor: 'github:ada',
          source: 'github',
          type: 'star',
          occurredAt: '2026-09-24T00:00:00Z',
          ...event,
        })),
        limit: 25,
      }),
    ),
  );
}

it('distinguishes titleless stars by repository and opens each full reference safely', async () => {
  const refs = ['https://github.com/OCMGR/ocmgr', 'https://github.com/OCMGR/another-repo'];
  activity(refs.map((ref) => ({ ref, url: ref })));
  mountAt('/activity');
  for (const [i, ref] of refs.entries()) {
    const checkbox = await screen.findByRole('checkbox', { name: `Select activity event-${i}` });
    const row = within(checkbox.closest('article') as HTMLElement);
    expect(checkbox.closest('article')).toHaveTextContent(ref.replace('https://', ''));
    const link = row.getByRole('link', { name: 'Open ↗' });
    expect(link).toHaveTextContent(/^Open ↗$/);
    expect(link).toHaveAttribute('href', ref);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  }
});

it('keeps the path and complete destination for a long titleless commit reference', async () => {
  const ref = `https://github.com/OCMGR/${'long-repository-'.repeat(20)}/commit/abc123?view=diff#files`;
  activity([{ type: 'commit', ref, url: ref }]);
  mountAt('/activity');
  const link = await screen.findByRole('link', { name: 'Open ↗' });
  expect(screen.getByText(/long-repository-/)).toHaveTextContent(ref.replace('https://', ''));
  expect(link).toHaveAttribute('href', ref);
});

it('keeps unsafe and non-URL references as text', async () => {
  const refs = ['javascript:alert(1)', 'https://', 'repo:OCMGR/ocmgr'];
  activity(refs.map((ref) => ({ ref, url: ref })));
  mountAt('/activity');
  for (const [i, ref] of refs.entries()) {
    const checkbox = await screen.findByRole('checkbox', { name: `Select activity event-${i}` });
    const row = within(checkbox.closest('article') as HTMLElement);
    expect(checkbox.closest('article')).toHaveTextContent(ref);
    expect(row.getAllByRole('link')).toHaveLength(1); // The member, only.
  }
});

it('keeps the title as plain text and uses the explicit Open action', async () => {
  const ref = 'https://github.com/OCMGR/ocmgr/issues/105';
  activity([{ ref, url: ref, title: 'Fix the activity row' }]);
  mountAt('/activity');
  expect(await screen.findByText('Fix the activity row')).not.toHaveAttribute('href');
  expect(screen.getByRole('link', { name: 'Open ↗' })).toHaveAttribute('href', ref);
});
