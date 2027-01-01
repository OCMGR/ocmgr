import { describe, expect, it } from 'vitest';
import { candidatePairs, claimKeyValue, keyId, slackAccountKeys } from '../src/blocking.js';
import { handleStem, nameKey } from '../src/normalise/index.js';
import {
  DEFAULT_SCORING,
  emailSourceCounts,
  emailSourceKey,
  logit,
  rarityScale,
  scorePair,
  sigmoid,
} from '../src/score.js';
import type { Identity, SignalName } from '../src/types.js';
import { ident, type ObsSpec } from './helpers.js';

const sig = (b: ReturnType<typeof scorePair>, s: SignalName) => {
  const r = b.signals.find((x) => x.signal === s);
  if (r === undefined) throw new Error(`no ${s} row`);
  return r;
};

describe('maths', () => {
  it('sigmoid and logit are inverses', () => {
    expect(sigmoid(logit(0.92))).toBeCloseTo(0.92, 10);
    expect(sigmoid(0)).toBe(0.5);
  });
  it('rarity scaling follows max(0.4, 1 − log10(n)/3)', () => {
    expect(rarityScale(undefined, 0.4)).toBe(1);
    expect(rarityScale(1, 0.4)).toBe(1);
    expect(rarityScale(10, 0.4)).toBeCloseTo(2 / 3, 10);
    expect(rarityScale(40, 0.4)).toBeCloseTo(0.466, 2);
    expect(rarityScale(1_000_000, 0.4)).toBe(0.4);
  });
});

