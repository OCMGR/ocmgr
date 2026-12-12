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
