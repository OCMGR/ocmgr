/**
 * The claim this connector is built on, taken apart: a forum member who signed
 * in with GitHub links to their GitHub identity with no address and no human.
 *
 * `packages/engine/test/discourse.test.ts` proves the happy path end to end
 * against a real Postgres. This file is the adversarial half, and it runs
 * against `core` directly — `scorePair` is pure, so the deterministic rule can
 * be asked the awkward questions without a database:
 *
 * - does the ref survive the JSON type it arrives in (`123` vs `"123"`)?
 * - does a *different* provider whose uid happens to be the same number link?
 * - does a provider whose name merely contains "github" mint a github.com ref?
 * - what is an `sso-v2:` ref actually worth between two forums, as opposed to what
 *   it would be pleasant to claim?
 *
 * The last one matters most: `selfRefs` publishes an `sso-v2:` subject, so two
 * accounts the same identity provider names do link on it alone — under the guards at the
 * bottom of this file, which are what stop a per-forum row number doing the
 * same thing.
 */
import {
  blockingKeys,
  claimKeyValue,
  DEFAULT_SCORING,
  type Identity,
  keyId,
  type Observation,
  type SourceKind,
  scorePair,
  selfRefs,
} from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  associatedAccountFragments,
  externalIdFragments,
  profileFragments,
  ssoRecordFragments,
  ssoRef,
  ssoScope,
  userFieldFragments,
} from '../src/index.js';

const NOW = '2026-09-08T12:00:00.000Z';
const ctx = { connectionId: 'conn-discourse', ingestRunId: 'run-1', now: () => NOW };
/** One forum, declaring no identity provider: every local ref is its own. */
const scope = ssoScope({ baseUrl: 'https://forum.example.com' });

type Obs = [field: Observation['field'], value: string, verified?: boolean];

function identity(id: string, source: SourceKind, externalId: string, obs: Obs[]): Identity {
  return {
    id,
    connectionId: `conn-${id}`,
    sourceKind: source,
    externalId,
    observations: obs.map(([field, value, verified = false]) => ({
      identityId: id,
      field,
      value,
      valueNorm: value.toLowerCase(),
      verified,
      observedAt: NOW,
      ingestRunId: 'run-1',
    })),
  };
}

/** A GitHub identity as our GitHub connector builds one: keyed on the numeric id. */
const githubIdentity = (numericId: string, login: string): Identity =>
  identity('gh', 'github', numericId, [
    ['handle', login],
    ['profile_url', `https://github.com/${login}`],
    ['name', 'Ada Lovelace'],
  ]);

/** A forum identity carrying nothing but its own handle and the refs given. */
const forumIdentity = (userId: string, username: string, refs: Obs[]): Identity =>
  identity('di', 'discourse', userId, [
    ['handle', username],
    ['profile_url', `https://forum.example.com/u/${username}`],
    ...refs,
  ]);

const refsOf = (fragments: { field: string; value: string }[]): string[] =>
  fragments.filter((f) => f.field === 'xref').map((f) => f.value);

