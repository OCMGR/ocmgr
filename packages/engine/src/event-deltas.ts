import { isDeepStrictEqual } from 'node:util';
import type { MemberUpdateDeltas } from '@ocmgr/events';

/** Union details when a page or merge announces several changes to one member. */
export function addMemberDeltas(
  into: Map<string, MemberUpdateDeltas>,
  memberId: string,
  delta: MemberUpdateDeltas,
): void {
  const current = into.get(memberId) ?? {};
  for (const key of [
    'tags_added',
    'tags_removed',
    'tag_ids_added',
    'tag_ids_removed',
    'profile_fields',
    'custom_fields',
  ] as const) {
    if (delta[key]?.length) current[key] = [...new Set([...(current[key] ?? []), ...delta[key]])];
  }
  for (const key of ['segments_entered', 'segments_left'] as const) {
    if (delta[key]?.length)
      current[key] = [
        ...new Map([...(current[key] ?? []), ...delta[key]].map((s) => [s.segment_id, s])).values(),
      ];
  }
  into.set(memberId, current);
}

// GitHub REST and GraphQL can represent the same numeric avatar with or
// without its optional "u" fingerprint. Two different supplied fingerprints
// still count as a change, as do account, version and other URL differences.
function sameGithubAvatar(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const account = /^https:\/\/avatars\.githubusercontent\.com\/u\/\d+(?:[?#]|$)/;
  if (!account.test(a) || !account.test(b)) return false;
  const left = new URL(a);
  const right = new URL(b);
  if (left.searchParams.has('u') === right.searchParams.has('u')) return false;
  for (const url of [left, right]) {
    url.searchParams.delete('u');
    url.searchParams.sort();
  }
  return left.href === right.href;
}

/** Compare existing snapshots in memory; never retain either value in the delta. */
export function changedProfileFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(
      (key) =>
        !isDeepStrictEqual(before[key], after[key]) &&
        !(key === 'avatar_url' && sameGithubAvatar(before[key], after[key])),
    )
    .sort();
}

export function tagDeltas(tag: { id: string; name: string }, remove: boolean): MemberUpdateDeltas {
  return remove
    ? { tags_removed: [tag.name], tag_ids_removed: [tag.id] }
    : { tags_added: [tag.name], tag_ids_added: [tag.id] };
}
