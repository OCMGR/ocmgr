/**
 * A reference a member *pasted into a channel* is a claim about anyone;
 * a reference in their profile is a claim about themselves. Core's
 * cross-reference signal weighs a profile claim but requires corroboration
 * before linking, so the two provenances must not produce the same observation.
 *
 * These cases sit at the connector→core seam because the scorer determines
 * whether the connector's output can produce a link.
 */
import {
  blockingKeys,
  candidatePairs,
  type Identity,
  type IdentityFragment,
  type Observation,
  type SourceKind,
  scorePair,
  selfRefs,
} from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { textReferences, userFragments } from '../src/parse.js';

const AT = '2026-01-05T11:00:00.000Z';
const CTX = { connectionId: 'conn-slack', ingestRunId: 'run-1', now: () => AT };

it('uses the first nonblank Slack name and highest resolution nonblank avatar', () => {
  const profile = {
    real_name: ' Ada ',
    display_name: 'Ada L',
    image_original: '',
    image_1024: '  ',
    image_512: 'https://example.test/512',
    image_72: 'https://example.test/72',
  };
  const user = { id: 'U1', real_name: '   ', profile };
  expect(userFragments(CTX, user)).toMatchObject([
    { field: 'name', value: 'Ada' },
    { field: 'avatar_url', value: profile.image_512 },
  ]);
  expect(userFragments(CTX, { ...user, profile: { ...profile, real_name: '' } })[0]?.value).toBe(
    'Ada L',
  );
});

/** What the engine does with a page of fragments: one identity, one observation each. */
function identityFrom(
  id: string,
  source: SourceKind,
  externalId: string,
  fragments: readonly IdentityFragment[],
): Identity {
  const observations: Observation[] = fragments.map((f, i) => ({
    id: `${id}-obs-${i}`,
    identityId: id,
    field: f.field,
    value: f.value,
    valueNorm: f.value.trim().toLowerCase(),
    verified: f.verified,
    observedAt: f.observedAt,
    ingestRunId: f.ingestRunId,
  }));
  return { id, connectionId: `conn-${source}`, sourceKind: source, externalId, observations };
}

/** Alice on Slack: a filled-in profile of her own, plus one message. */
function poster(text: string): Identity {
  return identityFrom('sl-alice', 'slack', 'U1', [
    ...userFragments(CTX, {
      id: 'U1',
      name: 'alice',
      real_name: 'Alice Example',
      profile: { real_name: 'Alice Example' },
    }),
    ...textReferences(CTX, 'U1', text, AT),
  ]);
}

function claimant(
  id: string,
  source: SourceKind,
  externalId: string,
  fields: ReadonlyArray<[IdentityFragment['field'], string, boolean?]>,
): Identity {
  return identityFrom(
    id,
    source,
    externalId,
    fields.map(([field, value, verified]) => ({
      source,
      connectionId: `conn-${source}`,
      externalId,
      field,
      value,
      verified: verified ?? false,
      observedAt: AT,
      ingestRunId: 'run-1',
    })),
  );
}

/** Jane on GitHub: `github.com/janedoe` is hers, and `selfRefs` knows it. */
const JANE_GITHUB = claimant('gh-jane', 'github', '42', [
  ['handle', 'janedoe'],
  ['profile_url', 'https://github.com/janedoe'],
  ['name', 'Jane Doe'],
]);

/** Jane on a forum: her profile page is an ordinary `site:` URL, not a platform ref. */
const JANE_FORUM = claimant('dc-jane', 'discourse', '7', [
  ['handle', 'janedoe'],
  ['profile_url', 'https://forum.example.org/u/janedoe'],
  ['name', 'Jane Doe'],
]);

describe('a profile URL pasted in chat is not a claim of identity', () => {
  it('does not deterministically merge the poster into the platform profile they linked', () => {
    const alice = poster('everyone say hi to Jane! https://github.com/janedoe');
    const r = scorePair(alice, JANE_GITHUB);
    expect(r.tier).not.toBe('deterministic');
    expect(r.decision).not.toBe('auto');

    // Weighed, not ignored: the reference is on the card, worth nothing, and
    // does not anchor. A reviewer sees why the two met.
    expect(r.signals.find((s) => s.signal === 'xref')).toMatchObject({
      outcome: 'agree',
      variant: 'mention',
      weight: 0,
      anchor: false,
    });
    expect(r.anchors).toEqual([]);

    // And they still meet: the mention keeps the `url` blocking key, so the
    // pair reaches the scorer instead of never being compared.
    const keys = [...blockingKeys(alice), ...blockingKeys(JANE_GITHUB)];
    expect(candidatePairs([alice, JANE_GITHUB], keys).pairs).toEqual([
      { a: 'gh-jane', b: 'sl-alice', sharedKeys: [{ kind: 'url', value: 'github:janedoe' }] },
    ]);
  });

  it('does not deterministically merge the poster into an ordinary profile page', () => {
    const alice = poster('Jane wrote this up: https://forum.example.org/u/janedoe');
    const r = scorePair(alice, JANE_FORUM);
    expect(r.tier).not.toBe('deterministic');
    expect(r.decision).not.toBe('auto');
    expect(r.anchors).toEqual([]);
  });

  it('sends a reference the member put in their own profile to review', () => {
    // The other half of the split: same URL, stated about themselves.
    const jane = identityFrom(
      'sl-jane',
      'slack',
      'U2',
      userFragments(CTX, {
        id: 'U2',
        name: 'jane',
        real_name: 'Jane Doe',
        profile: {
          real_name: 'Jane Doe',
          fields: { Xf01: { value: 'https://github.com/janedoe', label: 'GitHub' } },
        },
      }),
    );
    expect(jane.observations.map((o) => o.field)).toContain('xref');
    expect(scorePair(jane, JANE_GITHUB)).toMatchObject({
      tier: 'probabilistic',
      decision: 'review',
      forcedReview: expect.arrayContaining(['xref_unverified_one_sided_claim']),
    });
  });
});

