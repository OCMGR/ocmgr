import { describe, expect, it } from 'vitest';
import { blockingKeys, candidatePairs, selfRefs } from '../../src/blocking.js';
import { scorePair } from '../../src/score.js';
import { ident } from '../helpers.js';

describe('GitHub noreply login history', () => {
  it('treats a legacy unattached commit login as a mention, including after other profile evidence arrives', () => {
    const observed = [
      ['handle', 'past-login'],
      ['xref', 'github:past-login'],
      ['name', 'Author'],
    ] as const;
    for (const externalId of ['123', 'login:past-login']) {
      const legacy = ident(
        'old',
        'github',
        observed.map(([k, v]) => [k, v]),
        { externalId },
      );
      const forum = ident('forum', 'discourse', [
        ['xref', 'github-id:123'],
        ['xref', 'github:past-login'],
      ]);
      const owner = ident('actual', 'github', [['profile_url', 'https://github.com/past-login']], {
        externalId: '456',
      });
      expect([...selfRefs(legacy)]).toEqual([]);
      expect(
        blockingKeys(legacy)
          .filter((k) => k.kind === 'url')
          .map((k) => k.value),
      ).toEqual(['github:past-login']);
      for (const other of [forum, owner])
        expect(scorePair(legacy, other).decision).not.toBe('auto');
    }
    const confirmed = ident(
      'now',
      'github',
      [
        ...observed.map(([k, v]) => [k, v] as [typeof k, string]),
        ['handle', 'current-login'],
        ['profile_url', 'https://github.com/current-login'],
      ],
      { externalId: '123' },
    );
    expect([...selfRefs(confirmed)].sort()).toEqual(['github-id:123', 'github:current-login']);
    expect(blockingKeys(confirmed).some((k) => k.value === 'claim:github:past-login')).toBe(false);
    expect(
      scorePair(confirmed, ident('forum', 'discourse', [['xref', 'github-id:123']])).decision,
    ).toBe('review');
  });
  it.each(['email', 'commit_email'] as const)(
    'keeps both decoded login references in %s history regardless of observation order',
    (field) => {
      for (const logins of [
        ['oldlogin', 'newlogin'],
        ['newlogin', 'oldlogin'],
      ]) {
        const holder = ident(
          'holder',
          'discourse',
          logins.map((login) => [field, `123+${login}@users.noreply.github.com`]),
        );
        for (const login of logins) {
          const target = ident(
            `github-${login}`,
            'github',
            [['profile_url', `https://github.com/${login}`]],
            { externalId: '123' },
          );
          expect(blockingKeys(holder)).toContainEqual(
            expect.objectContaining({
              kind: 'url',
              value: `github:${login}`,
            }),
          );
          expect(
            candidatePairs([holder, target], [...blockingKeys(holder), ...blockingKeys(target)])
              .pairs,
          ).toHaveLength(1);
          expect(scorePair(holder, target)).toMatchObject({
            tier: 'probabilistic',
            decision: 'review',
            guards: ['xref: unverified_one_sided_claim'],
          });
        }
      }
    },
  );

  it.each(['email', 'commit_email'] as const)(
    'does not link a historical %s login to its new numeric owner',
    (field) => {
      const holder = ident('holder', 'discourse', [
        [field, '123+newlogin@users.noreply.github.com'],
        [field, '123+oldlogin@users.noreply.github.com'],
      ]);
      const stranger = ident(
        'stranger',
        'github',
        [
          ['profile_url', 'https://github.com/oldlogin'],
          ['handle', 'oldlogin'],
        ],
        { externalId: '456' },
      );
      for (const [a, b] of [
        [holder, stranger],
        [stranger, holder],
      ] as const) {
        const result = scorePair(a, b);
        expect(result.decision).toBe('ignore');
        expect(result.signals.find((s) => s.signal === 'xref')?.outcome).toBe('missing');
      }
    },
  );

  it('recognizes managed-user noreply addresses without claiming a legacy Git commit author', () => {
    const address = '123+alice_contoso@users.noreply.github.com';
    const owner = ident('owner', 'github', [['profile_url', 'https://github.com/alice_contoso']], {
      externalId: '123',
    });
    const forum = ident('forum', 'discourse', [['email', address]]);
    expect(
      candidatePairs([forum, owner], [...blockingKeys(forum), ...blockingKeys(owner)]).pairs,
    ).toHaveLength(1);
    expect(scorePair(forum, owner)).toMatchObject({
      tier: 'probabilistic',
      decision: 'review',
      guards: ['xref: unverified_one_sided_claim'],
    });
    for (const externalId of [`email:${address}`, '456']) {
      const legacy = ident('legacy', 'github', [['commit_email', address]], { externalId });
      expect(blockingKeys(legacy).filter((k) => k.kind === 'url')).toEqual([]);
      expect(scorePair(legacy, owner).decision).toBe('ignore');
    }
  });

  it('rejects an address with a stale login even without a second observation', () => {
    const holder = ident('holder', 'discourse', [['email', '123+reused@users.noreply.github.com']]);
    const target = ident('other-owner', 'github', [['profile_url', 'https://github.com/reused']], {
      externalId: '456',
    });
    expect(scorePair(holder, target)).toMatchObject({
      decision: 'ignore',
      guards: ['xref: github_noreply_owner_mismatch'],
    });
  });

  it('keeps legacy login-only addresses and independent profile references usable', () => {
    const target = ident('target', 'github', [['profile_url', 'https://github.com/reused']], {
      externalId: '456',
    });
    const legacy = ident('legacy', 'discourse', [['email', 'reused@users.noreply.github.com']]);
    const explicit = ident('explicit', 'discourse', [
      ['email', '123+reused@users.noreply.github.com'],
      ['xref', 'github:reused'],
    ]);
    for (const holder of [legacy, explicit]) {
      expect(scorePair(holder, target)).toMatchObject({
        tier: 'probabilistic',
        decision: 'review',
        guards: ['xref: unverified_one_sided_claim'],
      });
    }
  });

  it('does not turn conflicting numeric IDs into a shared profile anchor', () => {
    const a = ident('a', 'discourse', [['email', '123+reused@users.noreply.github.com']]);
    const b = ident('b', 'slack', [['email', '456+reused@users.noreply.github.com']]);
    const result = scorePair(a, b);
    expect(result.signals.find((s) => s.signal === 'shared_url')?.outcome).toBe('missing');
  });
});