describe('deterministic tier', () => {
  it('links verified equal emails across sources at 0.99', () => {
    const a = ident('sl', 'slack', [['email', 'jane@acme.com', { verified: true }]]);
    const b = ident('gh', 'github', [['email', 'Jane@Acme.com', { verified: true }]]);
    const r = scorePair(a, b);
    expect(r).toMatchObject({
      tier: 'deterministic',
      rule: 'verified_email',
      decision: 'auto',
      p: 0.99,
      pinned: false,
    });
    expect(r.evidence[0]).toContain('jane@acme.com');
  });

  it('never links on a role mailbox, even when verified', () => {
    const a = ident('sl', 'slack', [['email', 'info@acme.com', { verified: true }]]);
    const b = ident('gh', 'github', [['email', 'info@acme.com', { verified: true }]]);
    const r = scorePair(a, b);
    expect(r.tier).toBe('probabilistic');
    expect(r.guards).toContain('verified_email: role_mailbox');
    // and the probabilistic email signal ignores it too
    expect(sig(r, 'email').outcome).toBe('missing');
    expect(r.decision).toBe('ignore');
  });

  it('never links deterministically when the email sits on >2 identities in one population', () => {
    const a = ident('sl', 'slack', [['email', 'shared@acme.com', { verified: true }]]);
    const b = ident('gh', 'github', [['email', 'shared@acme.com', { verified: true }]]);
    const emailSourceCounts = new Map([[emailSourceKey('conn-slack', 'shared@acme.com'), 3]]);
    const r = scorePair(a, b, { emailSourceCounts });
    expect(r.tier).toBe('probabilistic');
    expect(r.guards).toContain('verified_email: email_on_gt2_in_slack');
    expect(sig(r, 'email').outcome).toBe('agree');
    expect(r.decision).toBe('review'); // −3.5 + 5.0 → 0.82
  });

  /**
   * The cap is about a shared mailbox inside one workspace, so it is counted
   * per population. Counting per source *kind* would spend that budget on the
   * same person's address in separate Slack workspaces and let a duplicate
   * account in either workspace block an unrelated link.
   */
  it('counts the cap per population, so a second workspace keeps its own headroom', () => {
    const a = ident('sl', 'slack', [['email', 'jane@acme.com', { verified: true }]], {
      connectionId: 'conn-cohort',
    });
    const b = ident('gh', 'github', [['email', 'jane@acme.com', { verified: true }]]);
    const twoWorkspaces = new Map([
      [emailSourceKey('conn-cohort', 'jane@acme.com'), 2],
      [emailSourceKey('conn-inc', 'jane@acme.com'), 1],
    ]);
    expect(scorePair(a, b, { emailSourceCounts: twoWorkspaces })).toMatchObject({
      tier: 'deterministic',
      rule: 'verified_email',
    });
    // …and the guard still fires when one population really does hold three.
    const shared = new Map([[emailSourceKey('conn-cohort', 'jane@acme.com'), 3]]);
    expect(scorePair(a, b, { emailSourceCounts: shared }).guards).toContain(
      'verified_email: email_on_gt2_in_slack',
    );
  });

  /**
   * A pair scored through the pure `scorePair` with no connection on either
   * side falls back to one population per source kind.
   */
  it('falls back to the source kind when no connection is named', () => {
    const bare = (id: string, source: 'slack' | 'github'): Identity => ({
      ...ident(id, source, [['email', 'shared@acme.com', { verified: true }]]),
      connectionId: '' as unknown as string,
    });
    const counts = new Map([[emailSourceKey('slack', 'shared@acme.com'), 3]]);
    const r = scorePair(bare('sl', 'slack'), bare('gh', 'github'), {
      emailSourceCounts: counts,
    });
    expect(r.guards).toContain('verified_email: email_on_gt2_in_slack');
  });

  /**
   * The cap asks how many *accounts* hold an address here, and a
   * population may be one place read by two connections — the `slack` Web API
   * connection and the `slack-export` ZIP of the same workspace, pinned to one
   * `teamId`. Every account in such a workspace is two identity rows by
   * construction, so counting rows would put an ordinary account at the cap
   * before any mailbox was shared at all.
   */
  describe('emailSourceCounts', () => {
    const withEmail = (
      id: string,
      connectionId: string,
      externalId: string,
      population?: string,
    ): Identity => ({
      ...ident('x', 'slack', [['email', 'jane@acme.com', { verified: true }]], {
        connectionId,
        externalId,
      }),
      id,
      ...(population !== undefined ? { populationKey: population } : {}),
    });

    it('counts one workspace read twice as one account', () => {
      const counts = emailSourceCounts([
        withEmail('api', 'conn-api', 'U1', 'slack:T0123'),
        withEmail('zip', 'conn-zip', 'U1', 'slack:T0123'),
      ]);
      expect(counts.get(emailSourceKey('slack:T0123', 'jane@acme.com'))).toBe(1);
    });

    it('gives two workspaces one account each', () => {
      const counts = emailSourceCounts([
        withEmail('a', 'conn-cohort', 'U1'),
        withEmail('b', 'conn-inc', 'U9'),
      ]);
      expect(counts.get(emailSourceKey('conn-cohort', 'jane@acme.com'))).toBe(1);
      expect(counts.get(emailSourceKey('conn-inc', 'jane@acme.com'))).toBe(1);
    });

    it('counts a mailbox shared by two accounts in one workspace as two', () => {
      const counts = emailSourceCounts([
        withEmail('a', 'conn-api', 'U1', 'slack:T0123'),
        withEmail('a2', 'conn-zip', 'U1', 'slack:T0123'),
        withEmail('b', 'conn-api', 'U2', 'slack:T0123'),
        withEmail('b2', 'conn-zip', 'U2', 'slack:T0123'),
      ]);
      expect(counts.get(emailSourceKey('slack:T0123', 'jane@acme.com'))).toBe(2);
    });

    /**
     * The guard must still fire for a third account in the same workspace,
     * however many connections read it.
     */
    it('still catches a genuinely shared mailbox, and does not fire below the cap', () => {
      const accounts = (n: number): Identity[] =>
        Array.from({ length: n }, (_, k) => [
          withEmail(`api-${k}`, 'conn-api', `U${k}`, 'slack:T0123'),
          withEmail(`zip-${k}`, 'conn-zip', `U${k}`, 'slack:T0123'),
        ]).flat();
      const gh = ident('gh', 'github', [['email', 'jane@acme.com', { verified: true }]]);
      const one = {
        ...ident('sl', 'slack', [['email', 'jane@acme.com', { verified: true }]], {
          connectionId: 'conn-api',
          externalId: 'U0',
        }),
        populationKey: 'slack:T0123',
      };
      expect(
        scorePair(one, gh, { emailSourceCounts: emailSourceCounts(accounts(2)) }),
      ).toMatchObject({ tier: 'deterministic', rule: 'verified_email' });
      expect(
        scorePair(one, gh, { emailSourceCounts: emailSourceCounts(accounts(3)) }).guards,
      ).toContain('verified_email: email_on_gt2_in_slack');
    });

    it('counts commit emails too, and an address twice on one identity once', () => {
      const i: Identity = {
        ...ident('gh', 'github', [
          ['email', 'Jane@Acme.com', { verified: true }],
          ['commit_email', 'jane@acme.com'],
        ]),
      };
      expect(emailSourceCounts([i]).get(emailSourceKey('conn-github', 'jane@acme.com'))).toBe(1);
    });
  });

  it('does not fire when either non-CSV side is unverified', () => {
    const a = ident('sl', 'slack', [['email', 'jane@acme.com', { verified: true }]]);
    const b = ident('gh', 'github', [['email', 'jane@acme.com']]);
    const r = scorePair(a, b);
    expect(r.tier).toBe('probabilistic');
    expect(sig(r, 'email')).toMatchObject({ outcome: 'agree', weight: 5.0, anchor: true });
    // −3.5 + email 5.0 + domain-only 0.5 = 2.0
    expect(r.p).toBeCloseTo(sigmoid(2.0), 6);
    expect(r.decision).toBe('review');
  });

  it('does not fire on the same source', () => {
    const a = ident('sl1', 'slack', [['email', 'jane@acme.com', { verified: true }]]);
    const b = ident('sl2', 'slack', [['email', 'jane@acme.com', { verified: true }]]);
    const r = scorePair(a, b);
    expect(r.tier).toBe('probabilistic');
    expect(sig(r, 'same_source').weight).toBe(-1.0);
  });

  describe('CSV', () => {
    it('links only via a verified email on the other side', () => {
      const csv = ident('csv', 'csv', [['email', 'jane@acme.com']]);
      const verified = ident('sl', 'slack', [['email', 'jane@acme.com', { verified: true }]]);
      const unverified = ident('gh', 'github', [['email', 'jane@acme.com']]);
      expect(scorePair(csv, verified)).toMatchObject({
        tier: 'deterministic',
        rule: 'verified_email',
      });
      const r = scorePair(csv, unverified);
      expect(r.tier).toBe('probabilistic');
      expect(r.guards).toContain('verified_email: csv_requires_verified_other_side');
    });

    it('never links via commit email or cross-reference', () => {
      const csv = ident('csv', 'csv', [
        ['email', 'jane@acme.com'],
        ['url', 'https://github.com/janedoe'],
      ]);
      const gh = ident('gh', 'github', [['commit_email', 'jane@acme.com']], {
        externalId: 'janedoe',
      });
      const r = scorePair(csv, gh);
      expect(r.tier).toBe('probabilistic');
      expect(r.guards).toContain('xref: restricted_source_only_via_verified_email');
    });

    it('a pushed generic row with no verified email cannot cross-reference its way in (ADR 0008)', () => {
      // What `/community/v1/source/{id}/user` writes from `user.github.value`:
      // a caller-asserted `github:<login>`, which is exactly what the real
      // GitHub identity claims to be.
      const pushed = ident('gen', 'generic', [
        ['email', 'jane@acme.com'],
        ['xref', 'github:janedoe'],
      ]);
      const gh = ident('gh', 'github', [['name', 'Jane Doe']], { externalId: 'janedoe' });
      const r = scorePair(pushed, gh);
      expect(r.tier).toBe('probabilistic');
      expect(r.decision).not.toBe('auto');
      expect(r.guards).toContain('xref: restricted_source_only_via_verified_email');
      // A verified but unrelated address does not verify the profile claim.
      const trusted = ident('gen', 'generic', [
        ['email', 'jane@acme.com', { verified: true }],
        ['xref', 'github:janedoe'],
      ]);
      expect(scorePair(trusted, gh).decision).toBe('review');
    });

    it('a trusted push links an identical untrusted-push address, in either order (F-members-20)', () => {
      const trusted = ident(
        'signin',
        'generic',
        [['email', 'hannah@example.com', { verified: true }]],
        {
          connectionId: 'conn-trusted',
        },
      );
      const untrusted = ident(
        'rsvp',
        'generic',
        [
          ['email', 'hannah@example.com'],
          ['name', 'Hannah Novak'],
        ],
        { connectionId: 'conn-meetup' },
      );
      for (const [a, b] of [
        [trusted, untrusted],
        [untrusted, trusted],
      ] as const) {
        expect(scorePair(a, b)).toMatchObject({
          tier: 'deterministic',
          rule: 'verified_email',
          decision: 'auto',
        });
      }
      // One generic population: two rows of one source, never linked here.
      const sameSource = { ...untrusted, connectionId: 'conn-trusted' };
      expect(scorePair(trusted, sameSource).tier).toBe('probabilistic');
      // Two untrusted pushes: nobody verified the address.
      const otherRsvp = { ...untrusted, id: 'rsvp-2', connectionId: 'conn-other' };
      expect(scorePair(untrusted, otherRsvp).decision).not.toBe('auto');
      // An untrusted push against another source kind still goes to review.
      const slack = ident('sl', 'slack', [['email', 'hannah@example.com', { verified: true }]]);
      expect(scorePair(slack, untrusted).decision).not.toBe('auto');
      // A per-registration row stays gated against every other connection.
      const registration = { ...untrusted, perRegistrationIds: true as const };
      expect(scorePair(trusted, registration).decision).not.toBe('auto');
    });

    it.each(['enrichment:pdl', 'enrichment:mcp:people.example'])(
      'a bought profile from %s never auto-links (ADR 0027)',
      (provenance) => {
        // PDL/Apollo supply a `url` on the member's `enrichment` identity,
        // written `verified: false`. Neither verified-email nor `xref` may
        // merge two people on a provider's guess.
        const bought = ident(
          'enr',
          'enrichment',
          [
            ['url', 'https://www.linkedin.com/in/ada-lovelace'],
            ['company', 'Acme'],
          ],
          { externalId: provenance },
        );
        const forum = ident('d1', 'discourse', [
          ['profile_url', 'https://www.linkedin.com/in/ada-lovelace'],
          ['name', 'Ada Lovelace'],
          ['company', 'Acme'],
        ]);
        const r = scorePair(bought, forum);
        expect(r.tier).toBe('probabilistic');
        expect(r.decision).not.toBe('auto');
        expect(r.guards).toContain('xref: restricted_source_only_via_verified_email');
        // A community source's one-sided claim also needs corroboration.
        const gh = ident('gh', 'github', [['url', 'https://www.linkedin.com/in/ada-lovelace']]);
        expect(scorePair(gh, forum).decision).toBe('review');
      },
    );

    it('a "verified" cross-reference on a bought profile is not self-verification (ADR 0027)', () => {
      // `add_identity_fragment` lets a caller mark an `enrichment:<provider>`
      // fragment verified. A provider's guess is still a guess: it must not
      // become a pinned, guard-free merge into whoever owns the profile.
      const bought = ident('enr', 'enrichment', [['xref', 'github:janedoe', { verified: true }]], {
        externalId: 'enrichment:pdl',
      });
      const gh = ident('gh', 'github', [], { externalId: 'janedoe' });
      for (const [a, b] of [
        [bought, gh],
        [gh, bought],
      ] as const) {
        const r = scorePair(a, b);
        expect(r.rule).not.toBe('self_verified');
        expect(r.pinned).toBe(false);
        expect(r.decision).not.toBe('auto');
      }
    });

    it('never auto-links an enrichment identity probabilistically either', () => {
      // Holds even if the provider vocabulary widens past the six profile
      // fields the adapters emit.
      const bought = ident('enr', 'enrichment', [
        ['name', 'Jane Doe'],
        ['email', 'jane@gmail.com'],
      ]);
      const gh = ident('gh', 'github', [
        ['name', 'Jane Doe'],
        ['handle', 'janedoe'],
        ['email', 'jane@gmail.com'],
      ]);
      const r = scorePair(bought, gh);
      expect(r.p).toBeGreaterThanOrEqual(DEFAULT_SCORING.autoLinkThreshold);
      expect(r.decision).toBe('review');
      expect(r.forcedReview).toEqual(['enrichment_source']);
    });

    it('never auto-links probabilistically, even on an unverified email match', () => {
      const csv = ident('csv', 'csv', [
        ['name', 'Jane Doe'],
        ['email', 'jane@gmail.com'],
      ]);
      const gh = ident('gh', 'github', [
        ['name', 'Jane Doe'],
        ['handle', 'janedoe'],
        ['email', 'jane@gmail.com'],
      ]);
      const r = scorePair(csv, gh);
      expect(r.tier).toBe('probabilistic');
      expect(r.p).toBeGreaterThanOrEqual(DEFAULT_SCORING.autoLinkThreshold);
      expect(r.anchors).toContain('email');
      expect(r.decision).toBe('review');
      expect(r.forcedReview).toEqual(['csv_source']);
    });

    it('two CSV rows never link deterministically and carry no same-source penalty', () => {
      const a = ident('c1', 'csv', [['email', 'jane@acme.com']]);
      const b = ident('c2', 'csv', [['email', 'jane@acme.com']]);
      const r = scorePair(a, b);
      expect(r.tier).toBe('probabilistic');
      expect(sig(r, 'same_source').outcome).toBe('missing');
    });
  });

  it.each(['generic', 'enrichment', 'csv'] as const)(
    '%s cannot use a caller-supplied commit email to bypass its trust restriction',
    (source) => {
      const caller = ident('caller', source, [['commit_email', 'jane@acme.com']]);
      const verified = ident('sl', 'slack', [['email', 'jane@acme.com', { verified: true }]]);
      for (const [a, b] of [
        [caller, verified],
        [verified, caller],
      ] as const) {
        const result = scorePair(a, b);
        expect(result.tier).toBe('probabilistic');
        expect(result.decision).not.toBe('auto');
        expect(result.guards).toContain('commit_email: restricted_source_only_via_verified_email');
      }
    },
  );

  it('links a commit email equal to a verified profile email', () => {
    const gh = ident('gh', 'github', [['commit_email', 'jane@acme.com']]);
    const sl = ident('sl', 'slack', [['email', 'jane@acme.com', { verified: true }]]);
    expect(scorePair(gh, sl)).toMatchObject({
      tier: 'deterministic',
      rule: 'commit_email',
      decision: 'auto',
    });
    const disc = ident('dc', 'discourse', [['email', 'jane@acme.com']]);
    const r = scorePair(gh, disc);
    expect(r.tier).toBe('probabilistic');
    expect(r.guards).toContain('commit_email: other_side_unverified');
  });

  it('decodes a GitHub noreply commit email into a cross-reference to the login', () => {
    const commits = ident('gh-commits', 'discourse', [
      ['commit_email', '123+JaneDoe@users.noreply.github.com'],
    ]);
    const gh = ident('gh', 'github', [['handle', 'JaneDoe']], { externalId: 'JaneDoe' });
    expect(scorePair(commits, gh)).toMatchObject({ tier: 'probabilistic', decision: 'review' });
  });

  it('reviews an uncorroborated cross-reference to the profile that is the target', () => {
    const sl = ident('sl', 'slack', [['url', 'https://github.com/JaneDoe']]);
    const gh = ident('gh', 'github', [], { externalId: 'janedoe' });
    const r = scorePair(sl, gh);
    expect(r).toMatchObject({ tier: 'probabilistic', decision: 'review' });
    expect(r.evidence[0]).toContain('github:janedoe');
  });

  it('demotes an ambiguous cross-reference target to the probabilistic xref signal', () => {
    const sl = ident('sl', 'slack', [['xref', 'github:janedoe']]);
    const gh = ident('gh', 'github', [], { externalId: 'janedoe' });
    // Three *claimants*, which is what the guard counts: people who merely
    // pasted the ref carry the bare `url` value and never the claim twin.
    const r = scorePair(sl, gh, {
      keyCounts: new Map([[keyId('url', claimKeyValue('github:janedoe')), 3]]),
    });
    expect(r.tier).toBe('probabilistic');
    expect(r.guards).toContain('xref: ambiguous_target_n=3');
    expect(sig(r, 'xref')).toMatchObject({ outcome: 'agree', weight: 5.0, anchor: false });
    expect(r.anchors).not.toContain('xref');
    expect(r.decision).toBe('review');
  });

  it('never links on a cross-reference that came out of message text', () => {
    // Same ref, same target, different provenance: `xref` is a claim about
    // oneself and needs review; `xref_mention` was seen in prose and links
    // nothing. The signal row is emitted so the review card can
    // say the two met, at zero weight and without anchoring.
    const gh = ident('gh', 'github', [['handle', 'janedoe']], { externalId: 'janedoe' });
    const claim = ident('claim', 'slack', [['xref', 'github:janedoe']]);
    expect(scorePair(claim, gh)).toMatchObject({ tier: 'probabilistic', decision: 'review' });

    const mention = ident('mention', 'slack', [['xref_mention', 'github:janedoe']]);
    const r = scorePair(mention, gh);
    expect(r.tier).toBe('probabilistic');
    expect(r.guards).toEqual([]);
    expect(sig(r, 'xref')).toMatchObject({
      outcome: 'agree',
      variant: 'mention',
      weight: 0,
      anchor: false,
    });
    expect(r.anchors).toEqual([]);
    expect(r.decision).toBe('ignore');
  });

  it('does not treat a shared document on an absolute DNS name as a person', () => {
    const url = 'https://docs.google.com./document/d/1';
    const a = ident('a', 'slack', [
      ['url', url],
      ['name', 'Alice Nguyen'],
    ]);
    for (const [field, value] of [
      ['url', url],
      ['xref', 'site:docs.google.com./document/d/1'],
    ] as const) {
      const b = ident('b', 'discourse', [
        [field, value],
        ['name', 'Alice Nguyen'],
      ]);
      const result = scorePair(a, b);
      expect(result.decision).not.toBe('auto');
      expect(sig(result, 'shared_url').outcome).toBe('missing');
    }
  });

  it('does not let a mention stand in for the profile ref in shared_url either', () => {
    // Two people pasting the same third-party link is not evidence about
    // either of them, and `shared_url` is an anchor.
    const a = ident('a', 'slack', [['xref_mention', 'site:janedoe.dev']]);
    const b = ident('b', 'discourse', [['xref_mention', 'site:janedoe.dev']]);
    const r = scorePair(a, b);
    expect(sig(r, 'shared_url').outcome).toBe('missing');
    expect(r.anchors).toEqual([]);
  });

  it('puts a mention of an ordinary page the other side lists on the card too', () => {
    // The card must explain both ways a mention can meet a claimed URL. A
    // `site:` ref carried as a profile `url` is neither in `self` nor in
    // `xrefs`, but still explains the shared `url` blocking key at zero weight.
    const mention = ident('m', 'slack', [['xref_mention', 'site:janedoe.dev/about']]);
    const listed = ident('l', 'discourse', [['url', 'https://janedoe.dev/about']]);
    const r = scorePair(mention, listed);
    expect(r.tier).toBe('probabilistic');
    expect(sig(r, 'xref')).toMatchObject({ outcome: 'agree', variant: 'mention', weight: 0 });
    expect(sig(r, 'shared_url').outcome).toBe('missing');
    expect(r.anchors).toEqual([]);
    expect(r.decision).toBe('ignore');
  });

  it('pins a self-verified cross-reference regardless of guards', () => {
    const self = ident('self', 'self', [['xref', 'github:janedoe', { verified: true }]]);
    const gh = ident('gh', 'github', [], { externalId: 'janedoe' });
    const r = scorePair(self, gh, {
      keyCounts: new Map([[keyId('url', claimKeyValue('github:janedoe')), 50]]),
    });
    expect(r).toMatchObject({
      tier: 'deterministic',
      rule: 'self_verified',
      pinned: true,
      decision: 'auto',
    });
  });

  /**
   * The `sso` rule handles a mutual claim, not a cross-reference: the `xref`
   * rule skips a ref both sides claim to be. An identity provider naming the
   * same subject twice can bridge two forums with no address on either side.
   */
  describe('one identity provider, two accounts', () => {
    const forum = (id: string, connection: string, ref: string): Identity =>
      ident(id, 'discourse', [['xref', ref]], { connectionId: connection });

    it('links two forums on the subject alone', () => {
      const r = scorePair(
        forum('a', 'conn-forum-a', 'sso-v2:okta:emp-4471'),
        forum('b', 'conn-forum-b', 'sso-v2:OKTA:emp-4471'),
      );
      expect(r).toMatchObject({ tier: 'deterministic', rule: 'sso', decision: 'auto' });
      expect(r.pinned).toBe(false);
      expect(r.evidence[0]).toContain('sso-v2:okta:emp-4471');
    });

    it('does not link across providers, or on a uid short enough to be a row number', () => {
      expect(
        scorePair(
          forum('a', 'conn-forum-a', 'sso-v2:okta:emp-4471'),
          forum('b', 'conn-forum-b', 'sso-v2:auth0:emp-4471'),
        ).tier,
      ).toBe('probabilistic');
      expect(
        scorePair(
          forum('a', 'conn-forum-a', 'sso-v2:okta:7'),
          forum('b', 'conn-forum-b', 'sso-v2:okta:7'),
        ).tier,
      ).toBe('probabilistic');
    });

    it('declines a subject more than two identities claim, and records the agreement', () => {
      const keyCounts = new Map([[keyId('url', claimKeyValue('sso-v2:okta:emp-4471')), 4]]);
      const r = scorePair(
        forum('a', 'conn-forum-a', 'sso-v2:okta:emp-4471'),
        forum('b', 'conn-forum-b', 'sso-v2:okta:emp-4471'),
        { keyCounts },
      );
      expect(r.tier).toBe('probabilistic');
      expect(r.guards).toContain('sso: ambiguous_target_n=4');
      expect(sig(r, 'xref')).toMatchObject({
        outcome: 'agree',
        variant: 'sso_subject',
        anchor: true,
        weight: DEFAULT_SCORING.weights.xref.agree,
      });
      // Not a shared third-party page: both sides *are* the subject.
      expect(sig(r, 'shared_url').outcome).toBe('missing');
    });

    it('never links a CSV row on one, whatever the row says (ADR 0008)', () => {
      const csv = ident('cs', 'csv', [['xref', 'sso-v2:okta:emp-4471']]);
      const r = scorePair(csv, forum('b', 'conn-forum-b', 'sso-v2:okta:emp-4471'));
      expect(r.tier).toBe('probabilistic');
      expect(r.guards).toContain('sso: restricted_source_only_via_verified_email');
    });
  });

  it('forces review when a deterministic link would exceed the cluster cap', () => {
    const a = ident('sl', 'slack', [['email', 'jane@acme.com', { verified: true }]]);
    const b = ident('gh', 'github', [['email', 'jane@acme.com', { verified: true }]]);
    const r = scorePair(a, b, { clusterSizeA: 5, clusterSizeB: 4 });
    expect(r).toMatchObject({ tier: 'deterministic', decision: 'review' });
    expect(r.forcedReview[0]).toMatch(/cluster_size 9 > 8/);
  });
});