/**
 * The claim the split makes is universal — *nothing* a connector pulls out of
 * message text may satisfy a deterministic rule or anchor a probabilistic one —
 * so it is worth trying to break rather than sampling two happy paths. Each
 * case is a different way for the other side to *be* what the message named.
 */
describe('no reference from message text reaches a deterministic rule or an anchor', () => {
  const CASES: ReadonlyArray<[name: string, text: string, other: Identity]> = [
    // The ref is the other side's GitHub login: in `selfRefs` by construction.
    ['a GitHub profile page', 'hi https://github.com/janedoe', JANE_GITHUB],
    // The ref is an ordinary page the other side calls its own profile URL.
    ['an ordinary profile page', 'see https://forum.example.org/u/janedoe', JANE_FORUM],
    // The other side *claims* the same ref in a profile field, rather than being it.
    [
      'a platform ref the other side claims',
      'follow https://twitter.com/janedoe',
      claimant('sl-jane2', 'slack', 'U9', [
        ['xref', 'twitter:janedoe'],
        ['name', 'Jane Doe'],
      ]),
    ],
    // The other side lists the same page as a plain profile `url`.
    [
      'a page the other side lists as a url',
      'her writing: https://janedoe.dev/about',
      claimant('dc-jane2', 'discourse', '11', [
        ['url', 'https://janedoe.dev/about'],
        ['name', 'Jane Doe'],
      ]),
    ],
    // An address in a message is not proof it is the author's, and the other
    // side's copy of it is *verified* — the strongest deterministic rule there is.
    [
      'an email address, against a verified holder of it',
      'mail jane at jane@acme.com',
      claimant('dc-jane3', 'discourse', '12', [['email', 'jane@acme.com', true]]),
    ],
    // A GitHub noreply address in text must not decode into `github:<login>`
    // the way one on a commit does: that decode is what makes a commit email a
    // claim, and a message is not a commit.
    ['a GitHub noreply address', 'ping 42+janedoe@users.noreply.github.com', JANE_GITHUB],
  ];

  it.each(CASES)('%s', (_name, text, other) => {
    const alice = poster(text);
    // Nothing from the text is a claim about Alice, whatever the connector made of it.
    expect(alice.observations.filter((o) => o.field === 'xref')).toEqual([]);
    expect(alice.observations.filter((o) => o.field === 'url')).toEqual([]);
    expect(alice.observations.filter((o) => o.field === 'email')).toEqual([]);
    expect([...selfRefs(alice)]).toEqual([]);

    const r = scorePair(alice, other);
    expect(r.tier).toBe('probabilistic');
    expect(r.rule).toBeUndefined();
    expect(r.anchors).toEqual([]);
    expect(r.decision).not.toBe('auto');
    // Nothing weighs. The only row the text can produce is the zero-weight
    // `mention`; where the refs do not meet at all the row is simply missing.
    const xref = r.signals.find((s) => s.signal === 'xref');
    expect(xref).toMatchObject({ weight: 0, anchor: false });
    if (xref?.outcome === 'agree') expect(xref.variant).toBe('mention');
    expect(r.signals.find((s) => s.signal === 'shared_url')?.outcome).toBe('missing');
    expect(r.signals.find((s) => s.signal === 'email')?.outcome).not.toBe('agree');
  });
});

describe('what a message says about an address is not what a commit says', () => {
  it('leaves a GitHub noreply address in text undecoded, so it meets nothing', () => {
    // `decodeGithubNoreply` turns `42+janedoe@users.noreply.github.com` on an
    // `email`/`commit_email` observation into `github:janedoe` — a claim, and
    // right there, because GitHub minted the address for that account and put
    // it on the commit. The same string typed into a channel is somebody
    // repeating an address. It stays a `mailto:` mention, whose blocking key
    // shares no value with the GitHub identity's, so the two never even meet.
    const alice = poster('mail 42+janedoe@users.noreply.github.com if stuck');
    const mentions = alice.observations.filter((o) => o.field === 'xref_mention');
    expect(mentions.map((o) => o.value)).toEqual(['mailto:42+janedoe@users.noreply.github.com']);

    const keys = [...blockingKeys(alice), ...blockingKeys(JANE_GITHUB)];
    expect(candidatePairs([alice, JANE_GITHUB], keys).pairs).toEqual([]);
  });
});
