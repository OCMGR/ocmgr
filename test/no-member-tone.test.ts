/** ADR 0038's non-goal is a source constraint, not only a UI convention. */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SEGMENT_FIELDS } from '../packages/core/src/segment-filter.js';
import {
  ExportMembersOutput,
  GetMemberOutput,
  SearchMembersOutput,
} from '../packages/mcp/src/schemas/members.js';
import { IdentityView } from '../packages/mcp/src/schemas/shared.js';
import { ROOT, read } from './workspace.js';

it('keeps tone out of member schemas, segment vocabulary and member export writers', () => {
  const members = read('packages/mcp/src/schemas/members.ts');
  const sections = members.split(/(?=export const \w+)/);
  const names = [
    'SearchMembersInput',
    'MemberRow',
    'SearchMembersOutput',
    'GetMemberInput',
    'GetMemberOutput',
    'ExportMembersInput',
    'ExportMembersOutput',
  ];
  for (const name of names) {
    const section = sections.find((s) => s.startsWith(`export const ${name} `));
    expect(section, name).toBeDefined();
    expect(/\btone\b/i.test(section ?? ''), name).toBe(false);
  }
  const tables = read('packages/db/src/schema/tables.ts');
  for (const name of ['members', 'memberProfiles']) {
    const block = tables.split(`export const ${name} =`)[1]?.split('export const ')[0];
    expect(block, name).toBeDefined();
    expect(/\btone\b/i.test(block ?? ''), name).toBe(false);
  }
  const shared = read('packages/mcp/src/schemas/shared.ts');
  const summary = shared.split('export const MemberSummary =')[1]?.split('export const ')[0];
  expect(summary).toBeDefined();
  expect(/\btone\b/i.test(summary ?? '')).toBe(false);
  for (const path of ['packages/engine/src/exports.ts', 'packages/core/src/segment-filter.ts']) {
    expect(/\btone\b/i.test(read(path)), path).toBe(false);
  }
  // Member detail may show an activity timeline, but it cannot gain a person-level tone control.
  for (const path of [
    'apps/web/src/screens/Members.tsx',
    'apps/web/src/screens/SegmentMembers.tsx',
    'apps/web/src/screens/Organisation.tsx',
    ...readdirSync(join(ROOT, 'apps/web/src/screens/member'))
      .filter((name) => /\.tsx?$/.test(name))
      .map((name) => `apps/web/src/screens/member/${name}`),
  ]) {
    // The toast's visual tone is unrelated to a person's conversation labels.
    expect(/\btone\b/i.test(read(path).replace(/tone: 'error'/g, '')), path).toBe(false);
  }
});

// Nested Zod definitions must obey the tone constraint too, so moving a field
// into IdentityView cannot evade the contract.
function hasToneToken(key: string) {
  // Match identifier words, not an accidental cross-word substring such as
  // pointsToNextLevel -> pointstone... after lowercasing.
  return key
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .some((word) => word.toLowerCase() === 'tone');
}

function walkSchema(value: unknown, path = '', seen = new Set<object>()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if ('_zod' in value) {
    walkSchema((value as { _zod: { def: unknown } })._zod.def, path, seen);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    expect(hasToneToken(key), `${path}.${key}`).toBe(false);
    walkSchema(child, `${path}.${key}`, seen);
  }
}

it('walks runtime member and identity output schemas and the segment field vocabulary', () => {
  for (const schema of [SearchMembersOutput, GetMemberOutput, ExportMembersOutput, IdentityView]) {
    walkSchema(schema);
  }
  for (const field of SEGMENT_FIELDS) expect(hasToneToken(field.id), field.id).toBe(false);
});

it.each(['tone', 'TONE', 'memberTone', 'toneScore', 'member_tone', 'member.tone', 'TONELabel'])(
  'rejects person-level tone identifier %s even inside nested output schemas',
  (key) => {
    expect(hasToneToken(key)).toBe(true);
    expect(() =>
      walkSchema(
        GetMemberOutput.extend({
          accounts: IdentityView.extend({ [key]: IdentityView.shape.externalId }).array(),
        }),
      ),
    ).toThrow();
  },
);

it.each(['pointsToNextLevel', 'milestone', 'totalPoints', 'observedAt'])(
  'allows unrelated member identifier %s',
  (key) => {
    expect(hasToneToken(key)).toBe(false);
    expect(() =>
      walkSchema(
        GetMemberOutput.extend({
          account: IdentityView.extend({ [key]: IdentityView.shape.externalId }).optional(),
        }),
      ),
    ).not.toThrow();
  },
);