describe('probabilistic signals', () => {
  it('name-only evidence never auto-links, however rare', () => {
    const a = ident('a', 'slack', [['name', 'Xiomara Quintanilla-Featherstonehaugh']]);
    const b = ident('b', 'github', [['name', 'Xiomara Quintanilla-Featherstonehaugh']]);
    const r = scorePair(a, b);
    expect(r.anchors).toEqual([]);
    expect(r.decision).not.toBe('auto');
    // Even with the weight forced past the threshold the anchor gate holds.
    const loud = {
      ...DEFAULT_SCORING,
      weights: { ...DEFAULT_SCORING.weights, name: { ...DEFAULT_SCORING.weights.name, equal: 20 } },
    };
    const r2 = scorePair(a, b, {}, loud);
    expect(r2.p).toBeGreaterThan(0.99);
    expect(r2.decision).toBe('review');
    expect(r2.forcedReview).toContain('no_anchor');
  });

  it('caps single-token name equality at the similar weight', () => {
    const single = scorePair(
      ident('a', 'slack', [['name', 'Michael']]),
      ident('b', 'github', [['name', 'michael']]),
    );
    expect(sig(single, 'name')).toMatchObject({
      outcome: 'agree',
      variant: 'single_token',
      rawWeight: DEFAULT_SCORING.weights.name.similar,
      weight: DEFAULT_SCORING.weights.name.similar,
    });
    expect(single.decision).toBe('ignore');
    const full = scorePair(
      ident('a', 'slack', [['name', 'Michael Smith']]),
      ident('b', 'github', [['name', 'Michael Smith']]),
    );
    expect(sig(full, 'name')).toMatchObject({ variant: 'equal', rawWeight: 4.0 });
    // A shared handle, single first name and email local need more evidence:
    // an unscaled +4.0 name weight would let homonyms auto-link.
    const r = scorePair(
      ident('a', 'discourse', [
        ['handle', 'mkapanadze'],
        ['name', 'Mariam'],
        ['email', 'mkapanadze@gmail.com'],
      ]),
      ident('b', 'github', [
        ['handle', 'mkapanadze46'],
        ['name', 'Mariam'],
      ]),
      { keyCounts: new Map([[keyId('handle_stem', 'mkapanadze'), 8]]) },
    );
    expect(r.decision).toBe('review');
    expect(r.p).toBeLessThan(DEFAULT_SCORING.autoLinkThreshold);
  });

  it('a hard disagree forces review even with an anchor and high p', () => {
    const a = ident('a', 'slack', [
      ['name', 'Jane Doe'],
      ['handle', 'janedoe'],
      ['avatar_hash', '0000000000000000'],
    ]);
    const b = ident('b', 'github', [
      ['name', 'Mary Jones'],
      ['handle', 'janedoe'],
      ['avatar_hash', '0000000000000000'],
    ]);
    const r = scorePair(a, b);
    expect(r.hardDisagree).toBe(true);
    // −3.5 + 3.5 − 3.0 + 4.0 = 1.0 → 0.73: review on p alone.
    expect(r.decision).toBe('review');
    const r2 = scorePair(a, b, { llm: 'same' });
    // +2.0 → 3.0 → 0.95, but the hard disagree still blocks auto.
    expect(r2.p).toBeGreaterThan(0.92);
    expect(r2.decision).toBe('review');
    expect(r2.forcedReview).toContain('hard_disagree');
  });

  it('applies rarity scaling to name and handle but not to other signals', () => {
    const a = ident('a', 'slack', [
      ['name', 'John Smith'],
      ['handle', 'jsmith'],
      ['location_city', 'London'],
    ]);
    const b = ident('b', 'github', [
      ['name', 'John Smith'],
      ['handle', 'jsmith'],
      ['location_city', 'London'],
    ]);
    const keyCounts = new Map([
      [keyId('name_key', 'john smith'), 40],
      [keyId('handle_stem', 'jsmith'), 40],
    ]);
    const r = scorePair(a, b, { keyCounts });
    expect(sig(r, 'name')).toMatchObject({ rawWeight: 4.0, rarityN: 40 });
    expect(sig(r, 'name').weight).toBeCloseTo(1.86, 2);
    expect(sig(r, 'handle').weight).toBeCloseTo(1.63, 2);
    expect(sig(r, 'location').weight).toBe(0.7);
  });

  it('scores avatar by hamming distance and ignores non-photo avatars', () => {
    const near = scorePair(
      ident('a', 'slack', [['avatar_hash', 'ffffffffffffffff']]),
      ident('b', 'github', [['avatar_hash', 'fffffffffffffff0']]),
    );
    expect(sig(near, 'avatar')).toMatchObject({ outcome: 'agree', weight: 4.0, anchor: true });
    const far = scorePair(
      ident('a', 'slack', [['avatar_hash', 'ffffffffffffffff']]),
      ident('b', 'github', [['avatar_hash', 'ffffffffffffff00']]),
    );
    expect(sig(far, 'avatar')).toMatchObject({ outcome: 'agree', weight: 1.5 });
    const off = scorePair(
      ident('a', 'slack', [['avatar_hash', 'ffffffffffffffff']]),
      ident('b', 'github', [['avatar_hash', '0000000000000000']]),
    );
    expect(sig(off, 'avatar')).toMatchObject({
      outcome: 'disagree',
      weight: DEFAULT_SCORING.weights.avatar.disagree,
    });
    const identicon = scorePair(
      ident('a', 'slack', [
        ['avatar_hash', 'ffffffffffffffff'],
        ['avatar_kind', 'identicon'],
      ]),
      ident('b', 'github', [['avatar_hash', 'ffffffffffffffff']]),
    );
    expect(sig(identicon, 'avatar').outcome).toBe('missing');
  });

  it('matches email local part against handle stem', () => {
    const r = scorePair(
      ident('a', 'slack', [['email', 'jane.doe@gmail.com']]),
      ident('b', 'github', [['handle', 'JaneDoe']]),
    );
    expect(sig(r, 'email_local_handle')).toMatchObject({
      outcome: 'agree',
      weight: DEFAULT_SCORING.weights.email_local_handle.equal,
      anchor: false,
    });
  });

  it('scores domain only with name, and disagrees on different corporate domains', () => {
    const withName = scorePair(
      ident('a', 'slack', [
        ['email', 'jane@acme.com'],
        ['name', 'Jane Doe'],
      ]),
      ident('b', 'github', [
        ['email', 'jdoe@acme.com'],
        ['name', 'Jane Doe'],
      ]),
    );
    expect(sig(withName, 'domain')).toMatchObject({ outcome: 'agree', weight: 2.0 });
    const only = scorePair(
      ident('a', 'slack', [['email', 'jane@acme.com']]),
      ident('b', 'github', [['email', 'jdoe@acme.com']]),
    );
    expect(sig(only, 'domain')).toMatchObject({ outcome: 'agree', weight: 0.5 });
    const freemail = scorePair(
      ident('a', 'slack', [['email', 'jane@gmail.com']]),
      ident('b', 'github', [['email', 'jdoe@gmail.com']]),
    );
    expect(sig(freemail, 'domain').outcome).toBe('missing');
    const differ = scorePair(
      ident('a', 'slack', [['email', 'jane@acme.com']]),
      ident('b', 'github', [['email', 'jane@other.com']]),
    );
    expect(sig(differ, 'domain')).toMatchObject({ outcome: 'disagree', weight: -0.3 });
  });

  it('scores location, joined window, bio and shared non-self URL', () => {
    const r = scorePair(
      ident('a', 'slack', [
        ['location_city', 'Berlin'],
        ['location_country', 'DE'],
        ['joined_at', '2026-03-01T00:00:00Z'],
        ['bio', 'Staff engineer at Acme building developer tools and CLIs'],
        ['url', 'https://janedoe.dev/'],
        ['profile_url', 'https://acme.slack.com/team/U1'],
      ]),
      ident(
        'b',
        'github',
        [
          ['location_city', 'berlin'],
          ['location_country', 'de'],
          ['joined_at', '2026-03-20T00:00:00Z'],
          ['bio', 'Staff engineer at Acme, building developer tools & CLIs'],
          ['url', 'https://janedoe.dev'],
          ['url', 'https://github.com/janedoe'],
        ],
        { externalId: 'janedoe' },
      ),
    );
    expect(sig(r, 'location')).toMatchObject({ variant: 'city', weight: 0.7 });
    // `joined<=30d` is worth nothing on the fixture (empirical LLR 0.15) so it
    // carries weight 0; the row is still emitted so the LLR table can see it.
    expect(sig(r, 'joined')).toMatchObject({ variant: 'joined<=30d', weight: 0 });
    expect(sig(r, 'bio')).toMatchObject({ outcome: 'agree', weight: 2.0 });
    expect(sig(r, 'shared_url')).toMatchObject({ outcome: 'agree', weight: 3.0, anchor: true });
    expect(sig(r, 'shared_url').evidence[0]).toContain('site:janedoe.dev');
    expect(r.anchors).toEqual(['shared_url']);
  });

  it('does not count a profile that one side *is* as a shared URL', () => {
    // A lists B's GitHub profile: the xref remains review evidence, not a shared URL.
    const r = scorePair(
      ident('a', 'slack', [['url', 'https://github.com/janedoe']], {}),
      ident('b', 'github', [['url', 'https://github.com/janedoe']], { externalId: 'janedoe' }),
    );
    expect(r.decision).toBe('review');
    expect(sig(r, 'xref').outcome).toBe('agree');
    expect(sig(r, 'shared_url').outcome).toBe('missing');
  });

  it('penalises same-source pairs by −1.0', () => {
    const r = scorePair(
      ident('a', 'slack', [['name', 'Jane Doe']]),
      ident('b', 'slack', [['name', 'Jane Doe']]),
    );
    expect(sig(r, 'same_source')).toMatchObject({ outcome: 'disagree', weight: -1.0 });
    expect(sig(r, 'same_source').evidence[0]).toBe('both on slack population conn-slack');
  });

  /**
   * The penalty means "one person does not usually hold two
   * accounts *here*", and *here* is a workspace or a forum — not a connector.
   * Two Slack workspaces are two populations and a person with one account in
   * each is the ordinary case, but so is a homonym: the waiver therefore asks
   * for one agreement the name does not predict before it lifts the penalty.
   */
  describe('two connections of one kind', () => {
    const cohort = (obs: ObsSpec[]) => ident('a', 'slack', obs, { connectionId: 'conn-cohort' });
    const inc = (obs: ObsSpec[]) => ident('b', 'slack', obs, { connectionId: 'conn-inc' });

    it('does not penalise a pair something beyond the name corroborates', () => {
      const r = scorePair(
        cohort([
          ['name', 'Jane Doe'],
          ['avatar_hash', 'ffffffffffffffff'],
        ]),
        inc([
          ['name', 'Jane Doe'],
          ['avatar_hash', 'fffffffffffffff0'],
        ]),
      );
      expect(sig(r, 'same_source')).toMatchObject({ outcome: 'missing', weight: 0 });
      expect(sig(r, 'same_source').evidence[0]).toContain('avatar');
      expect(sig(r, 'same_source').evidence[0]).toContain('conn-cohort');
    });

    it('still penalises a pair whose only agreement is the name', () => {
      const r = scorePair(cohort([['name', 'Jane Doe']]), inc([['name', 'Jane Doe']]));
      expect(sig(r, 'same_source')).toMatchObject({ outcome: 'disagree', weight: -1.0 });
      expect(sig(r, 'same_source').evidence[0]).toContain('the name is all that agrees');
    });

    /**
     * Two connections are two populations only when they are two
     * *places*. The `slack` Web API connector and a `slack-export` ZIP of the
     * same workspace are one place read twice — pinned to one `teamId`, they
     * share a `populationKey`, and the pair pays the penalty exactly as two
     * accounts on one connection do.
     */
    it('treats two connections naming one Slack team as one population', () => {
      const withTeam = (i: Identity): Identity => ({ ...i, populationKey: 'slack:T0123' });
      const r = scorePair(
        withTeam(
          cohort([
            ['name', 'Jane Doe'],
            ['avatar_hash', 'ffffffffffffffff'],
          ]),
        ),
        withTeam(
          inc([
            ['name', 'Jane Doe'],
            ['avatar_hash', 'ffffffffffffffff'],
          ]),
        ),
      );
      expect(sig(r, 'same_source')).toMatchObject({ outcome: 'disagree', weight: -1.0 });
      expect(sig(r, 'same_source').evidence[0]).toBe('both on slack population slack:T0123');
    });

    /** Two teams are two populations however many connections read each one. */
    it('keeps two Slack teams apart when both are pinned', () => {
      const r = scorePair(
        { ...cohort([['name', 'Jane Doe']]), populationKey: 'slack:T0123' },
        { ...inc([['name', 'Jane Doe']]), populationKey: 'slack:T0999' },
      );
      expect(sig(r, 'same_source').evidence[0]).toContain('slack:T0123 and slack:T0999');
    });

    /**
     * A handle the name predicts is the name again, so it cannot
     * be the corroboration — which is what keeps a `jdoe`/`jdoe` homonym across
     * two workspaces paying the penalty.
     */
    it('does not count a name-derived handle as corroboration', () => {
      const obs: ObsSpec[] = [
        ['name', 'Jane Doe'],
        ['handle', 'jdoe'],
      ];
      expect(sig(scorePair(cohort(obs), inc(obs)), 'same_source')).toMatchObject({
        outcome: 'disagree',
        weight: -1.0,
      });
      const unrelated: ObsSpec[] = [
        ['name', 'Jane Doe'],
        ['handle', 'quartzfox'],
      ];
      expect(sig(scorePair(cohort(unrelated), inc(unrelated)), 'same_source')).toMatchObject({
        outcome: 'missing',
        weight: 0,
      });
    });

    it('penalises every same-kind pair when the waiver is off', () => {
      const r = scorePair(
        cohort([
          ['name', 'Jane Doe'],
          ['avatar_hash', 'ffffffffffffffff'],
        ]),
        inc([
          ['name', 'Jane Doe'],
          ['avatar_hash', 'ffffffffffffffff'],
        ]),
        {},
        {
          ...DEFAULT_SCORING,
          sameSourceWaiver: { ...DEFAULT_SCORING.sameSourceWaiver, enabled: false },
        },
      );
      expect(sig(r, 'same_source')).toMatchObject({ outcome: 'disagree', weight: -1.0 });
    });
  });

  /**
   * One workspace read by the `slack` Web API connection and by a
   * `slack-export` ZIP holds one identity row per connection for every account
   * — the unique index is on `(connection_id, external_id)`. When both are
   * pinned to one `teamId`, a person's own two rows are not two accounts.
   * They link on the account id alone: the archive is a snapshot, so its
   * display name and avatar may differ, and it carries no address at all.
   */
  describe('one account read by two connections', () => {
    const drifted = (id: string, connectionId: string, name: string, avatar: string) => ({
      ...ident(
        id,
        'slack',
        [
          ['handle', 'quartzfox'],
          ['name', name],
          ['avatar_hash', avatar],
        ],
        { connectionId, externalId: 'U0123ABCD' },
      ),
      populationKey: 'slack:T0123ABCD',
    });
    /** The realistic pair: same `U…`, an older display name, another photo. */
    const api = drifted('api', 'conn-api', 'Jane Doe-Smith', 'ffffffffffffffff');
    const zip = drifted('zip', 'conn-zip', 'Jane Doe', '0f0f0f0f0f0f0f0f');

    it('links automatically, in either order', () => {
      for (const r of [scorePair(api, zip), scorePair(zip, api)]) {
        expect(r).toMatchObject({
          tier: 'deterministic',
          rule: 'same_account',
          decision: 'auto',
          pinned: false,
        });
        expect(r.evidence[0]).toContain('U0123ABCD');
      }
    });

    it('meets as a candidate when nothing else about it agrees', () => {
      const keys = slackAccountKeys([api, { ...zip, observations: [] }]);
      expect(candidatePairs([api, zip], keys).pairs).toHaveLength(1);
    });

    it.each([
      ['a placeholder account ID', { externalId: 'unknown' }],
      ['a username as the account ID', { externalId: 'alex.smith' }],
      ['a made-up account ID', { externalId: 'USER00001' }],
      ['a made-up word as the account ID', { externalId: 'UNASSIGNED' }],
      ['a blank workspace ID', { populationKey: 'slack:   ' }],
      ['a workspace ID that is not one', { populationKey: 'slack:acme' }],
    ])('does not take %s for one account', (_name, wrong) => {
      const [a, b] = [
        { ...api, ...wrong },
        { ...zip, ...wrong },
      ];
      expect(slackAccountKeys([a, b])).toEqual([]);
      const r = scorePair(a, b);
      expect(r.tier).toBe('probabilistic');
      expect(sig(r, 'same_source')).toMatchObject({ outcome: 'disagree', weight: -1.0 });
    });

    it('does not compare one ID in two workspaces, or in one that nobody named', () => {
      const other = { ...zip, populationKey: 'slack:T0999ABCD' };
      expect(candidatePairs([api, other], slackAccountKeys([api, other])).pairs).toEqual([]);
      const { populationKey: _drop, ...unnamed } = zip;
      expect(slackAccountKeys([unnamed])).toEqual([]);
    });

    /** Another source with a pinned team keeps its own rules, without the penalty. */
    it('charges no same-source penalty on another source', () => {
      const generic = (i: ReturnType<typeof drifted>) => ({
        ...i,
        sourceKind: 'generic' as const,
        populationKey: 'teams:T0123',
      });
      const r = scorePair(generic(api), generic(zip));
      expect(r.tier).toBe('probabilistic');
      expect(sig(r, 'same_source')).toMatchObject({ outcome: 'missing', weight: 0 });
      expect(sig(r, 'same_source').evidence[0]).toContain('read by two connections');
      expect(sig(r, 'same_source').evidence[0]).toContain('U0123ABCD');
    });

    /** Two *different* accounts in the same pinned workspace still pay it. */
    it('still penalises two accounts in the same pinned workspace', () => {
      const other = {
        ...drifted('zip2', 'conn-zip', 'Jane Doe', '0f0f0f0f0f0f0f0f'),
        externalId: 'U0999ABCD',
      };
      expect(sig(scorePair(api, other), 'same_source')).toMatchObject({
        outcome: 'disagree',
        weight: -1.0,
      });
    });

    /**
     * And the waiver needs the pin. Unpinned, the population is the connection
     * id, `external_id` is unique inside one of those, and the pair is the
     * cross-population case — so nothing derived can reach the waiver, and a
     * mis-pinned `teamId` can only waive pairs whose Slack user ids are equal,
     * which one Slack org cannot mint twice.
     */
    it('does not waive on the external id alone', () => {
      const unpinned = (i: ReturnType<typeof drifted>) => {
        const { populationKey: _drop, ...rest } = i;
        return rest;
      };
      const r = scorePair(unpinned(api), unpinned(zip));
      expect(r.tier).toBe('probabilistic');
      expect(sig(r, 'same_source').evidence[0]).toContain('different populations');
    });

    /** Same connection, same id, is one row: never a pair, and never waived. */
    it('does not waive a pair that names one connection', () => {
      const r = scorePair(api, { ...zip, connectionId: 'conn-api' });
      expect(sig(r, 'same_source')).toMatchObject({ outcome: 'disagree', weight: -1.0 });
    });
  });

  it('falls back to the source kind for an identity with no connection id', () => {
    // A hand-built identity without connection metadata keeps the penalty.
    const bare = (id: string) => ({
      ...ident(id, 'slack', [['name', 'Jane Doe']]),
      connectionId: '' as unknown as string,
    });
    const r = scorePair(bare('a'), bare('b'));
    expect(sig(r, 'same_source')).toMatchObject({ outcome: 'disagree', weight: -1.0 });
    expect(sig(r, 'same_source').evidence[0]).toBe('both on slack');
  });

  /**
   * Half a pair with no connection id is the case a stand-in value gets wrong.
   * Standing the source kind in for the missing one makes `slack` unequal to
   * `conn-cohort`, which reads as two connections — so an identity naming no
   * connection could waive the pair's −1.0 penalty. Unknown on either side is
   * one source, never two.
   */
  it('does not read a missing connection id as a second connection', () => {
    const bare = {
      ...ident('a', 'slack', [
        ['name', 'Jane Doe'],
        ['avatar_hash', 'ffffffffffffffff'],
      ]),
      connectionId: '' as unknown as string,
    };
    const known = ident(
      'b',
      'slack',
      [
        ['name', 'Jane Doe'],
        ['avatar_hash', 'ffffffffffffffff'],
      ],
      { connectionId: 'conn-cohort' },
    );
    for (const r of [scorePair(bare, known), scorePair(known, bare)]) {
      expect(sig(r, 'same_source')).toMatchObject({ outcome: 'disagree', weight: -1.0 });
    }
  });

  it('applies the LLM verdict without changing the tier', () => {
    const a = ident('a', 'slack', [['name', 'Jane Doe']]);
    const b = ident('b', 'github', [['name', 'Jane Doe']]);
    expect(sig(scorePair(a, b, { llm: 'same' }), 'llm').weight).toBe(2.0);
    expect(sig(scorePair(a, b, { llm: 'different' }), 'llm').weight).toBe(-2.0);
    expect(scorePair(a, b, { llm: 'same' }).tier).toBe('probabilistic');
  });

  it('forces review when the resulting cluster would exceed 8', () => {
    const a = ident('a', 'slack', [
      ['name', 'Jane Doe'],
      ['handle', 'janedoe'],
      ['avatar_hash', '0000000000000000'],
    ]);
    const b = ident('b', 'github', [
      ['name', 'Jane Doe'],
      ['handle', 'janedoe'],
      ['avatar_hash', '0000000000000000'],
    ]);
    expect(scorePair(a, b).decision).toBe('auto');
    const r = scorePair(a, b, { clusterSizeA: 4, clusterSizeB: 5 });
    expect(r.decision).toBe('review');
    expect(r.forcedReview[0]).toMatch(/cluster_size/);
  });

  it('is deterministic and symmetric in p', () => {
    const a = ident('a', 'slack', [
      ['name', 'Jane Doe'],
      ['handle', 'janedoe'],
      ['email', 'jane@acme.com'],
    ]);
    const b = ident('b', 'github', [
      ['name', 'J. Doe'],
      ['handle', 'jane_doe'],
      ['email', 'jd@acme.com'],
    ]);
    expect(scorePair(a, b)).toEqual(scorePair(a, b));
    expect(scorePair(a, b).p).toBeCloseTo(scorePair(b, a).p, 10);
  });

  it('produces evidence strings per fired signal', () => {
    const r = scorePair(
      ident('a', 'slack', [
        ['name', 'Jane Doe'],
        ['handle', 'janedoe'],
      ]),
      ident('b', 'github', [
        ['name', 'Jane Doe'],
        ['handle', 'janedoe'],
      ]),
    );
    expect(r.evidence).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^name: /),
        expect.stringMatching(/^handle: /),
      ]),
    );
    for (const s of r.signals) {
      if (s.outcome !== 'missing') expect(s.evidence.length).toBeGreaterThan(0);
    }
  });
});

