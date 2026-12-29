import { screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { AuditRow } from '../src/api/client.js';
import { HttpResponse, http, server } from './failing.js';
import { mountAt } from './render.js';

it.each(['web', 'rest', 'cli', 'mcp'] as const)(
  'shows who revealed both members and the %s surface in History',
  async (surface) => {
    const memberIds = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ];
    const receipt: AuditRow = {
      id: '33333333-3333-4333-8333-333333333333',
      action: 'member.emails_revealed',
      actor: {
        type: 'user',
        id: 'reviewer-123',
        ...(surface === 'mcp' ? { clientName: 'Test portal' } : {}),
      },
      subjects: { memberIds },
      surface,
      createdAt: '2026-10-20T10:00:00Z',
    };
    server.use(http.get('/v1/audit', () => HttpResponse.json({ total: 1, events: [receipt] })));

    mountAt('/history');

    expect(await screen.findByText(/revealed email addresses/)).toBeVisible();
    expect.soft(screen.queryByText(/reviewer-123/)).toBeVisible();
    if (surface === 'mcp')
      expect(screen.getByText(/reviewer-123, via Test portal, revealed/)).toBeVisible();
    expect.soft(screen.queryByText(surface, { exact: true })).toBeVisible();
    for (const id of memberIds) {
      expect
        .soft(screen.queryByRole('link', { name: id.slice(0, 8) }))
        .toHaveAttribute('href', `/members/${id}`);
    }
    expect(screen.queryByRole('button', { name: 'Undo this merge' })).not.toBeInTheDocument();
  },
);

it('names the member and the tag a row is about', async () => {
  const memberId = '44444444-4444-4444-8444-444444444444';
  const row: AuditRow = {
    id: '55555555-5555-4555-8555-555555555555',
    action: 'tag.added',
    actor: { type: 'user', id: 'reviewer-123' },
    subjects: { memberId, name: 'champion' },
    members: [{ memberId, name: 'Ada Lovelace' }],
    createdAt: '2026-10-20T10:00:00Z',
  };
  server.use(http.get('/v1/audit', () => HttpResponse.json({ total: 1, events: [row] })));
  mountAt('/history');
  expect(await screen.findByText(/tagged a member “champion”/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Ada Lovelace' })).toHaveAttribute(
    'href',
    `/members/${memberId}`,
  );
});

it('offers Undo only on a merge that still stands, and names the member a split moved', async () => {
  const account = (label: string, memberId: string, name: string) => ({
    identityId: label,
    label,
    memberId,
    name,
  });
  const row = (id: string, rest: Partial<AuditRow>): AuditRow => ({
    id,
    action: 'link.added',
    actor: { type: 'user', id: 'reviewer-123' },
    subjects: { linkId: id },
    createdAt: '2026-10-20T10:00:00Z',
    ...rest,
  });
  const pair = [
    account('slack:ada', 'mem-ada', 'Ada Lovelace'),
    account('github:ada', 'mem-ada', 'Ada Lovelace'),
  ];
  server.use(
    http.get('/v1/audit', () =>
      HttpResponse.json({
        total: 3,
        events: [
          row('split', {
            action: 'identity.split',
            subjects: { from: 'mem-ada', to: 'mem-grace', identityId: 'i1' },
            movedTo: { memberId: 'mem-grace', name: 'Grace Hopper' },
            // Somebody has since merged the account into another member.
            accounts: [account('github:grace', 'mem-joan', 'Joan Clarke')],
            members: [
              { memberId: 'mem-ada', name: 'Ada Lovelace' },
              { memberId: 'mem-grace', name: 'Grace Hopper' },
              { memberId: 'mem-joan', name: 'Joan Clarke' },
            ],
          }),
          row('undone', { undone: true, accounts: pair }),
          row('standing', { accounts: pair }),
        ],
      }),
    ),
  );
  mountAt('/history');
  expect(await screen.findByText(/split an account out: github:grace/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Grace Hopper' })).toHaveAttribute(
    'href',
    '/members/mem-grace',
  );
  expect(screen.queryByText('Joan Clarke')).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Undo this merge…' })).toHaveLength(1);
  expect(screen.getAllByText('already undone')).toHaveLength(1);
  // A phone hides that column, so its own line says so.
  expect(screen.getByText(/· already undone/)).toBeInTheDocument();
});