describe('the ref a GitHub login publishes', () => {
  /**
   * `external_ids` is JSON somebody else serialised, and Discourse has sent the
   * uid both ways across versions and providers. The two must not be two
   * different refs, because `github-id:123` and `github-id:"123"` would be two
   * different key values and only one of them meets the GitHub side.
   */
  it('is the same value whether the uid arrives as a number or a string', () => {
    expect(refsOf(externalIdFragments(ctx, '12', { github: 9876543 }, scope))).toEqual([
      'github-id:9876543',
    ]);
    expect(refsOf(externalIdFragments(ctx, '12', { github: '9876543' }, scope))).toEqual([
      'github-id:9876543',
    ]);
  });

  it('is padded and cased exactly as it was sent, minus surrounding space', () => {
    // No zero-stripping and no zero-padding: the ref is the uid, and inventing
    // either would mint a value the GitHub side never claims.
    expect(refsOf(externalIdFragments(ctx, '12', { github: ' 0099 ' }, scope))).toEqual([
      'github-id:0099',
    ]);
  });

  /**
   * The other half of the claim, read off `core` rather than asserted: a GitHub
   * identity really does publish `github-id:<numeric id>` as something it *is*.
   * If `selfRefs` ever stopped doing that, this connector's headline signal
   * would go silently dead, and this is the line that would fail.
   */
  it('is a ref the GitHub identity claims to be', () => {
    expect([...selfRefs(githubIdentity('9876543', 'ada-l'))]).toContain('github-id:9876543');
  });

  it('links the two deterministically, with no address on either side', () => {
    const forum = forumIdentity(
      '12',
      'ada',
      externalIdFragments(ctx, '12', { github: 9876543 }, scope).map((f) => [
        f.field,
        f.value,
        f.verified,
      ]),
    );
    const breakdown = scorePair(forum, githubIdentity('9876543', 'ada-l'));
    expect(breakdown.tier).toBe('deterministic');
    expect(breakdown.rule).toBe('self_verified');
    expect(breakdown.decision).toBe('auto');
    // Neither identity carries an `email` observation at all.
    expect(breakdown.evidence.join(' ')).toContain('github-id:9876543');
  });

  it('keeps profile logins and OAuth UIDs distinct when their digits coincide', () => {
    const uid = githubIdentity('12345', 'another-login');
    const login = githubIdentity('98765', '12345');
    const profile = profileFragments(
      ctx,
      {
        id: 12,
        username: 'forum-user',
        bio_raw: 'Find me at https://github.com/12345',
      },
      { baseUrl: 'https://forum.example.com' },
    );
    const linked = externalIdFragments(ctx, '12', { github: 12345 }, scope);
    for (const [fragments, ref, owner, stranger] of [
      [profile, 'github-login:12345', login, uid],
      [linked, 'github-id:12345', uid, login],
    ] as const) {
      expect(refsOf(fragments)).toEqual([ref]);
      const forum = forumIdentity(
        '12',
        'forum-user',
        fragments.map((f) => [f.field, f.value, f.verified]),
      );
      const own = blockingKeys(owner).map((key) => key.value);
      expect(own).toContain(claimKeyValue(ref));
      expect(blockingKeys(stranger).map((key) => key.value)).not.toContain(ref);
      expect(scorePair(forum, owner)).toMatchObject(
        fragments === linked
          ? { tier: 'deterministic', rule: 'self_verified', decision: 'auto' }
          : { tier: 'probabilistic', decision: 'review' },
      );
      expect(scorePair(forum, stranger).decision).toBe('ignore');
    }
  });

  it('drops an ambiguous old Discourse claim while retaining old login-only sources', () => {
    const uid = githubIdentity('12345', 'another-login');
    const login = githubIdentity('98765', '12345');
    const forum = forumIdentity('12', 'forum-user', [['xref', 'github:12345']]);
    expect(blockingKeys(forum).map((key) => key.value)).not.toContain('github-login:12345');
    expect(scorePair(forum, uid).decision).toBe('ignore');
    expect(scorePair(forum, login).decision).toBe('ignore');
    const slack = identity('sl', 'slack', 'U123', [['xref', 'github:12345']]);
    expect(scorePair(slack, login)).toMatchObject({ tier: 'probabilistic', decision: 'review' });
    expect(scorePair(slack, uid).decision).toBe('ignore');
  });

  it('links on the uid the forum recorded, not on a login it happens to know', () => {
    // Her forum website slot names `github:adalovelace`; her actual GitHub
    // login is `ada-l`. Only the uid reaches the right account.
    const forum = forumIdentity('12', 'ada', [
      ...externalIdFragments(ctx, '12', { github: 9876543 }, scope).map(
        (f): Obs => [f.field, f.value, f.verified],
      ),
      ['xref', 'github:adalovelace'],
    ]);
    expect(scorePair(forum, githubIdentity('9876543', 'ada-l')).rule).toBe('self_verified');
  });
});

it.each(['github', 'twitter', 'linkedin', 'linkedin_oidc'])(
  'verifies the account handle returned by the %s linked-login provider',
  (name) => {
    const fragments = associatedAccountFragments(ctx, '12', [{ name, description: 'ada' }], scope);
    expect(fragments).toEqual([expect.objectContaining({ field: 'xref', verified: true })]);
    if (name === 'github') {
      const forum = forumIdentity(
        '12',
        'forum-user',
        fragments.map((f) => [f.field, f.value, f.verified]),
      );
      expect(scorePair(forum, githubIdentity('123', 'ada'))).toMatchObject({
        tier: 'deterministic',
        rule: 'self_verified',
        decision: 'auto',
        pinned: true,
      });
    }
  },
);

it('keeps linked-login emails and unknown-provider descriptions unverified', () => {
  const fragments = associatedAccountFragments(
    ctx,
    '12',
    [
      { name: 'google_oauth2', description: 'ada@example.com' },
      { name: 'custom', description: 'ada' },
    ],
    scope,
  );
  expect(fragments).toEqual([
    expect.objectContaining({ field: 'email', verified: false }),
    expect.objectContaining({ field: 'xref', verified: false }),
  ]);
});

