import { SourceKind } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { describe, expect, it, vi } from 'vitest';
import { assertPersonalSelectionAllowed, withPseudonymousSelection } from '../src/agent-privacy.js';
import { updateConnection } from '../src/connections.js';
import { classifyError } from '../src/errors.js';
import { listInbound } from '../src/inbound.js';
import { listMemberIds, listMembers } from '../src/members-list.js';
import { communityPulse } from '../src/pulse.js';
import {
  activityDaily,
  activityTotals,
  listActivity,
  listBusyThreads,
  listMemberReviewItems,
  searchMemberIds,
  searchMembers,
} from '../src/query.js';
import { loadReviewQueue } from '../src/review-export.js';
import { listDeliveries } from '../src/routing/queries.js';
import { createRoutingRule, listRoutingRules } from '../src/routing/rules.js';
import { segmentPredicate } from '../src/segment-filter.js';
import { linkFilter, listAudit } from '../src/unmerge.js';

const databaseAccess = vi.fn(() => {
  throw new Error('Enum validation must precede database access');
});
const tx = new Proxy(
  { workspaceId: '00000000-0000-4000-8000-000000000001' },
  {
    get(target, key) {
      return key === 'workspaceId' ? target.workspaceId : databaseAccess();
    },
  },
) as TenantTx;

it('keeps overlapping pseudonymous selections restricted until both finish', async () => {
  let finishFirst!: () => void;
  let finishSecond!: () => void;
  const first = withPseudonymousSelection(
    tx,
    () =>
      new Promise<void>((resolve) => {
        finishFirst = resolve;
      }),
  );
  const second = withPseudonymousSelection(
    tx,
    () =>
      new Promise<void>((resolve) => {
        finishSecond = resolve;
      }),
  );
  finishFirst();
  await first;
  expect(() => assertPersonalSelectionAllowed(tx, 'contact.name')).toThrow();
  finishSecond();
  await second;
  expect(() => assertPersonalSelectionAllowed(tx, 'contact.name')).not.toThrow();
});

// Agent-supplied conditions are refused at the tool boundary (checkAgentPrivacyInput).
// Saved definitions a person wrote still compile, so inline segment refreshes keep working.
it('refuses personal text search and name sorting in agent transactions', async () => {
  for (const field of ['contact.name', 'contact.handle', 'contact.search'] as const) {
    const definition = { filter: { not: { field, op: 'contains' as const, value: 'Ada' } } };
    await expect(
      withPseudonymousSelection(tx, () => segmentPredicate(tx, definition)),
    ).resolves.toBeDefined();
  }
  databaseAccess.mockClear();
  await expect(
    withPseudonymousSelection(tx, () => listMembers(tx, { query: 'Ada' })),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    withPseudonymousSelection(tx, () => searchMembers(tx, { query: 'Ada' })),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    withPseudonymousSelection(tx, () => listMembers(tx, { sort: 'name' })),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(databaseAccess).not.toHaveBeenCalled();
});

describe('Postgres enum input boundaries', () => {
  it.each(['foo', 'pushapi', '', 'GitHub'])('rejects source %j before a query', async (source) => {
    const options = { source } as never;
    const reads = [
      () => listMembers(tx, options),
      () => listMemberIds(tx, options),
      () => searchMembers(tx, options),
      () => searchMemberIds(tx, options),
      () => listActivity(tx, options),
      () => listBusyThreads(tx, options),
      () => activityDaily(tx, options),
      () => activityTotals(tx, options),
      () => communityPulse(tx, source),
      () => listRoutingRules(tx, options),
      () => createRoutingRule(tx, options),
    ];
    for (const read of reads) {
      databaseAccess.mockClear();
      const error = await Promise.resolve()
        .then(async () => read())
        .catch((error: unknown) => error);
      expect(classifyError(error).code).toBe('USAGE');
      for (const accepted of SourceKind.options)
        expect((error as Error).message).toContain(accepted);
      expect(databaseAccess).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['review queue', () => loadReviewQueue(tx, { status: 'foo' } as never), 'open'],
    ['member review', () => listMemberReviewItems(tx, 'unused', { status: 'foo' }), 'skipped'],
    ['deliveries', () => listDeliveries(tx, { status: 'foo' } as never), 'held'],
    ['inbound', () => listInbound(tx, { status: 'foo' } as never), 'received'],
    ['audit actor', () => listAudit(tx, { actorType: 'foo', action: 'unknown' }), 'operator'],
    ['link actor', () => linkFilter(tx, { createdBy: 'foo', memberId: 'unused' }), 'import'],
    [
      'connection disconnect',
      () => updateConnection(tx, { status: 'disconnected' } as never),
      'paused',
    ],
    ['connection status', () => updateConnection(tx, { status: 'foo' } as never), 'paused'],
  ] as const)('rejects invalid %s before database access', async (_name, read, accepted) => {
    databaseAccess.mockClear();
    const error = await Promise.resolve()
      .then(async () => read())
      .catch((error: unknown) => error);
    expect(classifyError(error).code).toBe('USAGE');
    expect((error as Error).message).toContain(accepted);
    expect(databaseAccess).not.toHaveBeenCalled();
  });
});