describe('activity, temporal and company', () => {
  const shape = (weeks: number[], topics: string[] = [], first?: number) => ({
    first: first ?? (weeks.length > 0 ? (weeks[0] as number) * WEEK : undefined),
    weeks,
    topics,
  });
  const WEEK = 7 * 86_400_000;

  it('agrees when two identities were active in the same weeks', () => {
    const a = ident('a', 'slack', [['name', 'Jane Doe']]);
    const b = ident('b', 'github', [['name', 'Jane Doe']]);
    const r = scorePair(a, b, {
      activity: new Map([
        ['a', shape([100, 101, 102, 103])],
        ['b', shape([101, 102, 103, 104])],
      ]),
    });
    expect(sig(r, 'activity')).toMatchObject({ outcome: 'agree', variant: 'jaccard>=0.5' });
    expect(sig(r, 'activity').weight).toBe(2.5);
  });

  it('treats one side with no activity as missing, never as a disagreement', () => {
    const r = scorePair(ident('a', 'slack', []), ident('b', 'github', []), {
      activity: new Map([['a', shape([100, 101, 102])]]),
    });
    expect(sig(r, 'activity').outcome).toBe('missing');
  });

  it('will not agree on a single coincident week', () => {
    const r = scorePair(ident('a', 'slack', []), ident('b', 'github', []), {
      activity: new Map([
        ['a', shape([100])],
        ['b', shape([100])],
      ]),
    });
    // Union of 1 is under `minWeeks`: a jaccard of 1.0 here is a coincidence.
    expect(sig(r, 'activity').outcome).toBe('missing');
  });

  it('records disjoint weeks at weight 0 rather than penalising them', () => {
    const r = scorePair(ident('a', 'slack', []), ident('b', 'github', []), {
      activity: new Map([
        ['a', shape([100, 101])],
        ['b', shape([300, 301])],
      ]),
    });
    expect(sig(r, 'activity')).toMatchObject({
      outcome: 'disagree',
      variant: 'no_shared_week',
      weight: 0,
    });
  });

  it('falls back to the first activity when no join date is published', () => {
    const start = Date.parse('2026-03-01T00:00:00Z');
    const a = ident('a', 'slack', [['name', 'Jane Doe']]);
    const b = ident('b', 'slack', [['name', 'Jane Doe']]);
    const r = scorePair(a, b, {
      activity: new Map([
        ['a', shape([], [], start)],
        ['b', shape([], [], start + 3 * 86_400_000)],
      ]),
    });
    expect(sig(r, 'joined')).toMatchObject({
      outcome: 'agree',
      variant: 'first_activity<=7d',
      weight: 1.5,
    });
    expect(sig(r, 'joined').evidence[0]).toContain('first activity');
  });

  it('prices a stated join date and a proxy under different variants', () => {
    const a = ident('a', 'github', [['joined_at', '2026-03-01T00:00:00Z']]);
    const b = ident('b', 'github', [['joined_at', '2026-03-04T00:00:00Z']]);
    expect(sig(scorePair(a, b), 'joined').variant).toBe('joined<=7d');
  });

  it('keeps only the earliest of many stated join dates', () => {
    // An append-only source that re-states the join on every page must not turn
    // one fact into a cross product.
    const a = ident('a', 'slack', [
      ['joined_at', '2026-03-01T00:00:00Z'],
      ['joined_at', '2026-06-01T00:00:00Z'],
    ]);
    const b = ident('b', 'slack', [['joined_at', '2026-06-03T00:00:00Z']]);
    expect(sig(scorePair(a, b), 'joined').outcome).toBe('missing');
  });

  it('gives no weight to a start date a tenth of the source shares', () => {
    const at = Date.parse('2023-06-03T00:00:00Z');
    const week = Math.floor(at / WEEK);
    const a = ident('a', 'slack', [['joined_at', new Date(at).toISOString()]]);
    const b = ident('b', 'slack', [['joined_at', new Date(at + 86_400_000).toISOString()]]);
    const r = scorePair(a, b, { joinWindowShare: new Map([[`slack:${week}`, 0.13]]) });
    expect(sig(r, 'joined')).toMatchObject({ variant: 'joined_mass_window', weight: 0 });
    expect(sig(r, 'joined').evidence[1]).toContain('13.0%');
  });

  it('agrees on a stated employer whatever its legal form', () => {
    const a = ident('a', 'github', [['company', '@Acme']]);
    const b = ident('b', 'csv', [['company', 'Acme Technologies, Inc.']]);
    expect(sig(scorePair(a, b), 'company')).toMatchObject({
      outcome: 'agree',
      variant: 'equal',
      weight: 2.0,
    });
  });

  it('does not read "Freelance" on both sides as a shared employer', () => {
    const both = (value: string) =>
      scorePair(
        ident('a', 'github', [
          ['name', 'Ines Delacroix'],
          ['company', value],
        ]),
        ident('b', 'slack', [
          ['name', 'Ines Delacroix'],
          ['company', value],
        ]),
      );
    expect(sig(both('Freelance'), 'company').outcome).toBe('missing');
    expect(sig(both('Self-Employed'), 'company').outcome).toBe('missing');
    // An employer whose name merely contains one of those words is still one.
    expect(sig(both('Student Beans'), 'company')).toMatchObject({
      outcome: 'agree',
      variant: 'equal',
    });
  });

  /**
   * `normaliseLoc` strips everything that is not a letter or a digit, so a
   * country written as an emoji flag or a dash normalises to "". Carrying that
   * would bypass `locationSignal`'s `missing` guard and create a -1.0
   * disagreement evidenced as `countries differ:  vs `.
   */
  it('treats an unreadable location as missing, not as a disagreement', () => {
    const r = scorePair(
      ident('a', 'slack', [
        ['name', 'Ines Delacroix'],
        ['location_country', '\u{1F1EC}\u{1F1E7}'],
      ]),
      ident('b', 'github', [
        ['name', 'Ines Delacroix'],
        ['location_country', '\u2014'],
      ]),
    );
    expect(sig(r, 'location')).toMatchObject({ outcome: 'missing', weight: 0 });
    // And a readable country beside an unreadable one is still just missing.
    const half = scorePair(
      ident('c', 'slack', [['location_country', '\u{1F1EC}\u{1F1E7}']]),
      ident('d', 'github', [['location_country', 'United Kingdom']]),
    );
    expect(sig(half, 'location').outcome).toBe('missing');
  });

  it('records differing employers at weight 0: people change jobs', () => {
    const a = ident('a', 'github', [['company', 'Acme']]);
    const b = ident('b', 'csv', [['company', 'Globex']]);
    expect(sig(scorePair(a, b), 'company')).toMatchObject({ outcome: 'disagree', weight: 0 });
  });

  it('records shared activity topics but believes nothing (empirical LLR −0.26)', () => {
    const r = scorePair(ident('a', 'slack', []), ident('b', 'github', []), {
      activity: new Map([
        ['a', shape([100, 101], ['billing', 'webhooks'])],
        ['b', shape([100, 101], ['billing', 'webhooks'])],
      ]),
    });
    expect(sig(r, 'topic')).toMatchObject({ outcome: 'agree', weight: 0 });
    expect(sig(r, 'topic').evidence[0]).toContain('billing');
  });

  it('is the third independent signal a name-derived handle pair needs', () => {
    const obs = (): ObsSpec[] => [
      ['name', 'Jane Doe'],
      ['handle', 'janedoe'],
    ];
    const a = ident('a', 'slack', obs());
    const b = ident('b', 'github', obs());
    const alone = scorePair(a, b);
    expect(alone.decision).toBe('review');
    expect(alone.forcedReview).toContain('handle_derived_from_name');
    const withActivity = scorePair(a, b, {
      activity: new Map([
        ['a', shape([100, 101, 102, 103])],
        ['b', shape([101, 102, 103, 104])],
      ]),
    });
    expect(withActivity.forcedReview).not.toContain('handle_derived_from_name');
    expect(withActivity.decision).toBe('auto');
  });
});