describe('refs that must not link', () => {
  /**
   * The collision the `sso-v2:` scoping exists to prevent: GitLab hands back a
   * numeric uid too, and forum member 12's GitLab id may be any number at all
   * — including one that is somebody's GitHub id.
   */
  it('a colliding uid from another provider is a different ref and does not link', () => {
    expect(refsOf(externalIdFragments(ctx, '12', { gitlab: 9876543 }, scope))).toEqual([
      'sso-v2:gitlab@forum.example.com:9876543',
    ]);
    const forum = forumIdentity('12', 'ada', [['xref', 'sso-v2:gitlab@forum.example.com:9876543']]);
    const breakdown = scorePair(forum, githubIdentity('9876543', 'ada-l'));
    expect(breakdown.tier).toBe('probabilistic');
    expect(breakdown.rule).toBeUndefined();
    expect(breakdown.decision).not.toBe('auto');
  });

  it('the same forum row carrying both providers links on the GitHub one only', () => {
    const both = externalIdFragments(ctx, '12', { github: 9876543, gitlab: 9876543 }, scope);
    expect(refsOf(both).sort()).toEqual([
      'github-id:9876543',
      'sso-v2:gitlab@forum.example.com:9876543',
    ]);
    const forum = forumIdentity(
      '12',
      'ada',
      both.map((f) => [f.field, f.value, f.verified]),
    );
    // The GitLab ref is inert; the GitHub one carries the link.
    expect(scorePair(forum, githubIdentity('9876543', 'ada-l')).rule).toBe('self_verified');
    expect(scorePair(forum, githubIdentity('1111111', 'someone')).tier).toBe('probabilistic');
  });

  /**
   * A provider name is a machine token. The substring test that reads human
   * field labels would read `github_enterprise` as GitHub, minting
   * `github:<login>` for an account on somebody's own server, which core's
   * deterministic rule would then link at 0.99 to whoever holds that login on
   * github.com. Both linked-account fields are checked, because either could
   * regress.
   */
  it('a provider whose name merely contains "github" is not github.com', () => {
    expect(refsOf(externalIdFragments(ctx, '12', { github_enterprise: 55 }, scope))).toEqual([
      'sso-v2:github_enterprise@forum.example.com:55',
    ]);
    expect(
      refsOf(
        associatedAccountFragments(
          ctx,
          '12',
          [{ name: 'github_enterprise', description: 'torvalds' }],
          scope,
        ),
      ),
    ).toEqual(['sso-v2:github_enterprise@forum.example.com:torvalds']);
    expect(ssoRef('github_enterprise', '55', scope.idp)).toBe(
      'sso-v2:github_enterprise@forum.example.com:55',
    );

    const forum = forumIdentity('12', 'ada', [
      ['xref', 'sso-v2:github_enterprise@forum.example.com:torvalds'],
    ]);
    expect(scorePair(forum, githubIdentity('9876543', 'torvalds')).tier).toBe('probabilistic');
  });

  it('still reads the providers that really are those platforms', () => {
    expect(
      refsOf(
        associatedAccountFragments(
          ctx,
          '12',
          [
            { name: 'GitHub', description: '@torvalds' },
            { name: 'linkedin_oidc', description: 'ada-lovelace' },
            { name: 'twitter', description: 'ada_ex' },
          ],
          scope,
        ),
      ).sort(),
    ).toEqual(['github:torvalds', 'linkedin:ada-lovelace', 'twitter:ada_ex']);
  });

  /**
   * `sso-v2:` is a namespace of its own, so a uid from a provider we do not model
   * cannot land on a ref any other connector publishes as itself. Checked
   * against the two that do publish self refs today.
   */
  it('an sso ref can never be what a GitHub or Slack identity claims to be', () => {
    const google = refsOf(
      externalIdFragments(ctx, '12', { google_oauth2: '104857382910473829105' }, scope),
    );
    expect(google).toEqual(['sso-v2:google_oauth2:104857382910473829105']);
    const slack = identity('sl', 'slack', 'U1ADA', [
      ['handle', 'ada'],
      ['profile_url', 'https://acme.slack.com/team/U1ADA'],
    ]);
    for (const ref of [...google, 'sso-v2:oidc:12', 'sso-v2:discourse_connect:emp-4471']) {
      expect([...selfRefs(githubIdentity('12', 'ada-l'))]).not.toContain(ref);
      expect([...selfRefs(slack)]).not.toContain(ref);
    }
  });
});

/**
 * Two forums behind one company IdP.
 *
 * The same person's `discourse_connect` id is the same value on both forums. If
 * `selfRefs` published only profile URLs and GitHub logins, neither side would
 * ever *be* the thing referenced and the deterministic tier could not see it:
 * two identities both referencing the id would meet on `shared_url` instead,
 * an anchor-strength agreement worth 3.0 against a −3.5 prior, which leaves
 * the pair below the review floor and out of anybody's queue.
 *
 * `selfRefs` publishes the ref (ADR 0006 amendment). An
 * `sso-v2:<provider>:<uid>` is not a page either account could have pasted about
 * the other: it is what the identity provider answered when each of them signed
 * in, so both sides claiming it is a *mutual* self-claim, and the deterministic
 * `sso` rule is what that is worth. The guards are the `xref` rule's, plus a
 * uid long enough not to be a per-forum row number.
 */
