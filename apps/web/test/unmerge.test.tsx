/**
 * Unmerge, from the member page and from the auto-merge audit.
 *
 * The claim these tests defend is the product claim: a customer whose graph
 * merged two people wrongly can fix it themselves, and can see what they are
 * fixing before they do. So they check that the evidence and the actor are on
 * screen next to the button, that the write goes to the right route with the
 * reason the person typed, and — the part most likely to be got wrong — that
 * removing one of several links is reported as "still one person" rather than
 * as a split that did not happen.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { deferredResponse, mountAt } from './render.js';
import { bodyOf, recorded, reset, server, setAuth } from './server.js';

const removals = () => recorded.filter((r) => r.method === 'DELETE');
const splits = () => recorded.filter((r) => r.path.endsWith('/split'));

beforeEach(reset);

describe('the member page', () => {
  // A failed read cannot establish that a member has no merges to undo.
  it.each(['accounts', 'history'])(
    'does not call a failed links read an unmerged member (%s)',
    async (tab) => {
      server.use(
        http.get('/v1/members/:id/explain', () =>
          HttpResponse.json(
            { error: { code: 'DATABASE', message: 'database down' } },
            { status: 500 },
          ),
        ),
      );
      mountAt(`/members/mem-1?tab=${tab}`);
      expect(await screen.findByText(/database down/, {}, { timeout: 4000 })).toBeVisible();
      expect(screen.queryByText(/There is no merge to undo/)).toBeNull();
      expect(screen.queryByText('Nothing has been merged or undone here.')).toBeNull();
    },
  );

  it('shows each merge with who made it, how, and on what evidence', async () => {
    mountAt('/members/mem-1?tab=accounts');
    const heading = await screen.findByRole('heading', { name: 'Why these are one person' });
    // The label appears in the accounts list too, so scope to the merge itself.
    const merges = heading.closest('section') as HTMLElement;
    expect(await within(merges).findByText('github:priyar')).toBeVisible();
    expect(
      within(merges).getByText(/The matcher merged these on the weighted signals/),
    ).toBeVisible();
    expect(within(merges).getByText('handle equal after normalisation')).toBeVisible();
    expect(within(merges).getByText('71%')).toBeVisible();
  });

  it('asks for a reason rather than for confirmation, and sends it', async () => {
    const { user } = mountAt('/members/mem-1?tab=accounts');
    await user.click(await screen.findByRole('button', { name: 'Undo this merge' }));

    const dialog = await screen.findByRole('dialog', { name: 'Undo this merge' });
    const reason = within(dialog).getByRole('textbox');
    await user.clear(reason);
    await user.type(reason, 'Two different Priyas.');
    await user.click(within(dialog).getByRole('button', { name: 'Undo this merge' }));

    await waitFor(() => expect(removals()).toHaveLength(1));
    expect(removals()[0]?.path).toBe('/v1/links/link-1');
    expect(removals()[0]?.search.get('reason')).toBe('Two different Priyas.');
  });

  it('says what actually happened, not what a merge usually means', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    // One link removed from a member held together by several: still one
    // person. This is the sentence the whole feature turns on.
    server.use(
      http.delete('/v1/links/:id', () =>
        HttpResponse.json({
          linkId: 'link-1',
          removed: true,
          memberId: 'mem-1',
          members: ['mem-1'],
          a: 'slack:priya.r',
          b: 'github:priyar',
          auditIds: [],
        }),
      ),
    );

    const { user } = mountAt('/members/mem-1?tab=accounts');
    await user.click(await screen.findByRole('button', { name: 'Undo this merge' }));
    const dialog = await screen.findByRole('dialog', { name: 'Undo this merge' });
    await user.click(within(dialog).getByRole('button', { name: 'Undo this merge' }));

    expect(await screen.findByText('Merge undone.')).toBeVisible();
    expect(
      await screen.findByText(/Still one person — other merges are holding these accounts/),
    ).toBeVisible();
  });

  it('splits one account out, and only asserts "never again" when asked', async () => {
    const { user } = mountAt('/members/mem-1?tab=accounts');
    const buttons = await screen.findAllByRole('button', { name: /^Split .+ out of this member$/ });
    await user.click(buttons[1] as HTMLElement);

    const dialog = await screen.findByRole('dialog', { name: 'Split this identity out' });
    await user.click(within(dialog).getByRole('button', { name: 'Split it out' }));

    await waitFor(() => expect(splits()).toHaveLength(1));
    expect(splits()[0]?.path).toBe('/v1/members/mem-1/split');
    expect(splits()[0]?.body).toMatchObject({ identity_id: 'id-b' });
    // Sent explicitly as false rather than omitted: "the person left the box
    // unticked" and "the client forgot the field" should not look the same in
    // an audit trail, and an account split because the evidence was thin must
    // stay eligible to be reconsidered.
    expect(bodyOf(splits()[0]).never_again).toBe(false);
  });

  it('carries the never-again assertion when the box is ticked', async () => {
    const { user } = mountAt('/members/mem-1?tab=accounts');
    const buttons = await screen.findAllByRole('button', { name: /^Split .+ out of this member$/ });
    await user.click(buttons[0] as HTMLElement);

    const dialog = await screen.findByRole('dialog', { name: 'Split this identity out' });
    await user.click(within(dialog).getByRole('checkbox', { name: /never propose it again/i }));
    await user.click(within(dialog).getByRole('button', { name: 'Split it out' }));

    await waitFor(() => expect(splits()).toHaveLength(1));
    expect(bodyOf(splits()[0]).never_again).toBe(true);
  });

  it('will not offer a non-owner removal of a pinned merge', async () => {
    setAuth({ role: 'member' });
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/members/:id/explain', () =>
        HttpResponse.json({
          memberId: 'mem-1',
          identities: [],
          links: [
            {
              linkId: 'link-pinned',
              a: 'id-a',
              b: 'id-b',
              aLabel: 'slack:priya.r',
              bLabel: 'github:priyar',
              confidence: 1,
              method: 'manual',
              pinned: true,
              createdBy: { type: 'user' },
              createdAt: '2026-09-01T00:00:00.000Z',
              evidence: [],
              signals: [],
              gate: [],
              guards: [],
            },
          ],
          openReviewItems: [],
        }),
      ),
    );

    mountAt('/members/mem-1?tab=accounts');
    const button = await screen.findByRole('button', { name: 'Undo this merge' });
    expect(button).toBeDisabled();
  });
});

describe('recent auto-merges', () => {
  it('undoes the merges it counted when the period changes while counting', async () => {
    type Request = {
      dry_run?: boolean;
      filter: { until?: string };
      reason: string;
      scope_version?: string;
    };
    const sent: Request[] = [];
    const held = deferredResponse();
    server.use(
      http.post('/v1/merges\\:bulk-undo', async ({ request }) => {
        const body = (await request.clone().json()) as Request;
        sent.push(body);
        if (body.dry_run) await held.promise;
        return HttpResponse.json({
          dryRun: body.dry_run === true,
          until: '2026-10-08T11:22:33.987654Z',
          scopeVersion: 'a'.repeat(64),
          selected: 4,
          pinned: 0,
          erased: 0,
          removed: 4,
          separated: 4,
          members: [],
          preview: [],
        });
      }),
    );
    const { user } = mountAt('/merges');
    await screen.findByText('github:priyar');
    await user.click(screen.getByRole('button', { name: 'Undo all of these' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.filter).not.toHaveProperty('until');
    await user.click(screen.getByText('All time'));
    await user.click(screen.getByText('Any confidence'));
    held.resolve();
    const dialog = await screen.findByRole('dialog', { name: 'Undo 4 merges?' });
    expect(dialog).toHaveTextContent('the last 30 days');
    await user.click(within(dialog).getByRole('button', { name: 'Undo 4 merges' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({
      filter: { ...sent[0]?.filter, until: '2026-10-08T11:22:33.987654Z' },
      scope_version: 'a'.repeat(64),
      reason: sent[0]?.reason,
    });
    expect(sent[0]).toMatchObject({
      dry_run: true,
      filter: { since: expect.any(String), max_confidence: 0.95 },
      reason: expect.stringContaining('last 30 days'),
    });
  });

  it('subtracts erased and pinned skips from the bulk confirmation', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.post('/v1/merges\\:bulk-undo', () =>
        HttpResponse.json({
          dryRun: true,
          until: '2026-11-01T00:00:00.123456Z',
          scopeVersion: 'a'.repeat(64),
          selected: 4,
          pinned: 1,
          erased: 2,
          removed: 0,
          separated: 0,
          members: [],
          preview: [],
        }),
      ),
    );
    const { user } = mountAt('/merges');
    await screen.findByText('github:priyar');
    await user.click(screen.getByRole('button', { name: 'Undo all of these' }));
    const dialog = await screen.findByRole('dialog', { name: 'Undo 1 merge?' });
    expect(within(dialog).getByRole('button', { name: 'Undo 1 merge' })).toBeEnabled();
    expect(within(dialog).getByText(/2 merges touch an erased member/)).toBeVisible();
  });

  it('lists what the matcher did, weakest first, and asks the API for exactly that', async () => {
    mountAt('/merges');
    expect(await screen.findByText('github:priyar')).toBeVisible();
    expect(await screen.findByText('slack:lars.n')).toBeVisible();

    await waitFor(() => expect(recorded.some((r) => r.path === '/v1/links')).toBe(true));
    const read = recorded.find((r) => r.path === '/v1/links');
    expect(read?.search.get('created_by')).toBe('system');
    expect(read?.search.get('order')).toBe('weakest');
    expect(read?.search.get('max_confidence')).toBe('0.95');
    expect(read?.search.get('since')).toBeTruthy();
  });

  it('undoes one from the audit, without a trip through the member page', async () => {
    const { user } = mountAt('/merges');
    const buttons = await screen.findAllByRole('button', { name: 'Undo this merge' });
    await user.click(buttons[0] as HTMLElement);

    await waitFor(() => expect(removals()).toHaveLength(1));
    expect(removals()[0]?.path).toBe('/v1/links/link-1');
    expect(await screen.findByText('Merge undone.')).toBeVisible();
  });
});

describe('history', () => {
  it('names the merge, the member and who did it, in words (F-members-12)', async () => {
    server.use(
      http.get('/v1/audit', () =>
        HttpResponse.json({
          total: 2,
          events: [
            {
              id: 'ev-1',
              action: 'link.added',
              actor: { type: 'user', id: 'user-1' },
              subjects: { linkId: 'link-9', a: 'id-a', b: 'id-b' },
              reason: 'Same person',
              createdAt: '2026-11-07T10:00:00Z',
              accounts: [
                {
                  identityId: 'id-a',
                  label: 'generic:id:app-102',
                  memberId: 'mem-7',
                  name: 'Priya Raman',
                },
                {
                  identityId: 'id-b',
                  label: 'generic:id:evt-002',
                  memberId: 'mem-7',
                  name: 'Priya Raman',
                },
              ],
            },
            {
              id: 'ev-2',
              action: 'report.created',
              actor: { type: 'system' },
              subjects: {},
              createdAt: '2026-11-07T09:00:00Z',
            },
          ],
        }),
      ),
    );
    mountAt('/history');
    expect(
      await screen.findByText(/You merged generic:id:app-102 and generic:id:evt-002/),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'Priya Raman' })).toHaveAttribute(
      'href',
      '/members/mem-7',
    );
    expect(screen.getByText(/Datum created a report/)).toBeVisible();
    expect(screen.queryByText(/report\.created/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Everything' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('names terminal authors and uses the shared split category', async () => {
    const kinds: (string | null)[] = [];
    server.use(
      http.get('/v1/audit', ({ request }) => {
        kinds.push(new URL(request.url).searchParams.get('kind'));
        return HttpResponse.json({
          total: 1,
          events: [
            {
              id: 'terminal-correction',
              action: 'profile.corrected',
              actor: { type: 'operator', id: 'Sam' },
              subjects: {},
              createdAt: '2026-11-08T10:00:00Z',
            },
          ],
        });
      }),
    );
    const { user } = mountAt('/history');
    expect(await screen.findByText(/Sam \(terminal\) corrected a profile/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Splits' }));
    await waitFor(() => expect(kinds).toContain('splits'));
  });

  it('offers an undo on a merge and nothing misleading on anything else', async () => {
    const { user } = mountAt('/history');
    expect(await screen.findByText(/The matcher merged two accounts/)).toBeVisible();

    // Undo asks why before it writes anything, as the profile does.
    await user.click(screen.getByRole('button', { name: 'Undo this merge…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Undo this merge' });
    expect(removals()).toHaveLength(0);
    const reason = within(dialog).getByRole('textbox');
    await user.clear(reason);
    await user.type(reason, 'Two different Adas');
    await user.click(within(dialog).getByRole('button', { name: 'Undo this merge' }));
    await waitFor(() => expect(removals()).toHaveLength(1));
    expect(removals()[0]?.path).toBe('/v1/links/link-1');
    expect(removals()[0]?.search.get('reason')).toBe('Two different Adas');
  });
});

/*
 * The pinned merges "Merge two members…" writes need admin to undo, and bulk
 * undo needs admin from its dry run on. History and the audit must explain a
 * refusal and make clear that the merge still stands.
 */