describe('degenerate inputs', () => {
  it('scores a pair with no usable observations at the bare prior', () => {
    const empty = ident('a', 'slack', [
      ['name', ''],
      ['handle', '   '],
      ['email', ''],
      ['bio', 'short'],
    ]);
    const r = scorePair(empty, ident('b', 'github', []));
    expect(r.tier).toBe('probabilistic');
    expect(r.logit).toBeCloseTo(DEFAULT_SCORING.prior, 12);
    expect(r.p).toBeCloseTo(sigmoid(DEFAULT_SCORING.prior), 12);
    expect(r.decision).toBe('ignore');
    expect(r.signals.every((s) => s.outcome === 'missing')).toBe(true);
    expect(r.evidence).toEqual([]);
  });

  it('treats two identities with identical observations as the same person', () => {
    const obs: Parameters<typeof ident>[2] = [
      ['name', 'Xiomara Quintanilla'],
      ['handle', 'xquintanilla'],
      ['email', 'xiomara@acme.com', { verified: true }],
    ];
    const r = scorePair(ident('a', 'slack', obs), ident('b', 'github', obs));
    expect(r.tier).toBe('deterministic');
    expect(r.rule).toBe('verified_email');
    expect(r.decision).toBe('auto');
  });

  it('does not link an identity to itself through the reflexive signals', () => {
    // Nothing calls scorePair(x, x) — candidatePairs only emits a < b — but the
    // reflexive case must not manufacture a deterministic hit out of the
    // identity's own profile refs, or a self-pair would auto-link at 0.99.
    const x = ident('a', 'github', [
      ['name', 'Xiomara Quintanilla'],
      ['handle', 'xquintanilla'],
      ['email', 'xiomara@acme.com', { verified: true }],
      ['profile_url', 'https://github.com/xquintanilla'],
      ['xref', 'github:xquintanilla'],
    ]);
    const r = scorePair(x, x);
    expect(r.tier).toBe('probabilistic');
    expect(sig(r, 'xref').outcome).toBe('missing');
    expect(sig(r, 'shared_url').outcome).toBe('missing');
    expect(sig(r, 'same_source').weight).toBe(DEFAULT_SCORING.weights.same_source.penalty);
  });

  it('matches unicode names across scripts and survives pathological lengths', () => {
    const r = scorePair(
      ident('a', 'slack', [['name', 'José Núñez']]),
      ident('b', 'github', [['name', 'Jose Nunez']]),
    );
    expect(sig(r, 'name')).toMatchObject({ outcome: 'agree', variant: 'equal' });

    const long = 'Ω'.repeat(4_000);
    const r2 = scorePair(
      ident('a', 'slack', [
        ['name', `${long} ${long}`],
        ['handle', 'h'.repeat(4_000)],
        ['bio', 'b'.repeat(20_000)],
      ]),
      ident('b', 'github', [
        ['name', `${long} ${long}`],
        ['handle', 'h'.repeat(4_000)],
        ['bio', 'b'.repeat(20_000)],
      ]),
    );
    expect(r2.p).toBeGreaterThan(0.9);
    expect(Number.isFinite(r2.logit)).toBe(true);
  });
});

describe('view cache', () => {
  it('scores repeated pairings of one identity identically', () => {
    // scorePair caches the per-identity view weakly; the same identity object
    // appears in as many pairs as it has candidates, and every one of them must
    // score as if the view had been built fresh.
    const a = ident('a', 'slack', [
      ['name', 'Xiomara Quintanilla'],
      ['handle', 'xquintanilla'],
      ['email', 'xiomara@acme.com'],
    ]);
    const b = ident('b', 'github', [
      ['name', 'Xiomara Quintanilla'],
      ['handle', 'xquintanilla'],
    ]);
    const c = ident('c', 'discourse', [['name', 'Someone Else']]);
    const first = scorePair(a, b);
    scorePair(a, c);
    scorePair(c, a);
    const again = scorePair(a, b);
    expect(again).toEqual(first);
    // A different identity object with the same content is scored on its own.
    const clone = ident('a2', 'slack', [
      ['name', 'Xiomara Quintanilla'],
      ['handle', 'xquintanilla'],
      ['email', 'xiomara@acme.com'],
    ]);
    expect(scorePair(clone, b).p).toBeCloseTo(first.p, 12);
  });
});

