import { CsvUploadBatch } from '@ocmgr/engine';
import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import {
  AddToSegmentInput,
  ExportMembersInput,
  SearchMembersInput,
  SplitIdentityInput,
  TagMembersInput,
  UnmergeLinkInput,
} from '../src/schemas.js';
import { export_members } from '../src/tools/members.js';
import { memberListOptions, organisationListOptions } from '../src/tools/shared.js';

const id = '00000000-0000-4000-8000-000000000001';
describe('members-admin public contracts', () => {
  it.each(['csv', 'json'] as const)(
    'requires write scope before reading a %s member export',
    async (format) => {
      const run = vi.fn(() => {
        throw new Error('export must not read');
      });
      await expect(
        export_members.handler({ writeEnabled: false, run } as unknown as ToolContext, { format }),
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('write scope'),
      });
      expect(run).not.toHaveBeenCalled();
    },
  );
  it('defaults search and export to community and makes everyone explicit', () => {
    expect(memberListOptions(SearchMembersInput.parse({}))).toMatchObject({ team: false });
    expect(memberListOptions({ filters: ExportMembersInput.parse({}).filter })).toMatchObject({
      team: false,
    });
    expect(
      memberListOptions(SearchMembersInput.parse({ filters: { team: 'all' } })),
    ).not.toHaveProperty('team');
    expect(memberListOptions(SearchMembersInput.parse({ filters: { team: true } }))).toMatchObject({
      team: true,
    });
    expect(organisationListOptions({})).toMatchObject({
      team: false,
      minMembers: 2,
      corporateOnly: true,
    });
    expect(
      organisationListOptions({ filters: { min_members: 0, corporate_only: false } }),
    ).toMatchObject({ minMembers: 0, corporateOnly: false });
  });
  it('accepts one bulk selector and dry runs, with the 10,000 cap', () => {
    for (const [schema, required] of [
      [TagMembersInput, { tag: 'speaker' }],
      [AddToSegmentInput, { segment: 'speakers' }],
    ] as const) {
      for (const selector of [
        { all: true },
        { filter: { query: 'Ada', team: 'all' } },
        { member_ids: Array(10_000).fill(id) },
      ])
        expect(schema.safeParse({ ...required, ...selector, dry_run: true }).success).toBe(true);
      expect(schema.safeParse({ ...required, all: true, member_ids: [id] }).success).toBe(false);
      expect(schema.safeParse({ ...required, member_ids: Array(10_001).fill(id) }).success).toBe(
        false,
      );
      expect(schema.safeParse(required).success).toBe(false);
    }
  });
  it('requires an undo reason and publishes split/CSV dry runs', () => {
    for (const reason of [undefined, '', '  '])
      expect(UnmergeLinkInput.safeParse({ link_id: id, reason }).success).toBe(false);
    expect(UnmergeLinkInput.parse({ link_id: id, reason: ' wrong pair ' }).reason).toBe(
      'wrong pair',
    );
    expect(
      SplitIdentityInput.parse({ member_id: id, identity_id: id, dry_run: true }).dry_run,
    ).toBe(true);
    expect(
      CsvUploadBatch.parse({
        id,
        batchId: 'a'.repeat(64),
        observedAt: '2026-01-01T00:00:00Z',
        file: 'a.csv',
        headers: ['email'],
        rows: [['a@example.test']],
        dry_run: true,
      }).dry_run,
    ).toBe(true);
  });
});
