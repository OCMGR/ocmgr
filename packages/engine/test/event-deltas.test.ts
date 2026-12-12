import type { MemberUpdateDeltas } from '@ocmgr/events';
import { describe, expect, it } from 'vitest';
import { addMemberDeltas, changedProfileFields, tagDeltas } from '../src/event-deltas.js';

describe('member delta builders', () => {
  it('unions coalesced changes without confusing additions with removals', () => {
    const deltas = new Map<string, MemberUpdateDeltas>();
    const tag = { id: 't', name: 'Champion' };
    addMemberDeltas(deltas, 'm', tagDeltas(tag, false));
    addMemberDeltas(deltas, 'm', tagDeltas(tag, false));
    addMemberDeltas(deltas, 'm', tagDeltas(tag, true));
    const details = {
      segments_entered: [{ segment_id: 's', segment_name: 'Champions' }],
      custom_fields: ['language'],
      profile_fields: ['title'],
    };
    addMemberDeltas(deltas, 'm', details);
    addMemberDeltas(deltas, 'm', details);
    expect(deltas.get('m')).toEqual({
      ...details,
      tags_added: ['Champion'],
      tags_removed: ['Champion'],
      tag_ids_added: ['t'],
      tag_ids_removed: ['t'],
    });
    expect(deltas.has('another')).toBe(false);
  });
  it('ignores the optional GitHub avatar fingerprint while retaining other changes', () => {
    const avatar = 'https://avatars.githubusercontent.com/u/81847?v=4';
    const compare = (a: string, b: string) =>
      changedProfileFields({ avatar_url: a }, { avatar_url: b });
    const bare = avatar.split('?')[0] ?? '';
    expect(compare(bare, `${bare}?u=abc`)).toEqual([]);
    expect(compare(`${bare}?u=abc`, bare)).toEqual([]);
    expect(compare(`${bare}/extra`, `${bare}/extra?u=abc`)).toEqual(['avatar_url']);
    expect(compare(avatar, `${avatar}&u=abc`)).toEqual([]);
    expect(compare(`${avatar}&u=abc`, avatar)).toEqual([]);
    expect(compare(`${avatar}&u=abc`, `${avatar}&u=def`)).toEqual(['avatar_url']);
    expect(compare(avatar, `${avatar.replace('81847', '81848')}&u=abc`)).toEqual(['avatar_url']);
    expect(compare(avatar, `${avatar.replace('v=4', 'v=5')}&u=abc`)).toEqual(['avatar_url']);
    expect(compare('https://example.org/a', 'https://example.org/a?u=abc')).toEqual(['avatar_url']);
  });
  it('returns only keys for changed, added and removed golden-record values', () => {
    expect(
      changedProfileFields(
        { title: 'Engineer', company: 'Acme', xref: ['a'], email: 'old@example.test' },
        { title: 'Director', company: 'Acme', xref: ['a'], location: 'London' },
      ),
    ).toEqual(['email', 'location', 'title']);
  });
});