/**
 * Two independently strong agreeing signal families can outweigh the −1.0
 * same-source penalty. The gate uses `p` recomputed without that penalty;
 * the stored score and weights retain it.
 */
/**
 * A same-workspace pair with an identical display name and a shared handle
 * stem. `extra` is added to both identities.
 */
const hookdeckPair = (name: string, handleA: string, handleB: string, extra: ObsSpec[] = []) => {
  const counts = new Map([
    [keyId('handle_stem', handleStem(handleA) ?? ''), 2],
    [keyId('name_key', nameKey(name, 1) ?? ''), 2],
  ]);
  return scorePair(
    ident(`${handleA}-a`, 'slack', [['name', name], ['handle', handleA], ...extra]),
    ident(`${handleB}-b`, 'slack', [['name', name], ['handle', handleB], ...extra]),
    { keyCounts: counts },
  );
};

describe('same-source waiver', () => {
  /**
   * Every forced-review rule writes gate evidence, so these cases isolate the
   * waiver's lines rather than asking whether all gate evidence is absent.
   */
  const waiverGate = (r: ReturnType<typeof scorePair>): string[] =>
    r.gate.filter((g) => g.startsWith('same_source_'));

  it('waives the penalty for a same-source duplicate on handle + name', () => {
    // Two accounts in one workspace share a display name and a pseudonym.
    // A name-built handle such as `prince.mishra` counts with the name as one
    // family; a trailing number incurs its own penalty. `nightowl.dev` shares
    // a stem through a vanity suffix, which does neither.
    const r = hookdeckPair('Prince Mishra', 'nightowl', 'nightowl.dev');
    expect(sig(r, 'handle')).toMatchObject({ outcome: 'agree', variant: 'equal' });
    expect(sig(r, 'name')).toMatchObject({ outcome: 'agree', variant: 'equal' });
    expect(sig(r, 'same_source')).toMatchObject({ outcome: 'disagree', weight: -1.0 });
    // The stored score is still the honest one: the waiver moves the gate, not `p`.
    expect(r.p).toBeCloseTo(0.904, 3);
    expect(r.decision).toBe('auto');
    expect(r.forcedReview).toEqual([]);
    expect(r.gate).toHaveLength(1);
    expect(r.gate[0]).toMatch(/^same_source_waived_by_two_anchors: handle \+ name /);
    expect(r.evidence.some((e) => e.startsWith('gate: same_source_waived'))).toBe(true);
    // The anchor requirement is untouched: the handle is what makes it eligible.
    expect(r.anchors).toEqual(['handle']);
  });

  it('never waives on a name agreement alone, however rare the name', () => {
    const name = 'Xiomara Quintanilla-Featherstonehaugh';
    const a = ident('a', 'slack', [['name', name]]);
    const b = ident('b', 'slack', [['name', name]]);
    const r = scorePair(a, b);
    expect(r.decision).not.toBe('auto');
    expect(waiverGate(r)).toEqual([]);
    // Even with the name weight forced past the threshold: one family is not two,
    // and `name` is still not an anchor.
    const loud = {
      ...DEFAULT_SCORING,
      weights: { ...DEFAULT_SCORING.weights, name: { ...DEFAULT_SCORING.weights.name, equal: 20 } },
    };
    const r2 = scorePair(a, b, {}, loud);
    expect(r2.p).toBeGreaterThan(0.99);
    expect(r2.decision).toBe('review');
    expect(r2.forcedReview).toContain('no_anchor');
    expect(waiverGate(r2)).toEqual([]);
  });

  it('does not waive on a merely similar handle beside an equal name', () => {
    const counts = new Map([
      [keyId('handle_stem', 'mkapanadze'), 2],
      [keyId('handle_stem', 'mkapanadzy'), 2],
      [keyId('name_key', nameKey('Mariam Kapanadze', 1) ?? ''), 2],
    ]);
    const r = scorePair(
      ident('a', 'slack', [
        ['name', 'Mariam Kapanadze'],
        ['handle', 'mkapanadze'],
      ]),
      ident('b', 'slack', [
        ['name', 'Mariam Kapanadze'],
        ['handle', 'mkapanadzy'],
      ]),
      { keyCounts: counts },
    );
    expect(sig(r, 'handle')).toMatchObject({ outcome: 'agree', variant: 'similar' });
    expect(waiverGate(r)).toEqual([]);
    expect(r.decision).toBe('review');
  });

  it('does not waive when the agreeing values are common in the workspace', () => {
    // handle-equal + name-equal, but both keys are on 40 identities: ×0.47 each.
    // p 0.817, and 0.924 without the penalty — a waiver that ignored rarity
    // would auto-link a same-source homonym here.
    const counts = new Map([
      [keyId('handle_stem', 'jsmith'), 40],
      [keyId('name_key', nameKey('John Smith', 1) ?? ''), 40],
    ]);
    const a = ident('a', 'slack', [
      ['name', 'John Smith'],
      ['handle', 'jsmith'],
      ['joined_at', '2026-02-01T00:00:00Z'],
    ]);
    const b = ident('b', 'slack', [
      ['name', 'John Smith'],
      ['handle', 'jsmith'],
      ['email', 'jsmith@acme.com'],
      ['joined_at', '2026-02-03T00:00:00Z'],
    ]);
    const r = scorePair(a, b, { keyCounts: counts });
    expect(r.p).toBeGreaterThan(DEFAULT_SCORING.reviewThreshold);
    expect(r.p).toBeLessThan(DEFAULT_SCORING.autoLinkThreshold);
    expect(waiverGate(r)).toEqual([]);
    expect(r.decision).toBe('review');
    // Dropping the rarity floor allows this pair's waiver only when the
    // name-derived handle collapse is off too: `jsmith` is this name's own
    // initial+last, so those two rows otherwise count as one family.
    const loose = {
      ...DEFAULT_SCORING,
      sameSourceWaiver: { ...DEFAULT_SCORING.sameSourceWaiver, minRarityScale: 0.4 },
      handleNameDependence: { ...DEFAULT_SCORING.handleNameDependence, enabled: false },
    };
    expect(scorePair(a, b, { keyCounts: counts }, loose).decision).toBe('auto');
  });

  it('keeps the CSV policy above the waiver', () => {
    const counts = new Map([
      [keyId('handle_stem', 'pmishra'), 2],
      [keyId('name_key', nameKey('Prince Mishra', 1) ?? ''), 2],
    ]);
    const r = scorePair(
      ident('a', 'csv', [
        ['name', 'Prince Mishra'],
        ['handle', 'pmishra'],
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]),
      ident('b', 'csv', [
        ['name', 'Prince Mishra'],
        ['handle', 'pmishra'],
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]),
      { keyCounts: counts },
    );
    expect(r.p).toBeGreaterThan(DEFAULT_SCORING.autoLinkThreshold);
    expect(r.decision).toBe('review');
    expect(r.forcedReview).toEqual(['csv_source']);
    // CSV pairs carry no same-source penalty, so there is nothing to waive.
    expect(sig(r, 'same_source').weight).toBe(0);
    expect(waiverGate(r)).toEqual([]);
  });

  it('leaves cross-source pairs and the disabled config alone', () => {
    const counts = new Map([
      [keyId('handle_stem', handleStem('prince.mishra') ?? ''), 2],
      [keyId('name_key', nameKey('Prince Mishra', 1) ?? ''), 2],
    ]);
    const cross = scorePair(
      ident('a', 'slack', [
        ['name', 'Prince Mishra'],
        ['handle', 'prince.mishra'],
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]),
      ident('b', 'github', [
        ['name', 'Prince Mishra'],
        ['handle', 'prince.mishra217'],
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]),
      { keyCounts: counts },
    );
    expect(cross.decision).toBe('auto');
    expect(cross.gate).toEqual([]); // no penalty to waive
    const off = {
      ...DEFAULT_SCORING,
      sameSourceWaiver: { ...DEFAULT_SCORING.sameSourceWaiver, enabled: false },
    };
    const same = scorePair(
      ident('a', 'slack', [
        ['name', 'Prince Mishra'],
        ['handle', 'prince.mishra'],
      ]),
      ident('b', 'slack', [
        ['name', 'Prince Mishra'],
        ['handle', 'prince.mishra217'],
      ]),
      { keyCounts: counts },
      off,
    );
    expect(same.decision).toBe('review');
    expect(same.gate).toEqual([]);
  });
});

/**
 * A name-derived handle is not independent evidence: `jsmith` says nothing
 * "John Smith" does not already say, and two John Smiths collide on both by
 * construction.
 *
 * The handle and name count as one family for the same-source waiver. A pair
 * resting on those two rows needs a third independent agreement to auto-link.
 * A pseudonym is untouched, because a pseudonym is real evidence.
 */
/**
 * The gate is a sequence of rules, not one number, and each of them can take a
 * pair `p` alone would auto-link. Every path owes a review card a transcript
 * explaining the decision.
 */
/**
 * `historyLimit` decides which of an identity's accumulated values a signal
 * still compares, so which four it keeps is a scoring decision. These are the
 * ordering rules the doc states, asserted through `scorePair` because that is
 * the only way in — the window is chosen inside `buildView`.
 */
/**
 * `email` and `commit_email` accumulate like every other field:
 * `emailSignal` is |a.emails| x |b.emails| and `emailLocalHandleSignal` is
 * that again against every handle, both ways. They are deliberately not
 * bounded by `historyLimit`, because dropping an old address would take a
 * deterministic verified-email link with it. Deduplication preserves the link.
 */
describe('email observations are addresses, not sightings', () => {
  const restated = (value: string, n: number, verifiedAt: number): ObsSpec[] =>
    Array.from(
      { length: n },
      (_, i) =>
        [
          'email',
          value,
          { verified: i === verifiedAt, at: `2026-0${(i % 9) + 1}-01T00:00:00Z` },
        ] as ObsSpec,
    );

  it('scores the same however many times a connector re-states one address', () => {
    const once = ident('a', 'slack', [['email', 'ines@acme.com', { verified: true }]]);
    const many = ident('a2', 'slack', restated('ines@acme.com', 20, 7));
    const b = ident('b', 'github', [['email', 'ines@acme.com', { verified: true }]]);
    const r1 = scorePair(once, b);
    const r2 = scorePair(many, b);
    // The verified sighting is the eighth of twenty; `verified` is OR-ed, so
    // the deterministic rule still fires and the tier does not depend on order.
    expect(r2.tier).toBe('deterministic');
    expect(r2.rule).toBe(r1.rule);
    expect(r2.p).toBe(r1.p);
    expect(r2.decision).toBe(r1.decision);
  });

  it('names each address once on the card, not once per sighting', () => {
    const a = ident('a', 'slack', [
      ...restated('ines@acme.com', 4, 0),
      // The same address again as a commit email: one address, two provenances.
      ['commit_email', 'ines@acme.com'],
    ]);
    const b = ident('b', 'github', [['email', 'ines.d@other.example', { verified: true }]]);
    const r = scorePair(a, b);
    expect(sig(r, 'email').evidence).toEqual([
      'emails differ: ines@acme.com vs ines.d@other.example',
    ]);
  });
});