describe('what an IdP id is worth between two forums', () => {
  // The two connections declare the *same* identity provider, which is the
  // operator saying their members' `discourse_connect` ids are numbered by one
  // authenticator. Without that declaration each forum's refs are its own
  // (`two forums, two identity providers` below).
  const estateA = ssoScope({ baseUrl: 'https://a.example.com', idp: 'acme-okta' });
  const estateB = ssoScope({ baseUrl: 'https://b.example.com', idp: 'acme-okta' });
  const SUBJECT = 'sso-v2:discourse_connect@acme-okta:EMP-4471';
  const forumA = identity('a', 'discourse', '12', [
    ['xref', ssoRef('discourse_connect', 'EMP-4471', estateA.idp)],
    ['profile_url', 'https://a.example.com/u/ada'],
  ]);
  const forumB = identity('b', 'discourse', '99', [
    ['xref', ssoRef('discourse_connect', 'EMP-4471', estateB.idp)],
    ['profile_url', 'https://b.example.com/u/ada2'],
  ]);

  it('is the same ref on both sides, preserving the opaque subject', () => {
    expect(ssoRef('discourse_connect', 'EMP-4471', estateA.idp)).toBe(SUBJECT);
    expect(ssoRef('discourse_connect', 'EMP-4471', estateB.idp)).toBe(SUBJECT);
    expect(refsOf(ssoRecordFragments(ctx, '12', { external_id: 'EMP-4471' }, estateA))).toEqual([
      SUBJECT,
    ]);
    // A numeric IdP id is coerced the same way `external_ids` coerces one.
    expect(refsOf(ssoRecordFragments(ctx, '12', { external_id: 4471 }, estateA))).toEqual([
      'sso-v2:discourse_connect@acme-okta:4471',
    ]);
  });

  it('is a ref both forum identities claim to be', () => {
    expect([...selfRefs(forumA)]).toContain(SUBJECT);
    expect([...selfRefs(forumB)]).toContain(SUBJECT);
  });

  /**
   * The claim the connector is built on, and the line that would fail if
   * `selfRefs` stopped publishing the ref: the id bridges the two forums on its
   * own, with no name, no handle, no address and no human.
   */
  it('links the two forums deterministically, on the id alone', () => {
    const breakdown = scorePair(forumA, forumB);
    expect(breakdown.tier).toBe('deterministic');
    expect(breakdown.rule).toBe('sso');
    expect(breakdown.decision).toBe('auto');
    expect(breakdown.p).toBe(DEFAULT_SCORING.deterministicConfidence);
    expect(breakdown.evidence.join(' ')).toContain(SUBJECT);
  });

  it('keeps case-sensitive SSO subjects distinct through parsing, blocking and scoring', () => {
    const a = identity('a', 'discourse', '12', [
      ['xref', ssoRef('openid_connect', 'AbCd123', estateA.idp)],
    ]);
    const b = identity('b', 'discourse', '99', [
      ['xref', ssoRef('openid_connect', 'abcd123', estateB.idp)],
    ]);
    expect(a.observations[0]?.value).toBe('sso-v2:openid_connect@acme-okta:AbCd123');
    expect([...selfRefs(a)]).not.toEqual([...selfRefs(b)]);
    expect(blockingKeys(a).map((key) => key.value)).not.toEqual(
      blockingKeys(b).map((key) => key.value),
    );
    expect(scorePair(a, b).decision).toBe('ignore');
    const same = identity('same', 'discourse', '100', [
      ['xref', ssoRef('OPENID_CONNECT', 'AbCd123', estateB.idp)],
    ]);
    expect(scorePair(a, same)).toMatchObject({ decision: 'auto', rule: 'sso' });
    const keyCounts = new Map([
      [keyId('url', claimKeyValue('sso-v2:openid_connect@acme-okta:AbCd123')), 3],
    ]);
    expect(scorePair(a, same, { keyCounts }).decision).not.toBe('auto');
  });

  it('ignores retained lossy subjects when corrected observations are appended', () => {
    const old = 'sso:openid_connect@acme-okta:abcd123';
    const account = (id: string, uid?: string) =>
      identity(id, 'discourse', id, [
        ['xref', old],
        ...(uid === undefined ? [] : [['xref', ssoRef('openid_connect', uid, estateA.idp)] as Obs]),
      ]);
    expect(blockingKeys(account('a'))).toEqual([]);
    expect(selfRefs(account('a')).size).toBe(0);
    for (const [a, b] of [
      [account('a'), account('b')],
      [account('a', 'AbCd123'), account('b', 'abcd123')],
      [account('a', 'AbCd123'), account('b')],
    ] as const) {
      const result = scorePair(a, b);
      expect(result.decision).toBe('ignore');
      expect(result.signals.find((signal) => signal.signal === 'xref')?.outcome).toBe('missing');
      expect(result.signals.find((signal) => signal.signal === 'shared_url')?.outcome).toBe(
        'missing',
      );
    }
  });

  it('keeps opaque scopes and tuple boundaries distinct', () => {
    const refs = [
      ssoRef('openid_connect', 'AbCd123', 'acme:eu'),
      ssoRef('openid_connect', 'AbCd123', 'acme-eu'),
      ssoRef('openid_connect', 'AbCd123', 'Acme-eu'),
      ssoRef('google_oauth2:foo', 'baz', 'bar'),
      ssoRef('google_oauth2', 'foo@bar:baz', 'bar'),
    ];
    expect(new Set(refs).size).toBe(refs.length);
    const accounts = refs.map((ref, n) =>
      identity(String(n), 'discourse', String(n), [['xref', ref]]),
    );
    expect(new Set(accounts.flatMap((account) => [...selfRefs(account)])).size).toBe(refs.length);
    expect(ssoScope({ baseUrl: 'https://forum.example.com', idp: 'Acme:EU' }).idp).toBe('Acme:EU');
    expect(ssoRef('openid_connect', ' AbCd123 ', estateA.idp)).toContain(':%20AbCd123%20');
  });

  /**
   * The guard that makes the length cut in `ssoSubject` worth having. Two
   * forums each running Discourse Connect against their *own* IdP would both
   * number their members from 1, so a short uid is a row number and not a
   * person. It is not a self-claim at all, so nothing links and nothing is
   * even recorded as agreeing.
   */
  it('does not link on a uid short enough to be a row number', () => {
    const short = (id: string, ext: string) =>
      identity(id, 'discourse', ext, [['xref', ssoRef('discourse_connect', '7', estateA.idp)]]);
    const shortA = short('a', '12');
    expect([...selfRefs(shortA)]).not.toContain('sso-v2:discourse_connect@acme-okta:7');
    const breakdown = scorePair(shortA, short('b', '99'));
    expect(breakdown.tier).toBe('probabilistic');
    expect(breakdown.decision).toBe('ignore');
  });

  /** Provider-scoped: the same uid under two providers is two subjects. */
  it('does not link two forums whose providers merely share a uid', () => {
    const a = identity('a', 'discourse', '12', [['xref', ssoRef('okta', 'emp-4471', estateA.idp)]]);
    const b = identity('b', 'discourse', '99', [
      ['xref', ssoRef('auth0', 'emp-4471', estateB.idp)],
    ]);
    const breakdown = scorePair(a, b);
    expect(breakdown.tier).toBe('probabilistic');
    expect(breakdown.decision).toBe('ignore');
  });

  /**
   * The rule is not a licence to merge a crowd. A subject three or more
   * identities claim is a shared service account or a mis-mapped column, and
   * the pair goes to the scorer with the agreement recorded rather than acted
   * on — the same `ambiguous_target_n` guard, read off the same claims-only
   * count, that the `xref` rule uses.
   */
  it('declines a subject more than two identities claim, and says so', () => {
    const keyCounts = new Map([[keyId('url', claimKeyValue(SUBJECT)), 5]]);
    const breakdown = scorePair(forumA, forumB, { keyCounts });
    expect(breakdown.tier).toBe('probabilistic');
    expect(breakdown.guards).toContain('sso: ambiguous_target_n=5');
    const xref = breakdown.signals.find((s) => s.signal === 'xref');
    expect(xref).toMatchObject({ outcome: 'agree', variant: 'sso_subject', anchor: true });
  });

  it('carries a real duplicate over the line once anything else agrees', () => {
    const named = (base: Identity, name: string, handle: string): Identity => ({
      ...base,
      observations: [
        ...base.observations,
        {
          identityId: base.id,
          field: 'name',
          value: name,
          valueNorm: name.toLowerCase(),
          verified: false,
          observedAt: NOW,
          ingestRunId: 'run-1',
        },
        {
          identityId: base.id,
          field: 'handle',
          value: handle,
          valueNorm: handle.toLowerCase(),
          verified: false,
          observedAt: NOW,
          ingestRunId: 'run-1',
        },
      ],
    });
    const breakdown = scorePair(
      named(forumA, 'Ada Lovelace', 'ada'),
      named(forumB, 'Ada Lovelace', 'ada2'),
    );
    expect(breakdown.p).toBeGreaterThan(DEFAULT_SCORING.reviewThreshold);
  });
});

