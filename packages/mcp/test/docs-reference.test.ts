import { OrganisationSetPreviewInput } from '@ocmgr/engine';
/**
 * The docs site's tool reference (ocmgr.com/docs/reference) is generated from
 * this registry into `docs/reference/tools.json`. Every part a page renders is
 * compared, schemas, CLI flags and scopes included: a changed parameter would
 * otherwise publish a reference that is wrong about the one thing a reference
 * is for. Runs in the unit project, with no database and no build.
 *
 * Regenerate with `pnpm exec tsx scripts/generate-docs-reference.ts`.
 */

import { readFileSync } from 'node:fs';
import { SEGMENT_FIELDS } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { ACCESS_NOTES, docsReference, referenceScope } from '../../../scripts/docs-reference.js';
import { ExportMembersInput, SearchMembersInput } from '../src/schemas/members.js';
import { TOOLS } from '../src/tools/index.js';

const committed = readFileSync(
  new URL('../../../docs/reference/tools.json', import.meta.url),
  'utf8',
);

describe('docs tool reference', () => {
  it('is exactly what the registry generates', async () => {
    expect(
      committed === (await docsReference()),
      'run `pnpm exec tsx scripts/generate-docs-reference.ts` and commit docs/reference/tools.json',
    ).toBe(true);
  }, 60_000);

  it('lists every adminOnly tool as admin even with a weaker REST binding', () => {
    const entries: { name: string; scope: string }[] = JSON.parse(committed);
    const scopes = new Map(entries.map(({ name, scope }) => [name, scope]));
    for (const tool of TOOLS) {
      if (!tool.adminOnly) continue;
      expect(scopes.get(tool.name), tool.name).toBe('admin');
      expect(referenceScope(tool, tool.write ? 'write' : 'read'), tool.name).toBe('admin');
    }
  });

  it('describes last seen as profile/activity timestamps, excluding presence-only visits', () => {
    const descriptions = [
      SearchMembersInput.shape.filters.unwrap().shape.seen_since.description,
      ExportMembersInput.shape.filter.unwrap().shape.seen_since.description,
      TOOLS.find((tool) => tool.name === 'search_members')?.description,
      SEGMENT_FIELDS.find((field) => field.id === 'contact.last_seen')?.description,
    ];
    for (const description of descriptions) {
      expect(description).toContain('profile');
      expect(description).toContain('activity');
      expect(description).toContain('excludes presence');
      expect(description).toContain('contact.last_visited');
    }
  });

  it('only carries access notes for tools that exist', () => {
    const names = new Set(TOOLS.map((tool) => tool.name));
    expect(Object.keys(ACCESS_NOTES).filter((name) => !names.has(name))).toEqual([]);
  });
});

it('describes organisation filter fields and keeps mentions omitted for text detection', () => {
  const tool = TOOLS.find((tool) => tool.name === 'preview_organisation_set');
  expect(tool?.description).toContain('filter fields');
  const description = OrganisationSetPreviewInput.shape.filter.description;
  expect(description).toContain('organisation.members');
  expect(description).toContain('organisation.activity_90d');
  expect(description).toContain('within_last');
  expect(
    TOOLS.find((tool) => tool.name === 'add_note')?.input.parse({
      targetType: 'member',
      targetId: '00000000-0000-4000-8000-000000000001',
      body: '@Ada hello',
      requestId: 'test',
    }),
  ).not.toHaveProperty('mentions');
});