describe('history window ordering', () => {
  const names = (specs: Array<[string, string]>): ObsSpec[] =>
    specs.map(([value, at]) => ['name', value, { at }] as ObsSpec);
  /** Does the window still hold `name`, judged by whether the pair matches on it? */
  const matches = (a: ObsSpec[], name: string): boolean =>
    scorePair(ident('a', 'slack', a), ident('b', 'github', [['name', name]])).signals.find(
      (r) => r.signal === 'name',
    )?.variant === 'equal';

  it('keeps the four most recent by observedAt, not by array order', () => {
    // Deliberately shuffled: the oldest value sits last in the array.
    const obs = names([
      ['Ines Delacroix-Whittard', '2026-05-01T00:00:00Z'],
      ['Ines Whittard', '2026-06-01T00:00:00Z'],
      ['Ines D. Whittard', '2026-04-01T00:00:00Z'],
      ['Ines Delacroix', '2026-03-01T00:00:00Z'],
      ['Ines Whittard-Bell', '2026-01-01T00:00:00Z'],
    ]);
    expect(matches(obs, 'Ines Delacroix')).toBe(true);
    expect(matches(obs, 'Ines Whittard-Bell')).toBe(false);
  });

  it('reads a timestamp as an instant, so an offset does not sort as text', () => {
    // `+05:00` is three hours *earlier* than the `Z` value it sorts after as a
    // string. Compared as text the newest four would be the wrong four.
    const obs = names([
      ['Ines Alpha', '2026-06-01T10:00:00Z'],
      ['Ines Bravo', '2026-06-01T09:00:00+05:00'],
      ['Ines Charlie', '2026-06-01T11:00:00Z'],
      ['Ines Delta', '2026-06-01T12:00:00Z'],
      ['Ines Echo', '2026-06-01T13:00:00Z'],
    ]);
    // Bravo is 04:00Z, the oldest of the five, so it is the one that falls out.
    expect(matches(obs, 'Ines Bravo')).toBe(false);
    expect(matches(obs, 'Ines Alpha')).toBe(true);
  });

  it('counts a repeated value from its latest sighting', () => {
    const obs = names([
      ['Ines Delacroix', '2026-01-01T00:00:00Z'],
      ['Ines Bravo', '2026-03-01T00:00:00Z'],
      ['Ines Charlie', '2026-04-01T00:00:00Z'],
      ['Ines Delta', '2026-05-01T00:00:00Z'],
      ['Ines Echo', '2026-06-01T00:00:00Z'],
      // The connector re-observed the old name: it is current again.
      ['Ines Delacroix', '2026-07-01T00:00:00Z'],
    ]);
    expect(matches(obs, 'Ines Delacroix')).toBe(true);
    expect(matches(obs, 'Ines Bravo')).toBe(false);
  });

  it('drops a value whose timestamp will not parse before one that will', () => {
    const obs = names([
      ['Ines Unreadable', 'not a date'],
      ['Ines Bravo', '2026-03-01T00:00:00Z'],
      ['Ines Charlie', '2026-04-01T00:00:00Z'],
      ['Ines Delta', '2026-05-01T00:00:00Z'],
      ['Ines Echo', '2026-06-01T00:00:00Z'],
    ]);
    expect(matches(obs, 'Ines Unreadable')).toBe(false);
    expect(matches(obs, 'Ines Bravo')).toBe(true);
  });

  it('breaks a tie on the later position in the array', () => {
    const at = '2026-06-01T00:00:00Z';
    const obs = names([
      ['Ines Alpha', at],
      ['Ines Bravo', at],
      ['Ines Charlie', at],
      ['Ines Delta', at],
      ['Ines Echo', at],
    ]);
    expect(matches(obs, 'Ines Alpha')).toBe(false);
    expect(matches(obs, 'Ines Echo')).toBe(true);
  });
});

describe('gate transcript and the waiver\u2019s weight floor', () => {
  it('records every rule that held an auto-link back, not just the two that move p', () => {
    // handle + name + avatar, cross-source: 3.5 + 4.0 + 4.0 - 3.5 = 8.0, p 0.9997.
    const obs: ObsSpec[] = [
      ['handle', 'zmbotwe'],
      ['name', 'Zanele Mbotwe'],
      ['avatar_hash', 'a1b2c3d4e5f60718'],
    ];
    const clean = scorePair(ident('a', 'slack', obs), ident('b', 'github', obs));
    expect(clean.decision).toBe('auto');
    expect(clean.gate).toEqual([]);

    const capped = scorePair(ident('a', 'slack', obs), ident('b', 'github', obs), {
      clusterSizeA: 5,
      clusterSizeB: 5,
    });
    expect(capped.forcedReview).toEqual(['cluster_size 10 > 8']);
    expect(capped.gate.join(' ')).toContain('cluster_size: linking these would make a member');
    expect(capped.evidence).toContain(`gate: ${capped.gate[0]}`);

    // ADR 0008, both classes.
    const csv = scorePair(ident('a', 'csv', obs), ident('b', 'github', obs));
    expect(csv.forcedReview).toEqual(['csv_source']);
    expect(csv.gate.join(' ')).toContain('ADR 0008');
    const generic = scorePair(ident('a', 'generic', obs), ident('b', 'github', obs));
    expect(generic.forcedReview).toEqual(['generic_unverified']);
    expect(generic.gate.join(' ')).toContain('generic_unverified');

    // A hard disagreement, with the signal responsible named.
    const hard = scorePair(
      ident('a', 'slack', [...obs, ['name', 'Zanele Mbotwe']]),
      ident('b', 'github', obs),
      { llm: 'different' },
      {
        ...DEFAULT_SCORING,
        weights: { ...DEFAULT_SCORING.weights, llm: { same: 2, different: 0 } },
      },
    );
    expect(hard.forcedReview).toContain('hard_disagree');
    expect(hard.gate.join(' ')).toContain('llm');
  });

  it('says no_anchor out loud, and names what would have counted', () => {
    // Name + corporate domain: p clears the threshold, nothing anchors it.
    const r = scorePair(
      ident('a', 'slack', [
        ['name', 'Zanele Mbotwe'],
        ['email', 'zanele@acme.com'],
        ['location_city', 'Cape Town'],
        ['company', 'Acme'],
      ]),
      ident('b', 'github', [
        ['name', 'Zanele Mbotwe'],
        ['email', 'zm@acme.com'],
        ['location_city', 'Cape Town'],
        ['company', 'Acme'],
      ]),
    );
    expect(r.p).toBeGreaterThanOrEqual(DEFAULT_SCORING.autoLinkThreshold);
    expect(r.forcedReview).toEqual(['no_anchor']);
    expect(r.gate.join(' ')).toContain('no_anchor:');
    expect(r.gate.join(' ')).toContain('shared_url');
    expect(r.evidence.some((e) => e.startsWith('gate: no_anchor'))).toBe(true);
  });

  it('carries the gate into evidence on a deterministic link too', () => {
    const a = ident('a', 'slack', [['email', 'zanele@acme.com', { verified: true }]]);
    const b = ident('b', 'github', [['email', 'zanele@acme.com', { verified: true }]]);
    const r = scorePair(a, b, { clusterSizeA: 5, clusterSizeB: 5 });
    expect(r.tier).toBe('deterministic');
    expect(r.decision).toBe('review');
    expect(r.gate.join(' ')).toContain('the verified_email rule matched');
    expect(r.evidence.some((e) => e.startsWith('gate: cluster_size'))).toBe(true);
  });

  /**
   * A row the model deliberately carries at weight 0 is recorded, not believed:
   * `avatar.disagree`, `activity.weak`, `joined<=30d`, the `joined` mass window
   * and `topic` are all in the breakdown so the LLR table can price them and
   * nothing else. Neither `independentAgreement` nor the waiver may let a
   * zeroed anchor family buy away the -1.0 same-source penalty at the gate.
   */
  it('will not waive the same-source penalty on a family carried at weight 0', () => {
    const counts = new Map([
      [keyId('handle_stem', 'zmbotwe'), 1],
      [keyId('name_key', nameKey('Zanele Mbotwe', 1) ?? ''), 1],
    ]);
    const obs: ObsSpec[] = [
      ['handle', 'zmbotwe'],
      ['name', 'Zanele Mbotwe'],
      ['avatar_hash', 'a1b2c3d4e5f60718'],
      ['location_city', 'Cape Town'],
    ];
    const a = ident('a', 'slack', obs);
    const b = ident('b', 'slack', obs);
    // Two configs whose logits are identical by construction: the same 3.0 sits
    // on the avatar in one and on the city in the other. Only one of them is an
    // anchor family, so the two runs differ in nothing except whether a second
    // family is present, and `p` cannot explain the difference.
    const base = {
      ...DEFAULT_SCORING,
      weights: {
        ...DEFAULT_SCORING.weights,
        handle: { ...DEFAULT_SCORING.weights.handle, equal: 1.5 },
        name: { ...DEFAULT_SCORING.weights.name, equal: 1.5 },
      },
    };
    const onAvatar = {
      ...base,
      weights: {
        ...base.weights,
        avatar: { near: 3.0, far: 0, disagree: 0 },
        location: { ...base.weights.location, city: 0 },
      },
    };
    const onCity = {
      ...base,
      weights: {
        ...base.weights,
        avatar: { near: 0, far: 0, disagree: 0 },
        location: { ...base.weights.location, city: 3.0 },
      },
    };

    // `zmbotwe` is this name's own initial+last, so handle and name are one
    // family. The agreeing avatar is the second, and it waives the penalty:
    // 0.818 with it, 0.924 without.
    const waived = scorePair(a, b, { keyCounts: counts }, onAvatar);
    expect(waived.p).toBeLessThan(DEFAULT_SCORING.autoLinkThreshold);
    expect(waived.decision).toBe('auto');
    expect(waived.gate.join(' ')).toContain('same_source_waived_by_two_anchors');

    // The same pair, the same logit, the same avatar agreement — recorded at
    // weight 0, which is the treatment `topic`, `activity.weak` and
    // `joined<=30d` get so the LLR table can price a row nobody believes.
    // Believing it here would waive a -1.0 penalty on evidence worth nothing.
    const r = scorePair(a, b, { keyCounts: counts }, onCity);
    expect(r.logit).toBeCloseTo(waived.logit, 10);
    expect(sig(r, 'avatar')).toMatchObject({ outcome: 'agree', weight: 0 });
    expect(r.gate.filter((g) => g.startsWith('same_source_waived'))).toEqual([]);
    expect(r.decision).toBe('review');
  });
});

