import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { recorded, server, setAuth } from './server.js';

it('shows notes as text and retries a failed save with the same request ID', async () => {
  const bodies: { requestId: string; body: string }[] = [];
  const note = {
    id: 'note-1',
    targetType: 'member',
    targetId: 'mem-1',
    body: '<script>not markup</script>',
    createdAt: '2026-09-11T09:00:00.000Z',
    redactedAt: null,
    createdBy: { type: 'api_key', id: 'zapier' },
  };
  server.use(
    http.get('/v1/notes', () => HttpResponse.json({ notes: [note] })),
    http.post('/v1/notes', async ({ request }) => {
      bodies.push((await request.json()) as (typeof bodies)[number]);
      return bodies.length === 1
        ? HttpResponse.json({ error: { code: 'DATABASE', message: 'Try again' } }, { status: 503 })
        : HttpResponse.json(note, { status: 201 });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  expect(await screen.findByText('<script>not markup</script>')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Add note' }));
  await user.type(screen.getByLabelText('Add a note'), 'Met at the meetup');
  await user.click(screen.getByRole('button', { name: 'Save note' }));
  expect(await screen.findByText('Try again')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Save note' }));
  await waitFor(() => expect(bodies).toHaveLength(2));
  expect(bodies[0]?.requestId).toBe(bodies[1]?.requestId);
  await waitFor(() => expect(screen.queryByLabelText('Add a note')).toBeNull());
});

it.each([
  ['Ask @Ada Lovelace, please.', ['u1']],
  ['Use @Ada’s draft (ask @Ada Lovelace)', ['u0', 'u1']],
])('sends only the selected teammates the note still names: %s', async (value, expected) => {
  const members = ['Ada', 'Ada Lovelace'].map((name, i) => ({
    userId: `u${i}`,
    user: { id: `u${i}`, name, email: `ada${i}@example.test` },
  }));
  let recipients: string[] | undefined;
  server.use(
    http.get('/auth/organization/list-members', () => HttpResponse.json({ members })),
    http.get('/v1/notes', () => HttpResponse.json({ notes: [] })),
    http.post('/v1/notes', async ({ request }) => {
      const note = (await request.json()) as { mentions: string[] };
      recipients = note.mentions;
      return HttpResponse.json(note);
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await screen.findByRole('option', { name: 'Ada Lovelace' });
  const picker = screen.getByLabelText('Mention a teammate');
  await user.selectOptions(picker, 'u0');
  await user.selectOptions(picker, 'u1');
  fireEvent.change(screen.getByLabelText('Add a note'), {
    target: { value },
  });
  await user.click(screen.getByRole('button', { name: 'Save note' }));
  await waitFor(() => expect(recipients).toEqual(expected));
});

it('keeps an email-only teammate mention in the text sent on edit', async () => {
  const email = 'teammate@example.test';
  const teammate = { userId: 'user-2', user: { id: 'user-2', name: '', email } };
  const note = {
    id: 'own',
    createdAt: new Date().toISOString(),
    createdBy: { type: 'user', id: 'user-1' },
    body: '',
    mentions: [] as string[],
  };
  server.use(
    http.get('/auth/organization/list-members', () => HttpResponse.json({ members: [teammate] })),
    http.get('/v1/notes', () => HttpResponse.json({ notes: note.body ? [note] : [] })),
    http.post('/v1/notes', async ({ request }) => {
      Object.assign(note, await request.json());
      note.body = note.body.trim();
      return HttpResponse.json(note);
    }),
    http.patch('/v1/notes/own', async ({ request }) => {
      note.body = ((await request.json()) as { body: string }).body;
      return HttpResponse.json(note);
    }),
  );
  const { user } = mountAt('/members/mem-1');
  const option = await screen.findByRole('option', { name: email });
  await user.selectOptions(screen.getByLabelText('Mention a teammate'), option);
  expect(screen.getByLabelText('Add a note')).toHaveValue(`@${email} `);
  await user.click(screen.getByRole('button', { name: 'Save note' }));
  await user.click(await screen.findByRole('button', { name: 'Edit' }));
  expect(note.mentions).toEqual([teammate.userId]);
  await user.type(screen.getByLabelText('Edit note'), ' please review');
  await user.click(screen.getByRole('button', { name: 'Save note' }));
  expect(await screen.findByText(`@${email} please review`)).toBeVisible();
});

it('shows actions only to the author and edits inline before confirming deletion', async () => {
  let own = {
    id: 'own',
    targetType: 'member',
    targetId: 'mem-1',
    body: 'Original',
    createdAt: '2026-09-11T09:00:00.000Z',
    editedAt: null as string | null,
    redactedAt: null,
    createdBy: { type: 'user', id: 'user-1' },
  };
  let deleted = false;
  const others = [
    { ...own, id: 'other', body: 'Someone else', createdBy: { type: 'user', id: 'user-2' } },
    { ...own, id: 'key', body: 'Integration note', createdBy: { type: 'api', id: 'user-1' } },
  ];
  server.use(
    http.get('/v1/notes', () =>
      HttpResponse.json({ notes: [...(deleted ? [] : [own]), ...others] }),
    ),
    http.patch('/v1/notes/own', async ({ request }) => {
      own = {
        ...own,
        ...((await request.json()) as { body: string }),
        editedAt: new Date().toISOString(),
      };
      return HttpResponse.json(own);
    }),
    http.delete('/v1/notes/own', () => {
      deleted = true;
      return HttpResponse.json({ note_id: 'own', deleted: true });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await screen.findByText('Original');
  const card = screen.getByText('Original').closest('article') as HTMLElement;
  expect(within(card).getByRole('button', { name: 'Edit' })).toBeVisible();
  for (const text of ['Someone else', 'Integration note']) {
    expect(
      within(screen.getByText(text).closest('article') as HTMLElement).queryByRole('button', {
        name: 'Edit',
      }),
    ).toBeNull();
    expect(
      within(screen.getByText(text).closest('article') as HTMLElement).queryByRole('button', {
        name: 'Delete',
      }),
    ).toBeNull();
  }
  expect(screen.getByRole('button', { name: 'Add note' })).toHaveClass('bg-accent');
  await user.click(within(card).getByRole('button', { name: 'Edit' }));
  await user.clear(screen.getByLabelText('Edit note'));
  await user.type(screen.getByLabelText('Edit note'), 'Updated');
  await user.click(screen.getByRole('button', { name: 'Save note' }));
  expect(await screen.findByText('Updated')).toBeVisible();
  expect(within(card).getByText('· edited')).toBeVisible();
  await user.click(within(card).getByRole('button', { name: 'Delete' }));
  expect(deleted).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Delete note' }));
  await waitFor(() => expect(screen.queryByText('Updated')).toBeNull());
  expect(screen.getByText('Someone else')).toBeVisible();
});

it('keeps the submitted edit stable until its pending save finishes', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let own = {
    id: 'own',
    targetType: 'member',
    targetId: 'mem-1',
    body: 'Original',
    createdAt: '2026-09-11T09:00:00.000Z',
    redactedAt: null,
    createdBy: { type: 'user', id: 'user-1' },
  };
  let received = false;
  server.use(
    http.get('/v1/notes', () => HttpResponse.json({ notes: [own] })),
    http.patch('/v1/notes/own', async ({ request }) => {
      const body = (await request.json()) as { body: string };
      received = true;
      await pending;
      own = { ...own, ...body };
      return HttpResponse.json(own);
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await screen.findByText('Original');
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  await user.clear(screen.getByLabelText('Edit note'));
  await user.type(screen.getByLabelText('Edit note'), 'Submitted');
  await user.click(screen.getByRole('button', { name: 'Save note' }));
  await waitFor(() => expect(received).toBe(true));
  await user.type(screen.getByLabelText('Edit note'), ' correction');
  expect(screen.getByLabelText('Edit note')).toHaveValue('Submitted');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByLabelText('Edit note')).toBeVisible();
  release();
  await screen.findByText('Submitted');
  expect(screen.queryByLabelText('Edit note')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  await user.type(screen.getByLabelText('Edit note'), ' correction');
  expect(screen.getByLabelText('Edit note')).toHaveValue('Submitted correction');
});

it('does not accept and then discard a mention while adding a note', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let received = false;
  server.use(
    http.get('/v1/notes', () => HttpResponse.json({ notes: [] })),
    http.post('/v1/notes', async ({ request }) => {
      const body = await request.json();
      received = true;
      await pending;
      return HttpResponse.json({ id: 'new', ...(body as object) }, { status: 201 });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  await screen.findByLabelText('Add a note');
  await user.type(screen.getByLabelText('Add a note'), 'Submitted');
  await user.click(screen.getByRole('button', { name: 'Save note' }));
  await waitFor(() => expect(received).toBe(true));
  await user.selectOptions(screen.getByLabelText('Mention a teammate'), 'user-2');
  expect(screen.getByLabelText('Add a note')).toHaveValue('Submitted');
  release();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add note' })).toBeVisible());
  expect(screen.getByLabelText('Add a note')).toHaveValue('');
  await user.selectOptions(screen.getByLabelText('Mention a teammate'), 'user-2');
  expect(screen.getByLabelText('Add a note')).toHaveValue('@Grace Hopper ');
});

const noteBy = (id: string, type = 'user') => ({
  id: `${type}-${id}`,
  targetType: 'member',
  targetId: 'mem-1',
  body: `Note from ${type} ${id}`,
  createdAt: '2026-09-11T09:00:00.000Z',
  createdBy: { type, id },
});

it('uses private photos for known authors, falling back to initials on failure', async () => {
  setAuth({ role: 'member', image: '/auth/avatar/user-1?v=abc' });
  server.use(
    http.get('/v1/notes', () =>
      HttpResponse.json({
        notes: [noteBy('user-1'), noteBy('user-2'), noteBy('former'), noteBy('user-2', 'api')],
      }),
    ),
  );
  mountAt('/members/mem-1');
  const grace = await screen.findByText('Grace Hopper');
  const photo = grace.closest('article')?.querySelector('img');
  expect(photo).toHaveAttribute('src', '/auth/avatar/user-2');
  expect(
    screen.getByText('Note from user user-1').closest('article')?.querySelector('img'),
  ).toHaveAttribute('src', '/auth/avatar/user-1?v=abc');
  for (const label of ['Team member', 'Integration']) {
    const author = screen.getAllByTestId('note-author').find((a) => a.textContent === label);
    expect(author).toBeVisible();
    expect(author?.closest('article')?.querySelector('img')).toBeNull();
  }
  fireEvent.error(photo as HTMLImageElement);
  expect(grace.closest('article')?.querySelector('img')).toBeNull();
  expect(within(grace.closest('article') as HTMLElement).getByText('G')).toBeVisible();
});

it('does not request a teammate roster or photo for a viewer', async () => {
  setAuth({ role: 'viewer' });
  server.use(http.get('/v1/notes', () => HttpResponse.json({ notes: [noteBy('user-2')] })));
  mountAt('/members/mem-1');
  const author = await screen.findByTestId('note-author');
  expect(author).toHaveTextContent('Team member');
  expect(author.closest('article')?.querySelector('img')).toBeNull();
  expect(recorded.filter((r) => r.path === '/auth/organization/list-members')).toHaveLength(0);
  expect(screen.queryByRole('button', { name: '+ Segment' })).toBeNull();
  expect(screen.queryByRole('button', { name: '+ Tag' })).toBeNull();
});

const anchorId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function notePages(total: number) {
  const pages: number[] = [];
  const notes = Array.from({ length: total }, (_, i) => ({
    ...noteBy('writer'),
    id: anchorId(i + 1),
    body: `Entry ${i + 1}`,
  }));
  server.use(
    http.get('/v1/notes', ({ request }) => {
      const query = new URL(request.url).searchParams;
      const start = notes.findIndex((note) => note.id === query.get('cursor')) + 1;
      const limit = Number(query.get('limit'));
      const page = notes.slice(start, start + limit);
      pages.push(start);
      return HttpResponse.json({
        notes: page,
        total,
        ...(start + limit < total ? { nextCursor: page.at(-1)?.id } : {}),
      });
    }),
  );
  return pages;
}

it.each(['/members/mem-1', '/segments?open=seg-1&tab=notes'])(
  'follows a mention across pages at %s and stops on the target page',
  async (path) => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    const pages = notePages(89);
    mountAt(`${path}#note-${anchorId(51)}`);
    const entry = await screen.findByText('Entry 51');
    expect(entry).toBeVisible();
    await waitFor(() => expect(scroll.mock.contexts).toContain(entry.closest('article')));
    expect([...new Set(pages)]).toEqual([0, 25, 50]);
    expect(screen.queryByText('Entry 76')).toBeNull();
  },
);

it.each([true, false])(
  'keeps organisation anchors in the active list and restores them on close (mention link %s)',
  async (linked) => {
    notePages(42);
    const { user } = mountAt(`/organisations/org-1${linked ? `#note-${anchorId(28)}` : ''}`);
    if (!linked) await user.click(await screen.findByRole('button', { name: 'All notes' }));
    const dialog = await screen.findByRole('dialog', { name: 'All notes' });
    expect(await within(dialog).findByText(linked ? 'Entry 28' : 'Entry 4')).toBeVisible();
    const anchor = `note-${anchorId(1)}`;
    expect(document.querySelectorAll(`#${anchor}`)).toHaveLength(1);
    expect(dialog).toContainElement(document.getElementById(anchor));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'All notes' })).toBeNull());
    expect(document.getElementById(anchor)).toBeVisible();
  },
);

it('stops at the end for a deleted mention target', async () => {
  const pages = notePages(29);
  mountAt(`/members/mem-1#note-${anchorId(32)}`);
  expect(await screen.findByText('Entry 29')).toBeVisible();
  expect(pages).toEqual([0, 25]);
});
