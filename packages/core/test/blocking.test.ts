import { describe, expect, it } from 'vitest';
import {
  avatarBands,
  BLOCKING_CAPS,
  blockingKeys,
  candidatePairs,
  claimKeyValue,
  keyId,
  MAX_KEY_BYTES,
  selfRefs,
  ssoSubject,
} from '../src/blocking.js';
import { scorePair } from '../src/score.js';
import type { Identity, IdentityKey, NegativeAssertion } from '../src/types.js';
import { ident } from './helpers.js';

const kinds = (keys: IdentityKey[]) => keys.map((k) => `${k.kind}=${k.value}`);

describe('blockingKeys', () => {
  it('treats native and historical Common Room LinkedIn profile claims alike', () => {
    const native = ident('a', 'discourse', [['xref', 'linkedin:adal']]);
    const old = ident('b', 'generic', [['xref', 'linkedin:in/AdaL']]);
    expect(kinds(blockingKeys(old))).toEqual(kinds(blockingKeys(native)));
    expect(kinds(blockingKeys(native))).toContain('url=claim:linkedin:adal');
    const current = ident('b', 'generic', [['xref', 'linkedin:AdaL']]);
    expect(scorePair(native, old)).toEqual(scorePair(native, current));
  });

  it('derives every key kind from a rich identity', () => {
    const id = ident('slack-1', 'slack', [
      ['name', 'Jane Q. Doe'],
      ['handle', '@jane_doe99'],
      ['email', 'Jane.Doe+slack@Acme.com', { verified: true }],
      ['avatar_hash', '0123456789abcdef'],
      ['url', 'https://github.com/JaneDoe'],
      ['url', 'https://janedoe.dev/'],
      ['profile_url', 'https://acme.slack.com/team/U1'],
    ]);
    const keys = kinds(blockingKeys(id));
    expect(keys).toEqual(
      expect.arrayContaining([
        'email=jane.doe@acme.com',
        'email_local=jane.doe',
        'handle_stem=janedoe',
        'name_key=doe jane q',
        'name_phon=Tj',
        'domain_name=acme.com:jane',
        'url=github:janedoe',
        'url=site:janedoe.dev',
        'url=site:acme.slack.com/team/U1',
        'avatar_band=0:0123',
        'avatar_band=1:4567',
        'avatar_band=2:89ab',
        'avatar_band=3:cdef',
      ]),
    );
    // 13 distinct signals; the three `url` claims each carry a claim twin.
    expect(keys).toHaveLength(16);
  });

  it('skips role mailboxes, short/numeric locals, freemail domains and non-photo avatars', () => {
    const id = ident('x', 'discourse', [
      ['email', 'info@acme.com'],
      ['email', '12345@gmail.com'],
      ['email', 'jo@gmail.com'],
      ['name', 'Jo'],
      ['handle', 'jo'],
      ['avatar_hash', '0123456789abcdef'],
      ['avatar_kind', 'identicon'],
    ]);
    const keys = kinds(blockingKeys(id));
    expect(keys).toEqual(['email=12345@gmail.com', 'email=jo@gmail.com']);
  });

  it('turns a GitHub noreply commit email into a url key for the login', () => {
    const id = ident('gh-c', 'github', [['commit_email', '123+Jane-Doe@users.noreply.github.com']]);
    // GitHub minted the address for that account, so it is a claim, not a
    // mention: it emits the claim twin as well.
    expect(kinds(blockingKeys(id))).toEqual(['url=claim:github:jane-doe', 'url=github:jane-doe']);
  });

  it('excludes oversized corporate domains from domain_name', () => {
    const id = ident('x', 'slack', [
      ['email', 'jane@bigco.com'],
      ['name', 'Jane Doe'],
    ]);
    expect(kinds(blockingKeys(id))).toContain('domain_name=bigco.com:jane');
    expect(kinds(blockingKeys(id, { excludedDomains: new Set(['bigco.com']) }))).not.toContain(
      'domain_name=bigco.com:jane',
    );
  });

  it('yields nothing for empty, whitespace and symbol-only values', () => {
    const id = ident('x', 'slack', [
      ['name', ''],
      ['name', '   '],
      ['name', '🚀🚀'],
      ['handle', ''],
      ['handle', '@'],
      ['email', ''],
      ['email', 'not-an-email'],
      ['url', ''],
      ['url', 'not a url'],
      ['xref', '  '],
      ['avatar_hash', ''],
      ['avatar_hash', 'zz'],
    ]);
    expect(blockingKeys(id)).toEqual([]);
  });

  it('keys unicode names through transliteration and survives very long values', () => {
    const id = ident('x', 'slack', [
      ['name', 'José Núñez-Ødegård'],
      ['handle', '@Ｊａｎｅ_Ｄｏｅ'],
    ]);
    expect(kinds(blockingKeys(id))).toEqual([
      'handle_stem=janedoe',
      'name_key=jose nunez odegard',
      'name_phon=OTKRTj',
    ]);
    const long = ident('y', 'slack', [
      ['name', `${'a'.repeat(5_000)} ${'b'.repeat(5_000)}`],
      ['handle', 'h'.repeat(10_000)],
      ['email', `${'l'.repeat(2_000)}@example.com`],
    ]);
    // Values past MAX_KEY_BYTES would fail their page at the index. The
    // phonetic key is short whatever the name; nothing else here fits.
    const keys = blockingKeys(long);
    expect(keys.map((k) => k.kind)).toEqual(['name_phon']);
    expect(keys.every((k) => new TextEncoder().encode(k.value).length <= MAX_KEY_BYTES)).toBe(true);
  });

  it('dedupes and is deterministic', () => {
    const id = ident('x', 'slack', [
      ['name', 'Jane Doe'],
      ['name', 'Doe, Jane'],
    ]);
    const a = blockingKeys(id);
    const b = blockingKeys(id);
    expect(a).toEqual(b);
    expect(a.filter((k) => k.kind === 'name_key')).toHaveLength(1);
  });
});

