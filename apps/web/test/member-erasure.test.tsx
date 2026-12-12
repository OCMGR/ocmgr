import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

const canonical = '00000000-0000-4000-8000-000000000001';
const requests: { path: string; body: Record<string, unknown> }[] = [];
let conflict = false;
let scopeVersion = 'a'.repeat(64);
let alreadyErased = false;
beforeEach(() => {
  reset();
  requests.length = 0;
  conflict = false;
  scopeVersion = 'a'.repeat(64);
  alreadyErased = false;
  server.use(
    http.post('/v1/members/:id/erase', async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      requests.push({ path: new URL(request.url).pathname, body });
      if (!body.confirm)
        return HttpResponse.json({
          status: 'preview',
          memberId: canonical,
          preview: {
            memberId: canonical,
            alreadyErased,
            ownIdentities: 1,
            twinIdentities: scopeVersion.startsWith('a') ? 0 : 1,
            tombstonedMembers: 0,
            historicalMembers: scopeVersion.startsWith('a') ? 1 : 2,
            scopeVersion,
          },
        });
      if (conflict)
        return HttpResponse.json(
          {
            error: {
              code: 'CONFLICT',
              message: 'The member’s erasure scope changed. Preview it again before confirming.',
            },
          },
          { status: 409 },
        );
      return HttpResponse.json({
        status: 'erased',
        memberId: canonical,
        erasure: {
          identities: 1,
          observations: 1,
          activityEvents: 0,
          auditId: '00000000-0000-4000-8000-000000000002',
          redactedAt: '2026-11-01T10:00:00Z',
        },
      });
    }),
  );
});
async function open() {
  const mounted = mountAt('/members/mem-1');
  await mounted.user.click(await screen.findByRole('button', { name: 'Member actions' }));
  await mounted.user.click(screen.getByRole('menuitemradio', { name: 'Erase personal data…' }));
  const dialog = await screen.findByRole('dialog', { name: 'Erase personal data' });
  await within(dialog).findByText(canonical);
  return { ...mounted, dialog };
}
it('previews first and requires the canonical ID plus request reference', async () => {
  const { user, dialog, router } = await open();
  const erase = within(dialog).getByRole('button', { name: 'Permanently erase personal data' });
  expect(requests).toEqual([{ path: '/v1/members/mem-1/erase', body: { confirm: false } }]);
  expect(erase).toBeDisabled();
  await user.type(within(dialog).getByLabelText('Type the member ID to confirm'), canonical);
  expect(erase).toBeDisabled();
  await user.type(
    within(dialog).getByLabelText('Request or ticket reference (no personal details)'),
    'synthetic-request',
  );
  await user.click(erase);
  await waitFor(() => expect(router.state.location.pathname).toBe('/members'));
  expect(requests[1]).toEqual({
    path: `/v1/members/${canonical}/erase`,
    body: { confirm: true, scope_version: 'a'.repeat(64), reason: 'synthetic-request' },
  });
});
it('says so when the erasure is already recorded, and still confirms its own scope', async () => {
  alreadyErased = true;
  const { user, dialog, router } = await open();
  await within(dialog).findByText(/already recorded/);
  await user.type(within(dialog).getByLabelText('Type the member ID to confirm'), canonical);
  await user.type(
    within(dialog).getByLabelText('Request or ticket reference (no personal details)'),
    'synthetic-request',
  );
  await user.click(within(dialog).getByRole('button', { name: 'Permanently erase personal data' }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/members'));
  expect(requests[1]?.body).toMatchObject({ confirm: true, scope_version: 'a'.repeat(64) });
});
it('requires a fresh review after a scope conflict', async () => {
  conflict = true;
  const { user, dialog } = await open();
  await user.type(within(dialog).getByLabelText('Type the member ID to confirm'), canonical);
  await user.type(
    within(dialog).getByLabelText('Request or ticket reference (no personal details)'),
    'synthetic-request',
  );
  await user.click(within(dialog).getByRole('button', { name: 'Permanently erase personal data' }));
  await within(dialog).findByRole('alert');
  expect(
    within(dialog).getByRole('button', { name: 'Permanently erase personal data' }),
  ).toBeDisabled();
  await user.click(within(dialog).getByRole('button', { name: 'Refresh preview' }));
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(within(dialog).getByLabelText('Type the member ID to confirm')).toHaveValue('');
});
it('cancel only closes the preview', async () => {
  const { user, dialog } = await open();
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  expect(requests.every((request) => request.body.confirm === false)).toBe(true);
});
it('hides erasure from non-owners', async () => {
  setAuth({ role: 'member' });
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Member actions' }));
  expect(screen.queryByRole('menuitemradio', { name: 'Erase personal data…' })).toBeNull();
  expect(requests).toHaveLength(0);
});

it('clears typed consent when a refreshed scope expands for the same member', async () => {
  const { user, dialog, queryClient } = await open();
  const id = within(dialog).getByLabelText('Type the member ID to confirm');
  const erase = within(dialog).getByRole('button', { name: 'Permanently erase personal data' });
  await user.type(id, canonical);
  await user.type(
    within(dialog).getByLabelText('Request or ticket reference (no personal details)'),
    'synthetic-request',
  );
  expect(erase).toBeEnabled();
  scopeVersion = 'b'.repeat(64);
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: ['member-erasure-preview'] });
  });
  await waitFor(() => expect(id).toHaveValue(''));
  expect(erase).toBeDisabled();
  expect(within(dialog).getByText(/1 duplicate source account/)).toBeInTheDocument();
  expect(requests.every((request) => request.body.confirm === false)).toBe(true);
  await user.type(id, canonical);
  await user.click(erase);
  await waitFor(() => expect(requests.some((request) => request.body.confirm === true)).toBe(true));
  expect(requests.find((request) => request.body.confirm === true)?.body.scope_version).toBe(
    'b'.repeat(64),
  );
});

/**
 * An erased member must not appear as a live profile or offer actions or
 * source account IDs.
 */
it('shows an erased member as erased, with nothing to add and no account id', async () => {
  const { MEMBER } = await import('./server.js');
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        name: undefined,
        handle: undefined,
        tags: [],
        segments: [],
        erasedAt: '2026-11-07T12:00:00.000Z',
      }),
    ),
  );
  const { user } = mountAt(`/members/${MEMBER.memberId}`);
  expect(await screen.findByTestId('member-erased')).toHaveTextContent(
    'Personal data erased 7 Nov 2026',
  );
  expect(screen.getAllByText('Erased member').length).toBeGreaterThan(0);
  for (const action of ['Add note', 'Send to…', 'Notify me about this person', '+ tag'])
    expect(screen.queryByRole('button', { name: action })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Member actions' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Copy id' })).toBeVisible();
  const clipboard = vi
    .spyOn(navigator, 'clipboard', 'get')
    .mockReturnValue(undefined as unknown as Clipboard);
  try {
    await user.click(screen.getByRole('button', { name: 'Copy id' }));
    expect(await screen.findByText("Couldn't copy the id.")).toBeVisible();
  } finally {
    clipboard.mockRestore();
  }
  for (const identity of MEMBER.identities)
    expect(screen.queryByText(identity.externalId)).toBeNull();
  expect(screen.getByText(/accounts kept, with names, addresses/)).toBeVisible();
});