describe('a refused undo', () => {
  const refuse = () =>
    HttpResponse.json(
      { error: { code: 'FORBIDDEN', message: 'undoing a pinned merge needs admin' } },
      { status: 403 },
    );

  it('says so on History', async () => {
    server.use(http.delete('/v1/links/:id', refuse));
    const { user } = mountAt('/history');
    await user.click(await screen.findByRole('button', { name: 'Undo this merge…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Undo this merge' });
    await user.click(within(dialog).getByRole('button', { name: 'Undo this merge' }));
    expect(await screen.findByText(/the merge still stands/)).toBeVisible();
    expect(screen.getByText(/undoing a pinned merge needs admin/)).toBeVisible();
  });

  it('says so on the audit, for one and for the bulk count', async () => {
    server.use(http.delete('/v1/links/:id', refuse), http.post('/v1/merges\\:bulk-undo', refuse));
    const { user } = mountAt('/merges');
    const [first] = await screen.findAllByRole('button', { name: 'Undo this merge' });
    await user.click(first as HTMLElement);
    expect(await screen.findByText(/the merge still stands/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Undo all of these' }));
    expect(await screen.findByText('Could not count what would be undone.')).toBeVisible();
  });
});

it('keeps a submitted bulk undo busy and reports its outcome after the dialog closes', async () => {
  const held = deferredResponse();
  const requests: boolean[] = [];
  server.use(
    http.post('/v1/merges\\:bulk-undo', async ({ request }) => {
      const { dry_run } = (await request.json()) as { dry_run?: boolean };
      requests.push(!!dry_run);
      if (!dry_run) await held.promise;
      return HttpResponse.json({
        dryRun: !!dry_run,
        until: '2026-11-01T00:00:00.123456Z',
        scopeVersion: 'a'.repeat(64),
        selected: 4,
        pinned: 0,
        erased: 0,
        removed: 4,
        separated: 4,
        members: [],
        preview: [],
      });
    }),
  );
  const { user } = mountAt('/merges');
  await screen.findByText('github:priyar');
  await user.click(screen.getByRole('button', { name: 'Undo all of these' }));
  try {
    await user.click(await screen.findByRole('button', { name: 'Undo 4 merges' }));
    await waitFor(() => expect(requests).toEqual([true, false]));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    const button = screen.getByRole('button', { name: /Counting…|Undo all of these/ });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(requests).toEqual([true, false]);
  } finally {
    held.resolve();
  }
  expect(await screen.findByText('4 merges undone.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Undo all of these' })).toBeEnabled();
  expect(requests).toEqual([true, false]);
});

it('retries a lost bulk undo but requires a new count after a conflict', async () => {
  const held = deferredResponse();
  const writes: unknown[] = [];
  let reviews = 0;
  server.use(
    http.post('/v1/merges\\:bulk-undo', async ({ request }) => {
      const body = (await request.json()) as { dry_run?: boolean };
      if (body.dry_run) {
        if (++reviews === 2) await held.promise;
      } else {
        writes.push(body);
        if (writes.length === 1) return HttpResponse.error();
        if (writes.length === 2)
          return HttpResponse.json(
            { error: { code: 'CONFLICT', message: 'Preview again.' } },
            { status: 409 },
          );
      }
      return HttpResponse.json({
        dryRun: !!body.dry_run,
        selected: reviews + 1,
        pinned: 0,
        erased: 0,
        removed: 3,
        separated: 3,
        members: [],
        preview: [],
        until: `2026-12-01T00:00:00.00000${reviews}Z`,
        scopeVersion: String(reviews).repeat(64),
      });
    }),
  );
  const { user } = mountAt('/merges');
  await screen.findByText('github:priyar');
  const start = () => screen.getByRole('button', { name: 'Undo all of these' });
  await user.click(start());
  await user.click(await screen.findByRole('button', { name: 'Undo 2 merges' }));
  await screen.findByText(/Could not confirm the undo/);
  expect(screen.queryByText(/Nothing was undone/)).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Undo 2 merges' }));
  await screen.findByText(/merges have changed/i);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(writes[0]).toMatchObject({
    scope_version: '1'.repeat(64),
    filter: { until: '2026-12-01T00:00:00.000001Z' },
  });
  expect(writes[1]).toEqual(writes[0]);
  await user.click(start());
  expect(await screen.findByRole('button', { name: 'Counting…' })).toBeDisabled();
  expect(screen.queryByRole('dialog')).toBeNull();
  held.resolve();
  await user.click(await screen.findByRole('button', { name: 'Undo 3 merges' }));
  await waitFor(() =>
    expect(writes[2]).toMatchObject({
      scope_version: '2'.repeat(64),
      filter: { until: '2026-12-01T00:00:00.000002Z' },
    }),
  );
});