describe('avatarBands', () => {
  it('splits a 64-bit hash into four positional 16-bit bands', () => {
    expect(avatarBands('0123456789ABCDEF')).toEqual(['0:0123', '1:4567', '2:89ab', '3:cdef']);
    expect(avatarBands('zz')).toEqual([]);
  });
  it('guarantees a shared band within hamming 3', () => {
    const a = 'ffffffffffffffff';
    const b = 'fffffffffffffff8'; // 3 bits differ in the last band
    const shared = avatarBands(a).filter((x) => avatarBands(b).includes(x));
    expect(shared.length).toBeGreaterThan(0);
  });
});

describe('mentions', () => {
  it('block like a profile ref but are never a self ref', () => {
    // A mention has to reach the scorer as a candidate, which is the `url` key,
    // and must never be something the identity can be said to *be*.
    const mention = ident('a', 'slack', [['xref_mention', 'github:janedoe']]);
    expect(blockingKeys(mention)).toEqual([
      { identityId: 'a', kind: 'url', value: 'github:janedoe' },
    ]);
    expect([...selfRefs(mention)]).toEqual([]);
  });

  /**
   * An `sso-v2:` xref is the one ref in `selfRefs` that is not a page:
   * it is the subject an identity provider asserted about the account, so the
   * account *is* it. A mention of one is still not a claim, and a uid short
   * enough to be a per-forum row number is not a subject.
   */
  it('publishes an sso subject as a self ref, under a length cut', () => {
    const forum = ident('a', 'discourse', [
      ['xref', 'sso-v2:discourse_connect:EMP-4471'],
      ['xref', 'sso-v2:okta:7'],
      ['xref_mention', 'sso-v2:okta:emp-9999'],
      ['profile_url', 'https://forum.example.org/u/ada'],
    ]);
    expect([...selfRefs(forum)].sort()).toEqual([
      'site:forum.example.org/u/ada',
      'sso-v2:discourse_connect:EMP-4471',
    ]);
    expect(ssoSubject('sso-v2:discourse_connect:EMP-4471')).toBe(
      'sso-v2:discourse_connect:EMP-4471',
    );
    expect(ssoSubject('sso-v2:okta:7')).toBeNull();
    expect(ssoSubject('sso-v2:okta:%20%20%20')).toBeNull();
    expect(blockingKeys(ident('blank', 'discourse', [['xref', 'sso-v2:okta:%20%20%20']]))).toEqual(
      [],
    );
    expect(ssoSubject('sso-v2::emp-4471')).toBeNull();
    expect(ssoSubject('github:9876543')).toBeNull();
  });

  it('emits no claim twin, so a claim carries one more key than a mention', () => {
    const claim = ident('a', 'slack', [['xref', 'github:janedoe']]);
    expect(kinds(blockingKeys(claim))).toEqual(['url=claim:github:janedoe', 'url=github:janedoe']);
    const mention = ident('b', 'slack', [['xref_mention', 'github:janedoe']]);
    expect(kinds(blockingKeys(mention))).toEqual(['url=github:janedoe']);
  });

  /**
   * `urlKey` produces `github:`/`site:`-shaped values from a closed set of
   * platforms, but an `xref` observation is whatever the connector wrote. One
   * already carrying the prefix would otherwise mint `claim:claim:<ref>` and,
   * worse, land its *plain* value on the twin of somebody else's ref, where it
   * would raise their `ambiguous_target_n` and suppress a link the rule exists
   * to make. It still blocks on its own value; it just cannot vote in a count
   * that is not about it.
   */
  it('will not let a ref that already says claim: vote in another ref\u2019s count', () => {
    const owner = ident('b', 'github', [['xref', 'github:janedoe']]);
    for (const field of ['xref', 'xref_mention'] as const) {
      const forged = ident('a', 'slack', [[field, claimKeyValue('github:janedoe')]]);
      // A reserved value is not a ref, so it does not reach the key space at all.
      expect(kinds(blockingKeys(forged))).toEqual([]);
      const counts = new Map<string, number>();
      for (const k of [...blockingKeys(forged), ...blockingKeys(owner)]) {
        const id = keyId(k.kind, k.value);
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      // Still one claim on the ref: the owner's, which is what the count means.
      expect(counts.get(keyId('url', claimKeyValue('github:janedoe')))).toBe(1);
    }
  });
});

/**
 * A mention blocks and nothing else: it can never satisfy the
 * deterministic `xref` rule. So neither of the two counts that rule consults —
 * `ambiguous_target_n` and the `url` cap — may include mentions, or a profile
 * the community talks about loses its owner's own link, which is the one link
 * the rule exists to make.
 */
describe('a profile many people paste', () => {
  const JANE_GITHUB = ident('gh-jane', 'github', [
    ['handle', 'janedoe'],
    ['profile_url', 'https://github.com/janedoe'],
  ]);
  /** Jane's Slack account, stating the GitHub profile in a profile field. */
  const JANE_SLACK = ident('sl-jane', 'slack', [['xref', 'github:janedoe']]);

  /** The two Janes plus `n` people who pasted `github.com/janedoe` into a channel. */
  function community(n: number): {
    identities: Identity[];
    keys: IdentityKey[];
    counts: Map<string, number>;
  } {
    const identities: Identity[] = [
      JANE_GITHUB,
      JANE_SLACK,
      ...Array.from({ length: n }, (_, i) =>
        ident(`poster-${i}`, 'slack', [['xref_mention', 'github:janedoe']]),
      ),
    ];
    const keys: IdentityKey[] = [];
    const counts = new Map<string, number>();
    for (const i of identities) {
      for (const k of blockingKeys(i)) {
        keys.push(k);
        const id = keyId(k.kind, k.value);
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    return { identities, keys, counts };
  }

  it('still sends the profile claim to review past the url cap', () => {
    const { identities, keys, counts } = community(300);
    expect(counts.get(keyId('url', 'github:janedoe'))).toBe(302);
    expect(counts.get(keyId('url', claimKeyValue('github:janedoe')))).toBe(2);

    // The pasted ref caps itself — 300 pasters share nothing worth comparing —
    // and takes only its own key with it.
    const { pairs, dropped } = candidatePairs(identities, keys, counts);
    expect(dropped).toEqual([
      { kind: 'url', value: 'github:janedoe', count: 302, cap: BLOCKING_CAPS.url },
    ]);
    expect(pairs).toEqual([
      {
        a: 'gh-jane',
        b: 'sl-jane',
        sharedKeys: [{ kind: 'url', value: claimKeyValue('github:janedoe') }],
      },
    ]);

    const r = scorePair(JANE_GITHUB, JANE_SLACK, { keyCounts: counts });
    expect(r.tier).toBe('probabilistic');
    expect(r.decision).toBe('review');
    expect(r.guards).toEqual(['xref: unverified_one_sided_claim']);
  });

  it('does not let pasters push the target over ambiguous_target_n', () => {
    // Three pasters is under every cap, so the pair is a candidate either way;
    // counting mentions would take the guard's count from 2 to 5.
    const { identities, keys, counts } = community(3);
    expect(counts.get(keyId('url', 'github:janedoe'))).toBe(5);

    const { pairs } = candidatePairs(identities, keys, counts);
    expect(pairs.map((p) => `${p.a}-${p.b}`)).toContain('gh-jane-sl-jane');

    const r = scorePair(JANE_GITHUB, JANE_SLACK, { keyCounts: counts });
    expect(r.guards).toEqual(['xref: unverified_one_sided_claim']);
    expect(r.decision).toBe('review');
  });

  it('still guards a reference three identities genuinely claim', () => {
    const { identities, keys, counts } = community(3);
    const others = ['sl-bob', 'sl-eve'].map((id) =>
      ident(id, 'slack', [['xref', 'github:janedoe']]),
    );
    for (const o of others) {
      identities.push(o);
      for (const k of blockingKeys(o)) {
        keys.push(k);
        const kid = keyId(k.kind, k.value);
        counts.set(kid, (counts.get(kid) ?? 0) + 1);
      }
    }
    expect(counts.get(keyId('url', claimKeyValue('github:janedoe')))).toBe(4);

    const r = scorePair(JANE_GITHUB, JANE_SLACK, { keyCounts: counts });
    expect(r.tier).toBe('probabilistic');
    expect(r.guards).toEqual(['xref: unverified_one_sided_claim', 'xref: ambiguous_target_n=4']);
  });
});

describe('GitHub accounts served from another host', () => {
  const mirror = (login: string, page: string, externalId = '9000000001') =>
    ident(
      'gh-mirror',
      'github',
      [
        ['handle', login],
        ['profile_url', page],
      ],
      { externalId },
    );

  it('blocks a login GitHub reported on its own mirror page as a handle, never as a profile', () => {
    const gh = mirror('rebecca-kruger', 'https://github-demo.ocmgr.com/rebecca-kruger');
    const keys = kinds(blockingKeys(gh));
    expect(keys).toContain('handle_stem=rebeccakruger');
    // Still an unclaimed ref: no claim twin and no github.com self-reference.
    expect(keys).toContain('url=github:rebecca-kruger');
    expect(keys).not.toContain('url=claim:github:rebecca-kruger');
    expect([...selfRefs(gh)]).not.toContain('github:rebecca-kruger');
  });

  it('compares the mirror login with a Discourse handle, and leaves a mismatched page alone', () => {
    const forum = ident('dc-1', 'discourse', [['handle', 'rebecca_kruger']]);
    const gh = mirror('rebecca-kruger', 'https://github-demo.ocmgr.com/rebecca-kruger');
    const handle = scorePair(gh, forum).signals.find((x) => x.signal === 'handle');
    expect(handle?.outcome).not.toBe('missing');
    const other = mirror('rebecca-kruger', 'https://github-demo.ocmgr.com/someone-else');
    expect(kinds(blockingKeys(other))).not.toContain('handle_stem=rebeccakruger');
    // Only an account id's own page counts, not a commit author's claimed login.
    const commit = mirror(
      'rebecca-kruger',
      'https://github-demo.ocmgr.com/rebecca-kruger',
      'login:rebecca-kruger',
    );
    expect(kinds(blockingKeys(commit))).not.toContain('handle_stem=rebeccakruger');
  });
});

describe('selfRefs', () => {
  it('does not restore a numeric GitHub ID as evidence after its observations are erased', () => {
    const tombstone = ident('erased', 'github', [], { externalId: '12345' });
    expect([...selfRefs(tombstone)]).toEqual([]);
    expect(blockingKeys(tombstone)).toEqual([]);
  });

  it('includes the GitHub login and own profile URLs', () => {
    const gh = ident('gh-1', 'github', [['handle', 'JaneDoe']], { externalId: 'janedoe' });
    expect([...selfRefs(gh)]).toEqual(['github:janedoe']);
    const sl = ident('sl-1', 'slack', [['profile_url', 'https://acme.slack.com/team/U1']]);
    expect([...selfRefs(sl)]).toEqual(['site:acme.slack.com/team/U1']);
  });
});

describe('candidatePairs', () => {
  const key = (identityId: string, kind: IdentityKey['kind'], value: string): IdentityKey => ({
    identityId,
    kind,
    value,
  });

  it('pairs identities that share a key and reports what they share', () => {
    const ids = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const keys = [
      key('a', 'email', 'x@y.com'),
      key('b', 'email', 'x@y.com'),
      key('a', 'name_key', 'doe jane'),
      key('b', 'name_key', 'doe jane'),
      key('c', 'name_key', 'smith john'),
    ];
    const { pairs, dropped } = candidatePairs(ids, keys);
    expect(dropped).toEqual([]);
    expect(pairs).toEqual([
      {
        a: 'a',
        b: 'b',
        sharedKeys: [
          { kind: 'email', value: 'x@y.com' },
          { kind: 'name_key', value: 'doe jane' },
        ],
      },
    ]);
  });

  it('excludes pairs already in one member', () => {
    const ids = [
      { id: 'a', memberId: 'm1' },
      { id: 'b', memberId: 'm1' },
      { id: 'c', memberId: 'm2' },
    ];
    const keys = ['a', 'b', 'c'].map((i) => key(i, 'handle_stem', 'janedoe'));
    const { pairs } = candidatePairs(ids, keys);
    expect(pairs.map((p) => `${p.a}-${p.b}`)).toEqual(['a-c', 'b-c']);
  });

  it('excludes pairs blocked by a member-level negative assertion, covering identities that joined later', () => {
    const ids = [
      { id: 'a', memberId: 'm1' },
      { id: 'a2', memberId: 'm1' }, // joined m1 after the assertion was written
      { id: 'b', memberId: 'm2' },
      { id: 'c' },
    ];
    const keys = ['a', 'a2', 'b', 'c'].map((i) => key(i, 'name_key', 'doe jane'));
    const assertion: NegativeAssertion = {
      aIdentityId: 'a',
      bIdentityId: 'b',
      author: { type: 'user' },
      groupId: 'g1',
    };
    const negatives = [assertion];
    const { pairs } = candidatePairs(ids, keys, new Map(), { negatives });
    expect(pairs.map((p) => `${p.a}-${p.b}`)).toEqual(['a-c', 'a2-c', 'b-c']);
    const revoked = [{ ...assertion, revokedAt: '2026-02-01T00:00:00Z' }];
    expect(candidatePairs(ids, keys, new Map(), { negatives: revoked }).pairs).toHaveLength(5);
  });

  it('drops key values over their cap and reports them', () => {
    const ids = Array.from({ length: 12 }, (_, i) => ({ id: `i${i}` }));
    const keys = ids.map((i) => key(i.id, 'email', 'shared@x.com'));
    const { pairs, dropped } = candidatePairs(ids, keys);
    expect(pairs).toEqual([]);
    expect(dropped).toEqual([
      { kind: 'email', value: 'shared@x.com', count: 12, cap: BLOCKING_CAPS.email },
    ]);
  });

  it('honours global counts and cap overrides', () => {
    const ids = [{ id: 'a' }, { id: 'b' }];
    const keys = [key('a', 'name_key', 'smith john'), key('b', 'name_key', 'smith john')];
    const counts = new Map([[keyId('name_key', 'smith john'), 500]]);
    expect(candidatePairs(ids, keys, counts).pairs).toEqual([]);
    expect(candidatePairs(ids, keys, counts, { caps: { name_key: 1000 } }).pairs).toHaveLength(1);
  });

  it('tolerates duplicate key rows and orders output by code unit, not locale', () => {
    const ids = [{ id: 'a' }, { id: 'B' }, { id: '_c' }];
    const keys = [
      key('a', 'email', 'x@y.com'),
      key('a', 'email', 'x@y.com'),
      key('B', 'email', 'x@y.com'),
      key('_c', 'email', 'x@y.com'),
    ];
    const { pairs } = candidatePairs(ids, keys);
    expect(pairs.map((p) => `${p.a}-${p.b}`)).toEqual(['B-_c', 'B-a', '_c-a']);
    expect(pairs[0]?.sharedKeys).toHaveLength(1);
  });

  it('ignores keys for identities not in play', () => {
    const { pairs } = candidatePairs(
      [{ id: 'a' }],
      [key('a', 'email', 'x@y.com'), key('zzz', 'email', 'x@y.com')],
    );
    expect(pairs).toEqual([]);
  });
});