/**
 * The hazard the `sso` rule brought with it, and the scoping that answers it
 *.
 *
 * A `discourse_connect` uid is the customer's own account number. It is unique
 * inside *their* IdP and nowhere else, and two forums each running Discourse
 * Connect against a different one both number their members from 1 — so the
 * unscoped ref made `sso-v2:discourse_connect:1042` two different people, and the
 * deterministic rule merged them at 0.99 with no anchor, no penalty and no
 * review. Neither guard on that rule can see it: the three-character floor only
 * removes ids under 100, and `ambiguous_target_n` starts at three identities
 * while a collision between two forums is exactly two.
 *
 * Nothing in a Discourse payload says which IdP answered, so the operator does:
 * the ref is scoped to `config.idp`, and two forums bridge when they declare
 * the same one.
 */
describe('two forums, two identity providers', () => {
  const forum = (id: string, ref: string): Identity =>
    identity(id, 'discourse', id === 'a' ? '12' : '99', [['xref', ref]]);
  const acme = ssoScope({ baseUrl: 'https://forum.acme.example', idp: undefined });
  const zeta = ssoScope({ baseUrl: 'https://community.zeta.example', idp: undefined });

  /**
   * The wrong merge an unscoped ref would cause, held in place so the scoping
   * cannot be removed quietly. Core links it, because a bare
   * `sso-v2:` ref *is* a global claim. The scoping is the only thing between the
   * two forums, which is why it lives where the ref is minted.
   */
  it('would merge two strangers deterministically on an unscoped ref', () => {
    const breakdown = scorePair(
      forum('a', 'sso-v2:discourse_connect:1042'),
      forum('b', 'sso-v2:discourse_connect:1042'),
    );
    expect(breakdown).toMatchObject({ tier: 'deterministic', rule: 'sso', decision: 'auto' });
  });

  it('does not, once each forum scopes the ref to the IdP that numbered it', () => {
    const a = refsOf(externalIdFragments(ctx, '12', { discourse_connect: 1042 }, acme));
    const b = refsOf(externalIdFragments(ctx, '99', { discourse_connect: 1042 }, zeta));
    expect(a).toEqual(['sso-v2:discourse_connect@forum.acme.example:1042']);
    expect(b).toEqual(['sso-v2:discourse_connect@community.zeta.example:1042']);
    const breakdown = scorePair(forum('a', a[0] as string), forum('b', b[0] as string));
    expect(breakdown.tier).toBe('probabilistic');
    expect(breakdown.decision).toBe('ignore');
  });

  it('bridges them again when the operator declares one identity provider', () => {
    const one = ssoScope({ baseUrl: 'https://forum.acme.example', idp: 'Acme Okta' });
    const two = ssoScope({ baseUrl: 'https://community.acme.example', idp: 'Acme Okta' });
    const a = refsOf(ssoRecordFragments(ctx, '12', { external_id: 1042 }, one));
    const b = refsOf(ssoRecordFragments(ctx, '99', { external_id: 1042 }, two));
    expect(a).toEqual(['sso-v2:discourse_connect@Acme%20Okta:1042']);
    expect(b).toEqual(a);
    expect(scorePair(forum('a', a[0] as string), forum('b', b[0] as string))).toMatchObject({
      tier: 'deterministic',
      rule: 'sso',
    });
  });

  /**
   * A provider that really is one global service keeps the bare ref: a Google
   * `sub` is the same person at every forum that ever saw it, and scoping it
   * would break the case the rule is best at.
   */
  it('leaves a global provider unscoped, so it still bridges', () => {
    const uid = '104857382910473829105';
    const a = refsOf(externalIdFragments(ctx, '12', { google_oauth2: uid }, acme));
    const b = refsOf(externalIdFragments(ctx, '99', { google_oauth2: uid }, zeta));
    expect(a).toEqual([`sso-v2:google_oauth2:${uid}`]);
    expect(b).toEqual(a);
    expect(scorePair(forum('a', a[0] as string), forum('b', b[0] as string))).toMatchObject({
      tier: 'deterministic',
      rule: 'sso',
    });
  });

  /**
   * "These two forums share an authenticator" is a statement about logins. It
   * is not a promise that every username their members list at some service we
   * could not name is the same person's — usernames collide across two servers
   * of one piece of software by nature — so an unknown provider's *handle* is
   * scoped to the forum whatever `idp` says.
   */
  it("scopes an unknown provider's handle to the forum, not to the estate", () => {
    const one = ssoScope({ baseUrl: 'https://forum.acme.example', idp: 'acme-okta' });
    const two = ssoScope({ baseUrl: 'https://community.acme.example', idp: 'acme-okta' });
    const account = [{ name: 'mastodon', description: 'alice' }];
    const a = refsOf(associatedAccountFragments(ctx, '12', account, one));
    const b = refsOf(associatedAccountFragments(ctx, '99', account, two));
    expect(a).toEqual(['sso-v2:mastodon@forum.acme.example:alice']);
    expect(b).toEqual(['sso-v2:mastodon@community.acme.example:alice']);
    expect(scorePair(forum('a', a[0] as string), forum('b', b[0] as string)).tier).toBe(
      'probabilistic',
    );
  });
});