describe('a name-derived handle is not independent evidence', () => {
  const counts = new Map([
    [keyId('handle_stem', 'jsmith'), 2],
    [keyId('name_key', nameKey('John Smith', 1) ?? ''), 2],
  ]);
  /** Two different humans, cross-source, sharing a name and the handle it makes. */
  const twoJohnSmiths = (extraA: ObsSpec[] = [], extraB: ObsSpec[] = []) =>
    scorePair(
      ident('sl-1', 'slack', [['name', 'John Smith'], ['handle', 'jsmith'], ...extraA]),
      ident('gh-1', 'github', [['name', 'John Smith'], ['handle', 'jsmith'], ...extraB]),
      { keyCounts: counts },
    );

  it('sends name + name-derived handle to review, however high `p` goes', () => {
    const r = twoJohnSmiths();
    // The score is untouched: 0.94 is what the weights say, and it is still stored.
    expect(r.p).toBeGreaterThanOrEqual(DEFAULT_SCORING.autoLinkThreshold);
    expect(r.anchors).toEqual(['handle']);
    expect(r.decision).toBe('review');
    expect(r.forcedReview).toEqual(['handle_derived_from_name']);
    expect(r.gate[0]).toMatch(/^handle_derived_from_name: handle stem jsmith is initial\+last/);
    expect(r.evidence.some((e) => e.startsWith('gate: handle_derived_from_name'))).toBe(true);
    // The card says which template matched, on the handle row itself.
    expect(sig(r, 'handle').evidence).toContain(
      'handle stem jsmith is initial+last of the name on both sides',
    );
    // Turning the rule off lets the score alone decide.
    const off = {
      ...DEFAULT_SCORING,
      handleNameDependence: { ...DEFAULT_SCORING.handleNameDependence, enabled: false },
    };
    const before = scorePair(
      ident('sl-1', 'slack', [
        ['name', 'John Smith'],
        ['handle', 'jsmith'],
      ]),
      ident('gh-1', 'github', [
        ['name', 'John Smith'],
        ['handle', 'jsmith'],
      ]),
      { keyCounts: counts },
      off,
    );
    expect(before.decision).toBe('auto');
    expect(before.gate).toEqual([]);
  });

  it.each([
    ['Иван Петров', 'ivanpetrov'],
    ['Александр Иванов', 'aivanov'],
    ['अमित शर्मा', 'amitsharma'],
    ['Γιώργος Παπαδόπουλος', 'giorgos'],
  ])('recognises a romanised handle as the name: %s / %s', (name, handle) => {
    const pair = (extra: ObsSpec[] = []) =>
      scorePair(
        ident('sl-roman', 'slack', [['name', name], ['handle', handle], ...extra]),
        ident('gh-roman', 'github', [['name', name], ['handle', handle], ...extra]),
      );
    expect(pair().forcedReview).toContain('handle_derived_from_name');
    expect(pair().decision).toBe('review');
    expect(pair([['avatar_hash', 'a1b2c3d4e5f60718']]).decision).toBe('auto');
    expect(
      scorePair(
        ident('sl-alias', 'slack', [
          ['name', name],
          ['handle', 'velvetotter'],
        ]),
        ident('gh-alias', 'github', [
          ['name', name],
          ['handle', 'velvetotter'],
        ]),
      ).forcedReview,
    ).not.toContain('handle_derived_from_name');
  });

  it('auto-links the same shape as soon as an avatar agrees', () => {
    const r = twoJohnSmiths(
      [['avatar_hash', 'a1b2c3d4e5f60718']],
      [['avatar_hash', 'a1b2c3d4e5f60718']],
    );
    expect(r.decision).toBe('auto');
    expect(r.forcedReview).toEqual([]);
    expect(r.gate).toEqual([]);
    // The photograph is the third signal; it is also an anchor in its own right.
    expect(r.anchors).toEqual(['handle', 'avatar']);
  });

  it('auto-links when an email local part agrees that the name did not write', () => {
    // `velvetotter` is nobody's name: matching it against the other side's
    // handle is a fact about mailboxes, not a third look at "John Smith".
    const r = scorePair(
      ident('sl-1', 'slack', [
        ['name', 'John Smith'],
        ['handle', 'jsmith'],
        ['handle', 'velvetotter'],
      ]),
      ident('gh-1', 'github', [
        ['name', 'John Smith'],
        ['handle', 'jsmith'],
        ['email', 'velvetotter@fastmail.com'],
      ]),
      { keyCounts: counts },
    );
    expect(sig(r, 'email_local_handle')).toMatchObject({ outcome: 'agree', variant: 'equal' });
    expect(r.decision).toBe('auto');
    expect(r.forcedReview).toEqual([]);
  });

  it('does not count an email local part the name wrote', () => {
    // `john.smith@` is the name for a third time, not independent evidence.
    const johnsmith = new Map([
      [keyId('handle_stem', 'johnsmith'), 2],
      [keyId('name_key', nameKey('John Smith', 1) ?? ''), 2],
    ]);
    const r = scorePair(
      ident('sl-1', 'slack', [
        ['name', 'John Smith'],
        ['handle', 'johnsmith'],
      ]),
      ident('gh-1', 'github', [
        ['name', 'John Smith'],
        ['handle', 'johnsmith'],
        ['email', 'john.smith@acme.com'],
      ]),
      { keyCounts: johnsmith },
    );
    expect(sig(r, 'email_local_handle')).toMatchObject({ outcome: 'agree', variant: 'equal' });
    expect(sig(r, 'email_local_handle').evidence).toContain(
      'email local john.smith is first+last of the name',
    );
    expect(r.decision).toBe('review');
    expect(r.forcedReview).toEqual(['handle_derived_from_name']);
  });

  it('leaves an independent handle exactly as it was', () => {
    // Same name, same everything — except the shared handle is a pseudonym
    // neither name predicts, which is evidence of its own.
    const pseudo = new Map([
      [keyId('handle_stem', 'velvetotter'), 2],
      [keyId('name_key', nameKey('John Smith', 1) ?? ''), 2],
    ]);
    const r = scorePair(
      ident('sl-1', 'slack', [
        ['name', 'John Smith'],
        ['handle', 'velvetotter'],
      ]),
      ident('gh-1', 'github', [
        ['name', 'John Smith'],
        ['handle', 'velvetotter'],
      ]),
      { keyCounts: pseudo },
    );
    expect(r.decision).toBe('auto');
    expect(r.forcedReview).toEqual([]);
    expect(r.gate).toEqual([]);
  });

  it('needs the name to agree before it discounts anything', () => {
    // A derived handle with no name to be derived *from* on the other side is
    // an ordinary handle agreement; nothing here is doubly counted.
    const r = scorePair(
      ident('sl-1', 'slack', [
        ['name', 'John Smith'],
        ['handle', 'jsmith'],
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]),
      ident('gh-1', 'github', [
        ['handle', 'jsmith'],
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]),
      { keyCounts: counts },
    );
    expect(sig(r, 'name').outcome).toBe('missing');
    expect(r.decision).toBe('auto');
    expect(r.gate).toEqual([]);
  });

  /**
   * One person can have two Slack accounts with an identical display name and
   * a handle stem that is that name. These count as one family, so the
   * same-source waiver (ADR 0006) does not apply and the pair needs review.
   * This limits false merges of homonyms at the cost of reviewing duplicates.
   * An independent signal, such as a shared photograph, permits auto-linking.
   */
  describe('the Hookdeck same-source duplicates, which this rule sends back to review', () => {
    it.each([
      ['Prince Mishra', 'prince.mishra', 'prince.mishra217'],
      ['Michael Marley', 'michael.marley', 'michael.marley402'],
      ['Jon McCabe', 'jon.mccabe', 'jon.mccabe449'],
    ])('%s: the waiver no longer sees two families', (name, ha, hb) => {
      const r = hookdeckPair(name, ha, hb);
      // The trailing number adds a −1.0 doubt to the single evidence family.
      // These duplicate accounts remain in review, above the 0.6 floor.
      expect(r.p).toBeCloseTo(0.777, 3);
      expect(r.decision).toBe('review');
      expect(sig(r, 'numbered_handle_sibling')).toMatchObject({
        outcome: 'disagree',
        weight: -1.0,
      });
      // The penalty keeps `p` below the gate, so no forced-review rule is
      // needed; the evidence explains the decision.
      expect(r.forcedReview).toEqual([]);
      expect(r.gate).toEqual([]);
      expect(r.evidence).toContain(
        `numbered_handle_sibling: ${sig(r, 'numbered_handle_sibling').evidence[0] as string}`,
      );
    });

    it('auto-links again as soon as the two accounts share a photograph', () => {
      const r = hookdeckPair('Prince Mishra', 'prince.mishra', 'prince.mishra217', [
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]);
      // A second family that is not the name, and +4.0 of it: the pair clears
      // the gate outright, so there is no penalty left to waive.
      expect(r.p).toBeGreaterThan(DEFAULT_SCORING.autoLinkThreshold);
      expect(r.decision).toBe('auto');
      expect(r.forcedReview).toEqual([]);
      expect(r.anchors).toEqual(['handle', 'avatar']);
    });
  });
});

/**
 * `handleStem` strips trailing digits, so `ocmgr_qa_001` and `ocmgr_qa_002`
 * share a handle agreement worth +3.5 and an anchor despite being separate
 * accounts. A collision suffix within one population is a review-band
 * penalty, not a hard disagreement: it may name either a second person or
 * one person's second account.
 * The pair goes to a human — it may neither auto-link nor fall out of review.
 */
describe('numbered handle siblings', () => {
  const pair = (
    ha: string,
    hb: string,
    extra: ObsSpec[] = [],
    opts: { nameA?: string; nameB?: string; connA?: string; connB?: string } = {},
  ) =>
    scorePair(
      ident('a', 'discourse', [['name', opts.nameA ?? 'Dana Quill'], ['handle', ha], ...extra], {
        connectionId: opts.connA ?? 'conn-forum',
      }),
      ident('b', 'discourse', [['name', opts.nameB ?? 'Dana Quill'], ['handle', hb], ...extra], {
        connectionId: opts.connB ?? 'conn-forum',
      }),
    );

  it('sends a sibling pair with nothing else agreeing to review, not below it', () => {
    const r = pair('nightowl', 'nightowl2');
    expect(sig(r, 'numbered_handle_sibling')).toMatchObject({
      outcome: 'disagree',
      variant: 'same_population',
      weight: DEFAULT_SCORING.weights.numbered_handle_sibling.penalty,
    });
    // The handle still agrees and still anchors: this is a doubt, not a denial.
    expect(sig(r, 'handle')).toMatchObject({ outcome: 'agree', variant: 'equal' });
    expect(r.anchors).toEqual(['handle']);
    // Without the rule this pair auto-links on the same-source waiver.
    expect(r.forcedReview).toEqual(['numbered_handle_sibling']);
    expect(r.decision).toBe('review');
    expect(r.p).toBeGreaterThan(DEFAULT_SCORING.reviewThreshold);
    expect(r.gate.join(' ')).toContain('numbered_handle_sibling:');
  });

  it('never auto-links on other weak evidence: the reported Discourse pair', () => {
    const r = scorePair(
      ident('u2', 'discourse', [
        ['name', 'OCMGR QA'],
        ['handle', 'ocmgr_qa_001'],
        ['email', 'ocmgr.qa.001@acme.com'],
        ['location_city', 'London'],
      ]),
      ident('u3', 'discourse', [
        ['name', 'OCMGR QA'],
        ['handle', 'ocmgr_qa_002'],
        ['email', 'ocmgr.qa.002@acme.com'],
        ['location_city', 'Toronto'],
      ]),
    );
    // A shared corporate domain and a matching email local part are the name
    // and the workplace restated; neither rescues the pair.
    expect(sig(r, 'domain').outcome).toBe('agree');
    expect(sig(r, 'numbered_handle_sibling').outcome).toBe('disagree');
    expect(r.forcedReview).toContain('numbered_handle_sibling');
    expect(r.decision).toBe('review');
  });

  it('is waived by one independent family: a shared photograph', () => {
    const r = pair('nightowl', 'nightowl2', [['avatar_hash', 'a1b2c3d4e5f60718']]);
    expect(sig(r, 'numbered_handle_sibling')).toMatchObject({ outcome: 'missing', weight: 0 });
    expect(sig(r, 'numbered_handle_sibling').evidence[0]).toContain('avatar');
    expect(r.decision).toBe('auto');
    expect(r.forcedReview).toEqual([]);
  });

  it('leaves two populations alone: a taken username is why the second is numbered', () => {
    const r = pair('nightowl', 'nightowl2', [], { connA: 'forum-a', connB: 'forum-b' });
    expect(sig(r, 'numbered_handle_sibling').outcome).toBe('missing');
    expect(r.decision).toBe('auto');
  });

  it('leaves two source kinds alone even with no population to tell them apart', () => {
    const r = scorePair(
      ident('sl', 'slack', [
        ['name', 'Dana Quill'],
        ['handle', 'nightowl'],
      ]),
      ident('gh', 'github', [
        ['name', 'Dana Quill'],
        ['handle', 'nightowl2'],
      ]),
    );
    expect(sig(r, 'numbered_handle_sibling').outcome).toBe('missing');
    expect(r.decision).toBe('auto');
  });

  it('leaves an ordinary handle agreement alone', () => {
    const r = pair('nightowl', 'nightowl');
    expect(sig(r, 'numbered_handle_sibling')).toMatchObject({ outcome: 'missing', weight: 0 });
    expect(r.forcedReview).not.toContain('numbered_handle_sibling');
    expect(r.decision).toBe('auto');
  });

  it('reads the shapes the same way the predicate does', () => {
    for (const [ha, hb] of [
      ['jsmith', 'jsmith2'],
      ['jsmith', 'jsmith22'],
      ['jsmith', 'jsmith_2'],
      ['jsmith2', 'jsmith3'],
    ] as const) {
      const r = pair(ha, hb, [], { nameA: 'Wren Halloway', nameB: 'Wren Halloway' });
      expect(sig(r, 'numbered_handle_sibling').outcome, `${ha} vs ${hb}`).toBe('disagree');
      expect(r.decision, `${ha} vs ${hb}`).toBe('review');
    }
    // Two characters is not an identity, and the digits in the middle are the
    // handle rather than a suffix.
    for (const [ha, hb] of [
      ['ab1', 'ab2'],
      ['x2y', 'x3y'],
    ] as const) {
      expect(sig(pair(ha, hb), 'numbered_handle_sibling').outcome, `${ha} vs ${hb}`).toBe(
        'missing',
      );
    }
  });

  it('says nothing when one account also carries the other account’s exact handle', () => {
    const r = scorePair(
      ident('a', 'discourse', [
        ['name', 'Dana Quill'],
        ['handle', 'nightowl2'],
        ['handle', 'nightowl'],
      ]),
      ident('b', 'discourse', [
        ['name', 'Dana Quill'],
        ['handle', 'nightowl'],
      ]),
    );
    expect(sig(r, 'numbered_handle_sibling').outcome).toBe('missing');
    expect(r.decision).toBe('auto');
  });

  it('is off when its weight is', () => {
    const off = {
      ...DEFAULT_SCORING,
      weights: {
        ...DEFAULT_SCORING.weights,
        numbered_handle_sibling: { penalty: 0 },
      },
    };
    const r = scorePair(
      ident('a', 'discourse', [
        ['name', 'Dana Quill'],
        ['handle', 'nightowl'],
      ]),
      ident('b', 'discourse', [
        ['name', 'Dana Quill'],
        ['handle', 'nightowl2'],
      ]),
      {},
      off,
    );
    // The row is recorded at 0 and the gate still holds: a weight somebody
    // zeroed is a weight, not a licence to auto-merge two accounts.
    expect(sig(r, 'numbered_handle_sibling')).toMatchObject({ outcome: 'disagree', weight: 0 });
    expect(r.decision).toBe('review');
    expect(r.forcedReview).toEqual(['numbered_handle_sibling']);
  });
});
