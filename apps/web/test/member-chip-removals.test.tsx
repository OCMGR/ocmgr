/**
 * Two chips taken off a member page in quick succession, the first refused.
 *
 * `mutate`'s per-call callbacks belong to the latest call only, so each
 * removal reports through its own promise to keep every refusal visible.
 */
import { screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { MEMBER, reset, server } from './server.js';

beforeEach(reset);

const refused = (message: string) =>
  HttpResponse.json({ error: { code: 'CONFLICT', message } }, { status: 409 });

/*
 * The first removal's refusal is held until the second's toast has been
 * seen. The page shows one toast at a time, so a fixed delay could replace
 * the success toast before a loaded machine sees it.
 */
function gate() {
  let open = () => {};
  const shut = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { shut, open: () => open() };
}

it('says a tag removal was refused when another removal followed it', async () => {
  const held = gate();
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({ ...MEMBER, tags: ['champion', 'speaker'] }),
    ),
    http.post('/v1/members/:id/tags/remove', async ({ request }) => {
      const { tag } = (await request.json()) as { tag: string };
      if (tag !== 'champion') {
        return HttpResponse.json({ memberId: 'mem-1', tagId: 'tag-2', name: tag, removed: true });
      }
      await held.shut;
      return refused('champion is held by an import');
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Remove tag champion' }));
  await user.click(screen.getByRole('button', { name: 'Remove tag speaker' }));
  expect(await screen.findByText('Removed “speaker”.', undefined, { timeout: 5000 })).toBeVisible();
  held.open();
  expect(
    await screen.findByText('champion is held by an import', undefined, { timeout: 5000 }),
  ).toBeVisible();
});

it('says a segment removal was refused when another removal followed it', async () => {
  const held = gate();
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        segments: [
          { id: 'seg-2', name: 'Meetup speakers', kind: 'both' },
          { id: 'seg-3', name: 'Beta testers', kind: 'explicit' },
        ],
      }),
    ),
    http.post('/v1/segments/:id/members/remove', async ({ params }) => {
      if (params.id !== 'seg-2') {
        return HttpResponse.json({ segmentId: String(params.id), name: 'Beta', removed: 1 });
      }
      await held.shut;
      return refused('this member was erased');
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await screen.findByText('Meetup speakers');
  const chips = screen.getByTestId('member-segments');
  const [first, second] = within(chips).getAllByRole('button', { name: /^Remove from segment/ });
  await user.click(first as HTMLElement);
  await user.click(second as HTMLElement);
  expect(
    await screen.findByText(/Removed from .Beta testers./, undefined, { timeout: 5000 }),
  ).toBeVisible();
  held.open();
  expect(
    await screen.findByText('this member was erased', undefined, { timeout: 5000 }),
  ).toBeVisible();
});