it('keeps a Unicode profile slug and rejects a truncated GitHub claim in a bio', () => {
  const fragments = profileFragments(
    ctx,
    { id: 12, username: 'ada', bio_raw: 'linkedin.com/in/josé or github.com/jane~smith' },
    { baseUrl: 'https://forum.example.com' },
  );
  expect(refsOf(fragments)).toEqual(['linkedin:josé']);
});

it('keeps an article URL in a bio without claiming profiles named in its path', () => {
  const article = 'https://docs.example.org/import/github.com/maintainer';
  const fragments = profileFragments(
    ctx,
    { id: 12, username: 'ada', bio_raw: `Read ${article}. Find me at github.com/ada.` },
    { baseUrl: 'https://forum.example.com' },
  );
  expect(fragments.filter((f) => f.field === 'url').map((f) => f.value)).toEqual([article]);
  expect(fragments.filter((f) => f.field === 'xref').map((f) => f.value)).toEqual(['github:ada']);
});

it('ignores profile-shaped query values in a scheme-less link in a bio', () => {
  const fragments = profileFragments(
    ctx,
    {
      id: 12,
      username: 'ada',
      bio_raw:
        'docs.example.org/?next=github.com/maintainer&fallback=(https://github.com/editor) [me](github.com/ada)',
    },
    { baseUrl: 'https://forum.example.com' },
  );
  expect(refsOf(fragments)).toEqual(['github:ada']);
});

it('never blocks or scores on an account named inside a quoted external lookup', () => {
  const fragments = profileFragments(
    ctx,
    {
      id: 12,
      username: 'forum-user',
      bio_raw:
        "[catalog](https://catalog.example.org/People('github.com/maintainer'))[me](github.com/ada)",
    },
    { baseUrl: 'https://forum.example.com' },
  );
  const forum = forumIdentity(
    '12',
    'forum-user',
    fragments.map((f) => [f.field, f.value, f.verified]),
  );
  const keys = blockingKeys(forum).map((k) => k.value);
  expect(keys).not.toContain('github:maintainer');
  expect(scorePair(forum, githubIdentity('321', 'maintainer')).decision).toBe('ignore');
  expect(keys).toContain('github:ada');
  expect(scorePair(forum, githubIdentity('123', 'ada'))).toMatchObject({
    tier: 'probabilistic',
    decision: 'review',
    forcedReview: expect.arrayContaining(['xref_unverified_one_sided_claim']),
  });
});

it('keeps a website claim when the same account also appears inside a bio lookup', () => {
  const profile = {
    id: 12,
    username: 'forum-user',
    bio_raw: "docs.example.org/?search='github.com/ada'",
    website: 'https://github.com/ada',
  };
  expect(refsOf(profileFragments(ctx, profile, { baseUrl: 'https://forum.example.com' }))).toEqual([
    'github:ada',
  ]);
});

it('claims only the destination of a Markdown profile link in a bio', () => {
  const profile = {
    id: 12,
    username: 'forum-user',
    bio_raw:
      '[github.com/maintainer](https://docs.example.org/?lookup=github.com/editor) [github.com/ada](https://github.com/ada)',
  };
  expect(refsOf(profileFragments(ctx, profile, { baseUrl: 'https://forum.example.com' }))).toEqual([
    'github:ada',
  ]);
});

it('reviews the decoded account claim and keeps linked repositories out of matching', () => {
  const repo = 'https://github.com/widgetmaker/widgets';
  const fragments = profileFragments(
    ctx,
    {
      id: 12,
      username: 'reader',
      bio_raw: [
        String.raw`[me](https://github.com/ada\-writer) and [a library I use][library]`,
        '',
        `[library]: ${repo}`,
      ].join('\n'),
    },
    { baseUrl: 'https://forum.example.com' },
  );
  expect(refsOf(fragments)).toEqual(['github:ada-writer']);
  expect(fragments).toContainEqual(expect.objectContaining({ field: 'url', value: repo }));
  const forum = forumIdentity(
    '12',
    'reader',
    fragments.map((f) => [f.field, f.value, f.verified]),
  );
  expect(blockingKeys(forum).map((k) => k.value)).not.toContain('github:widgetmaker');
  for (const login of ['ada', 'widgetmaker']) {
    expect(scorePair(forum, githubIdentity('321', login)).decision).toBe('ignore');
  }
  expect(scorePair(forum, githubIdentity('123', 'ada-writer'))).toMatchObject({
    tier: 'probabilistic',
    decision: 'review',
  });
});

it('reviews a reference link destination without matching people named in its label or notes', () => {
  const profile = {
    id: 12,
    username: 'forum-user',
    bio_raw: [
      '[my github.com/editor profile][home]',
      '',
      '[home]: https://github.com/ada',
      '[draft]: https://github.com/maintainer',
    ].join('\n'),
  };
  const fragments = profileFragments(ctx, profile, { baseUrl: 'https://forum.example.com' });
  expect(refsOf(fragments)).toEqual(['github:ada']);
  const forum = forumIdentity(
    '12',
    profile.username,
    fragments.map((f) => [f.field, f.value, f.verified]),
  );
  expect(scorePair(forum, githubIdentity('123', 'ada'))).toMatchObject({
    tier: 'probabilistic',
    decision: 'review',
    forcedReview: expect.arrayContaining(['xref_unverified_one_sided_claim']),
  });
  for (const login of ['editor', 'maintainer']) {
    expect(scorePair(forum, githubIdentity('321', login)).decision).toBe('ignore');
  }
});

/**
 * An `sso-v2:` ref is a *mutual* self-claim that the deterministic tier acts on
 * without an anchor, a penalty or a human, so the one thing that must never
 * happen is a member minting one for themselves. Everything a member can type —
 * a custom user field, a website slot, a bio — goes through `canonicalUrl` and
 * comes out as `github:`/`twitter:`/`linkedin:`/`site:`, and a value shaped
 * like a ref is not a URL at all.
 */
describe('a member cannot write themselves an sso ref', () => {
  const hostile = [
    'sso:discourse_connect:emp-4471',
    'sso-v2:discourse_connect:emp-4471',
    'sso-v2:oidc:1042',
    'sso-v2:okta:emp.4471',
    'https://forum.example.com/sso-v2:okta:emp-4471',
    'sso-v2://okta/emp-4471',
    '@sso-v2:okta:emp-4471',
  ];

  it('not through a custom user field, whatever the field is labelled', () => {
    // The control: the same call on an ordinary value really does emit a ref,
    // so an empty list below is the guard holding and not the plumbing missing.
    expect(
      userFieldFragments(ctx, '12', { '1': 'torvalds' }, { '1': 'GitHub username' }).map(
        (f) => f.value,
      ),
    ).toEqual(['github:torvalds']);
    for (const value of hostile) {
      for (const label of ['GitHub username', 'SSO', 'Employee id', 'Website']) {
        const refs = userFieldFragments(ctx, '12', { '1': value }, { '1': label }).map(
          (f) => f.value,
        );
        expect(refs.filter((r) => /^sso(?:-v2)?:/.test(r))).toEqual([]);
      }
    }
  });

  it('not through the website slot or the bio', () => {
    const control = profileFragments(
      ctx,
      { id: 12, username: 'ada', website: 'https://ada.example.net' },
      { baseUrl: 'https://forum.example.com' },
    ).map((f) => f.value);
    expect(control).toContain('https://ada.example.net');
    for (const value of hostile) {
      const refs = profileFragments(
        ctx,
        { id: 12, username: 'ada', website: value, bio_raw: `me: ${value}` },
        { baseUrl: 'https://forum.example.com' },
      ).map((f) => f.value);
      expect(refs.filter((r) => /^sso(?:-v2)?:/.test(r))).toEqual([]);
    }
  });
});

describe('scope tokens in linear time', () => {
  it('keeps an estate exactly as configured, and encodes it without rescanning', () => {
    // An estate is identity, not a slug: `--Acme Okta--` and `acme-okta` are
    // two estates, so neither is rewritten into the other.
    expect(ssoScope({ baseUrl: 'https://f.example', idp: '--Acme Okta--' }).idp).toBe(
      '--Acme Okta--',
    );
    expect(ssoScope({ baseUrl: 'https://f.example', idp: '!!!' }).idp).toBe('!!!');
    const idp = `x${'-'.repeat(100_000)}x`;
    const started = performance.now();
    const scope = ssoScope({ baseUrl: 'https://f.example', idp });
    const ref = ssoRef('oidc', 'Subject-1', scope.idp);
    expect(performance.now() - started).toBeLessThan(250);
    expect(scope.idp).toBe(idp);
    expect(ref).toBe(`sso-v2:oidc@${idp}:Subject-1`);
  });
});
