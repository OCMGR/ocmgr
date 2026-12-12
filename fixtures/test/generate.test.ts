import { describe, expect, it } from 'vitest';
import { generate, ratesFor } from '../src/generate.js';
import { perturbHex64, Rng, Zipf } from '../src/rng.js';

describe('Rng', () => {
  it('is deterministic per seed and label', () => {
    const a = Rng.from(7);
    const b = Rng.from('7');
    const seqA = Array.from({ length: 5 }, () => a.next());
    const seqB = Array.from({ length: 5 }, () => b.next());
    expect(seqA).toEqual(seqB);
    expect(Rng.from(7).fork('x').next()).toBe(Rng.from(7).fork('x').next());
    expect(Rng.from(7).fork('x').next()).not.toBe(Rng.from(7).fork('y').next());
    expect(Rng.from(7).next()).not.toBe(Rng.from(8).next());
  });

  it('draws uniform values, integers in range and 16-hex hashes', () => {
    const rng = Rng.from(1);
    for (let i = 0; i < 1000; i += 1) {
      const u = rng.next();
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThan(1);
      const n = rng.int(3, 5);
      expect(n).toBeGreaterThanOrEqual(3);
      expect(n).toBeLessThanOrEqual(5);
    }
    expect(rng.hex64()).toMatch(/^[0-9a-f]{16}$/);
  });

  it('perturbHex64 flips exactly the requested number of bits', () => {
    const rng = Rng.from(3);
    const base = rng.hex64();
    for (const bits of [0, 1, 3, 9]) {
      const out = perturbHex64(base, bits, rng);
      let d = 0;
      for (let i = 0; i < 16; i += 1) {
        const x = Number.parseInt(base[i] as string, 16) ^ Number.parseInt(out[i] as string, 16);
        d += ((x >> 3) & 1) + ((x >> 2) & 1) + ((x >> 1) & 1) + (x & 1);
      }
      expect(d).toBe(bits);
    }
  });

  it('Zipf favours low ranks', () => {
    const rng = Rng.from(5);
    const z = new Zipf(100, 1);
    const counts = new Array<number>(100).fill(0);
    for (let i = 0; i < 20000; i += 1) {
      const k = z.sample(rng);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    expect(counts[0]).toBeGreaterThan(counts[9] as number);
    expect(counts[9]).toBeGreaterThan(counts[99] as number);
  });
});

describe('ratesFor', () => {
  it('scales only the noisy rates by the noise level', () => {
    const low = ratesFor('low');
    const medium = ratesFor('medium');
    const high = ratesFor('high');
    expect(low.presenceSlack).toBe(medium.presenceSlack);
    expect(high.presenceSlack).toBe(medium.presenceSlack);
    expect(low.csvWrongEmail).toBeCloseTo(medium.csvWrongEmail * 0.5, 10);
    expect(high.csvWrongEmail).toBeCloseTo(medium.csvWrongEmail * 1.5, 10);
    expect(ratesFor('high', { csvWrongEmail: 0.2 }).csvWrongEmail).toBe(0.2);
  });
});

describe('generate', () => {
  const fixture = generate({ humans: 5000, seed: 7, noise: 'medium' });
  const { stats } = fixture;

  it('is deterministic in (humans, seed, noise)', () => {
    const again = generate({ humans: 500, seed: 7, noise: 'medium' });
    const first = generate({ humans: 500, seed: 7, noise: 'medium' });
    expect(JSON.stringify(again.identities)).toBe(JSON.stringify(first.identities));
    expect(JSON.stringify([...again.truth])).toBe(JSON.stringify([...first.truth]));
    const other = generate({ humans: 500, seed: 8, noise: 'medium' });
    expect(JSON.stringify(other.identities)).not.toBe(JSON.stringify(first.identities));
  });

  it('maps every identity to a human and every human to at least one identity', () => {
    const humans = new Set<string>();
    for (const i of fixture.identities) {
      expect(fixture.truth.get(i.id)).toMatch(/^h\d+$/);
      humans.add(fixture.truth.get(i.id) as string);
    }
    expect(fixture.truth.size).toBe(fixture.identities.length);
    // Not every human is present on any source, but almost all are.
    expect(humans.size).toBeGreaterThan(stats.humans * 0.95);
  });

  it('follows the plan’s presence, name-sharing and CSV distributions', () => {
    const n = stats.humans;
    const near = (value: number, target: number, tolerance: number): void => {
      expect(Math.abs(value / n - target)).toBeLessThan(tolerance);
    };
    near(stats.identitiesBySource.slack - stats.duplicateSlackAccounts, 0.85, 0.03);
    near(stats.identitiesBySource.discourse, 0.55, 0.03);
    near(stats.identitiesBySource.github, 0.6, 0.03);
    near(stats.corporateHumans, 0.55, 0.03);
    near(stats.pseudonymHumans, 0.15, 0.03);
    near(stats.nonLatinHumans, 0.03, 0.015);
    near(stats.logoAvatarHumans, 0.03, 0.015);
    // ~2% of Slack accounts are duplicates.
    expect(stats.duplicateSlackAccounts / stats.identitiesBySource.slack).toBeGreaterThan(0.01);
    expect(stats.duplicateSlackAccounts / stats.identitiesBySource.slack).toBeLessThan(0.035);
    // CSV: 40% presence, then 10% wrong emails, 5% duplicate rows, 5% homonyms, 1% traps.
    const base = fixture.csvRows.length - stats.csvHomonymRows - stats.csvTrapRows;
    expect(Math.abs(base / n - 0.4 * 1.05)).toBeLessThan(0.04);
    expect(Math.abs(stats.csvWrongEmailRows / base - 0.1)).toBeLessThan(0.03);
    expect(Math.abs(stats.csvDuplicateRows / base - 0.05)).toBeLessThan(0.02);
    expect(Math.abs(stats.csvHomonymRows / base - 0.05)).toBeLessThan(0.01);
    expect(Math.abs(stats.csvTrapRows / base - 0.01)).toBeLessThan(0.005);
    expect(fixture.csvRows.length).toBe(stats.identitiesBySource.csv);
  });

  it('has ≈5% of humans sharing a full name at the plan’s 20k size', () => {
    // Name collisions grow with population (birthday paradox), so this is
    // calibrated at 20k, not at the smaller fixture the other checks use.
    const big = generate({ humans: 20000, seed: 7, noise: 'medium' }).stats;
    expect(big.humansSharingFullName / big.humans).toBeGreaterThan(0.04);
    expect(big.humansSharingFullName / big.humans).toBeLessThan(0.09);
  });

  it('gives every human a tenure, hot weeks and interests', () => {
    // `activityShape` rewrites the timestamps and refs of events that already
    // exist, on a forked stream, so identities stay bit-identical.
    const byIdentity = new Map<string, number[]>();
    const external = new Map<string, string>();
    for (const i of fixture.identities) external.set(`${i.connectionId}:${i.externalId}`, i.id);
    for (const e of fixture.activity) {
      const id = external.get(`${e.connectionId}:${e.identityExternalId}`);
      if (id === undefined) continue;
      const list = byIdentity.get(id);
      if (list === undefined) byIdentity.set(id, [Date.parse(e.occurredAt)]);
      else list.push(Date.parse(e.occurredAt));
    }
    // Bursts, not a uniform smear: a typical identity is active in a handful of
    // weeks rather than in one per event.
    expect(stats.meanActiveWeeksPerIdentity).toBeGreaterThan(1);
    expect(stats.meanActiveWeeksPerIdentity).toBeLessThan(8);
    expect(stats.alwaysOnHumans / stats.humans).toBeGreaterThan(0.15);
    expect(stats.alwaysOnHumans / stats.humans).toBeLessThan(0.35);

    // Every ref is a topic in the shared vocabulary, rendered the source's way,
    // so a channel and a repository are comparable.
    const refs = new Set(fixture.activity.map((e) => e.ref));
    expect([...refs].every((r) => /^(#|org\/)?[a-z]+$/.test(r ?? ''))).toBe(true);

    // Two accounts of one human overlap in the weeks they were active; two
    // strangers, drawn independently, mostly do not. This is what the `activity`
    // signal is priced against, and it is a modelling assumption — see the
    // generator's own comment.
    const weeksOf = (id: string): Set<number> =>
      new Set((byIdentity.get(id) ?? []).map((t) => Math.floor(t / (7 * 86_400_000))));
    const idsOfHuman = new Map<string, string[]>();
    for (const [id, human] of fixture.truth) {
      const list = idsOfHuman.get(human);
      if (list === undefined) idsOfHuman.set(human, [id]);
      else list.push(id);
    }
    let sameShared = 0;
    let samePairs = 0;
    for (const ids of idsOfHuman.values()) {
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i + 1; j < ids.length; j += 1) {
          const a = weeksOf(ids[i] as string);
          const b = weeksOf(ids[j] as string);
          if (a.size === 0 || b.size === 0) continue;
          samePairs += 1;
          if ([...a].some((w) => b.has(w))) sameShared += 1;
        }
      }
    }
    expect(samePairs).toBeGreaterThan(1000);
    expect(sameShared / samePairs).toBeGreaterThan(0.3);
  });

  /**
   * Three passes run after every identity and event already exists, each on its
   * own forked stream: `avatarVariation`, `activityShape` and `nameHistory`.
   * Each must leave the rest of the fixture bit-identical so measurements
   * remain comparable when a pass's settings change. The determinism case
   * above cannot check this: it compares two runs with the same settings.
   *
   * Stream independence is structural: `Rng.fork` derives from `(seed, label)`,
   * not from what the parent has consumed. Scope needs its own check: each
   * pass rewrites part of an existing fixture. Each case varies only that
   * pass's own knob and demands that every surface outside the fields
   * the pass is entitled to write comes back byte-identical — the same identity
   * ids, the same observation ids in the same order, the same events, the same
   * CSV rows, the same truth map.
   */
  /**
   * The rate `avatarDifferentPhoto` is set to, checked against the arithmetic
   * that justifies it. Real communities showed 7 of 18 cross-source
   * pairs where both sides carry a photograph showing different images, so a
   * *pair* disagrees ~39% of the time; a pair disagrees when either side
   * varies, so the per-identity rate is 1 - sqrt(0.61) ~ 0.22. The generator
   * must produce both numbers for the weight priced against it to apply.
   */
  it('varies a photograph per service at the rate the real workspace showed', () => {
    const perIdentity = stats.differentPhotoIdentities / stats.photoAvatarIdentities;
    expect(perIdentity).toBeGreaterThan(0.19);
    expect(perIdentity).toBeLessThan(0.25);

    // And the pairwise rate that per-identity rate is derived from: of the
    // cross-source pairs of one human where both sides carry a photograph, the
    // share whose hashes are nowhere near each other.
    const hashOf = new Map<string, string>();
    for (const i of fixture.identities) {
      const kind = i.observations.find((o) => o.field === 'avatar_kind')?.value;
      const hash = i.observations.find((o) => o.field === 'avatar_hash')?.value;
      if (kind === 'photo' && hash !== undefined) hashOf.set(i.id, hash);
    }
    const bySource = new Map(fixture.identities.map((i) => [i.id, i.sourceKind]));
    const idsOfHuman = new Map<string, string[]>();
    for (const [id, human] of fixture.truth) {
      const list = idsOfHuman.get(human);
      if (list === undefined) idsOfHuman.set(human, [id]);
      else list.push(id);
    }
    const bits = (x: string, y: string): number => {
      let d = 0;
      for (let i = 0; i < 16; i += 1) {
        const v = Number.parseInt(x[i] as string, 16) ^ Number.parseInt(y[i] as string, 16);
        d += ((v >> 3) & 1) + ((v >> 2) & 1) + ((v >> 1) & 1) + (v & 1);
      }
      return d;
    };
    let pairs = 0;
    let different = 0;
    for (const ids of idsOfHuman.values()) {
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i + 1; j < ids.length; j += 1) {
          const a = ids[i] as string;
          const b = ids[j] as string;
          if (bySource.get(a) === bySource.get(b)) continue;
          const ha = hashOf.get(a);
          const hb = hashOf.get(b);
          if (ha === undefined || hb === undefined) continue;
          pairs += 1;
          // Past the far band is what the `avatar` signal calls a different photo.
          if (bits(ha, hb) > 10) different += 1;
        }
      }
    }
    expect(pairs).toBeGreaterThan(500);
    expect(different / pairs).toBeGreaterThan(0.33);
    expect(different / pairs).toBeLessThan(0.45);
  });

  describe('the post-passes touch their own fields and nothing else', () => {
    const OPTS = { humans: 800, seed: 7, noise: 'medium' } as const;

    /** Every identity and observation, with the named observation fields elided. */
    const identitiesWithout = (f: ReturnType<typeof generate>, fields: readonly string[]): string =>
      JSON.stringify(
        f.identities.map((i) => ({
          ...i,
          observations: i.observations.map((o) =>
            fields.includes(o.field) ? { ...o, value: '', valueNorm: '' } : o,
          ),
        })),
      );

    it('avatarVariation rewrites avatar hashes and leaves the fixture alone', () => {
      const none = generate({ ...OPTS, rates: { avatarDifferentPhoto: 0 } });
      const all = generate({ ...OPTS, rates: { avatarDifferentPhoto: 1 } });
      // At 1 every photo identity gets an unrelated hash; at 0 every one is
      // its human's own image recompressed.
      expect(none.stats.differentPhotoIdentities).toBe(0);
      expect(all.stats.differentPhotoIdentities).toBe(all.stats.photoAvatarIdentities);
      expect(all.stats.photoAvatarIdentities).toBeGreaterThan(500);

      expect(identitiesWithout(all, ['avatar_hash'])).toBe(
        identitiesWithout(none, ['avatar_hash']),
      );
      expect(JSON.stringify(all.activity)).toBe(JSON.stringify(none.activity));
      expect(JSON.stringify(all.csvRows)).toBe(JSON.stringify(none.csvRows));
      expect(JSON.stringify([...all.truth])).toBe(JSON.stringify([...none.truth]));
    });

    it('activityShape rewrites when and where, and no identity at all', () => {
      const bursts = generate({ ...OPTS, rates: { alwaysOn: 0 } });
      const everyWeek = generate({ ...OPTS, rates: { alwaysOn: 1 } });
      expect(bursts.stats.alwaysOnHumans).toBe(0);
      expect(everyWeek.stats.alwaysOnHumans).toBeGreaterThan(0);
      expect(everyWeek.stats.meanActiveWeeksPerIdentity).toBeGreaterThan(
        bursts.stats.meanActiveWeeksPerIdentity,
      );

      expect(identitiesWithout(everyWeek, [])).toBe(identitiesWithout(bursts, []));
      expect(JSON.stringify(everyWeek.csvRows)).toBe(JSON.stringify(bursts.csvRows));
      expect(JSON.stringify([...everyWeek.truth])).toBe(JSON.stringify([...bursts.truth]));
      // The events themselves: same ids, same order, same owner, same count.
      // Only `occurredAt` and `ref` may differ, which is the pass's whole job.
      const skeleton = (f: ReturnType<typeof generate>): string =>
        JSON.stringify(f.activity.map((e) => ({ ...e, occurredAt: '', ref: '' })));
      expect(skeleton(everyWeek)).toBe(skeleton(bursts));
      expect(JSON.stringify(everyWeek.activity)).not.toBe(JSON.stringify(bursts.activity));
    });

    it('nameHistory only ever adds observations, and is off by default', () => {
      const off = generate(OPTS);
      const churning = generate({ ...OPTS, rates: { historyChurn: 1, historyLength: 12 } });
      expect(JSON.stringify(churning.activity)).toBe(JSON.stringify(off.activity));
      expect(JSON.stringify(churning.csvRows)).toBe(JSON.stringify(off.csvRows));
      expect(JSON.stringify([...churning.truth])).toBe(JSON.stringify([...off.truth]));
      expect(churning.identities.length).toBe(off.identities.length);

      // Every observation the default fixture has is still there, unchanged and
      // in the same order; the history is added in front of it and nowhere else.
      let added = 0;
      for (const [n, was] of off.identities.entries()) {
        const now = churning.identities[n] as (typeof off.identities)[number];
        expect(now.id).toBe(was.id);
        const keptIds = new Set(was.observations.map((o) => o.id));
        const kept = now.observations.filter((o) => keptIds.has(o.id));
        expect(JSON.stringify(kept)).toBe(JSON.stringify(was.observations));
        const extra = now.observations.filter((o) => !keptIds.has(o.id));
        added += extra.length;
        // An added value is a past `name` or `handle`, dated before the current one.
        for (const o of extra) expect(['name', 'handle']).toContain(o.field);
      }
      expect(added).toBeGreaterThan(1000);
    });
  });

  it('emits the explicit cross-references the deterministic tier needs', () => {
    let slackGithubUrls = 0;
    let discourseXrefs = 0;
    let githubExternal = 0;
    let githubPublicEmail = 0;
    let noreply = 0;
    for (const i of fixture.identities) {
      for (const o of i.observations) {
        if (i.sourceKind === 'slack' && o.field === 'url' && o.value.includes('github.com/'))
          slackGithubUrls += 1;
        // `github:` only: the forum's other `xref` is the IdP subject the second
        // forum shares, which is counted on its own below.
        if (i.sourceKind === 'discourse' && o.field === 'xref' && o.value.startsWith('github:'))
          discourseXrefs += 1;
        if (i.sourceKind === 'github' && o.field === 'url') githubExternal += 1;
        if (i.sourceKind === 'github' && o.field === 'email') githubPublicEmail += 1;
        if (o.field === 'commit_email' && o.value.endsWith('@users.noreply.github.com'))
          noreply += 1;
      }
    }
    const src = stats.identitiesBySource;
    expect(Math.abs(slackGithubUrls / src.slack - 0.1)).toBeLessThan(0.02);
    expect(Math.abs(discourseXrefs / src.discourse - 0.15)).toBeLessThan(0.02);
    expect(Math.abs(githubPublicEmail / src.github - 0.3)).toBeLessThan(0.03);
    expect(Math.abs(noreply / src.github - 0.1)).toBeLessThan(0.02);
    // Message-text mentions: ~10% of Slack identities name someone else's
    // GitHub profile, ~3% their own. They are `xref_mention`, never `xref`, so
    // no deterministic rule can act on them.
    expect(Math.abs(stats.mentionsOfOthers / src.slack - 0.1)).toBeLessThan(0.02);
    expect(stats.mentionsOfSelf).toBeGreaterThan(0);
    expect(stats.mentionsOfSelf).toBeLessThan(stats.mentionsOfOthers);
    const mentions = fixture.identities.flatMap((i) =>
      i.observations.filter((o) => o.field === 'xref_mention'),
    );
    expect(mentions).toHaveLength(stats.mentionsOfOthers + stats.mentionsOfSelf);
    expect(mentions.every((o) => o.value.startsWith('github:'))).toBe(true);
    // 20% link a Twitter/blog, but only humans who have one.
    expect(githubExternal / src.github).toBeGreaterThan(0.1);
    expect(githubExternal / src.github).toBeLessThan(0.2);
  });

  /**
   * The second forum behind one identity provider. Two things
   * have to hold for the recall it buys to mean anything: the subject really is
   * the same string on both sides, and it is the *only* thing the two share —
   * no name, no address, no avatar, no activity — so a link between them can
   * only have come from the ref.
   */
  it('gives a second forum the same IdP subject and nothing else', () => {
    const src = stats.identitiesBySource;
    expect(src.discourse2).toBe(stats.secondForumIdentities);
    expect(Math.abs(src.discourse2 / src.discourse - 0.05)).toBeLessThan(0.015);

    const second = fixture.identities.filter((i) => i.connectionId === 'conn-discourse-2');
    expect(second).toHaveLength(src.discourse2);
    const byHuman = new Map<string, string[]>();
    for (const i of fixture.identities) {
      for (const o of i.observations) {
        if (o.field !== 'xref' || !o.value.startsWith('sso-v2:')) continue;
        const human = fixture.truth.get(i.id) as string;
        byHuman.set(human, [...(byHuman.get(human) ?? []), o.value]);
      }
    }
    expect(byHuman.size).toBe(second.length);
    for (const [human, refs] of byHuman) {
      // Scoped to the declared identity estate, as the connector emits it.
      expect(refs).toEqual([
        `sso-v2:oidc@acme-idp:idp-${human}`,
        `sso-v2:oidc@acme-idp:idp-${human}`,
      ]);
    }
    for (const i of second) {
      expect(i.sourceKind).toBe('discourse');
      expect(i.observations.map((o) => o.field).sort()).toEqual(['handle', 'profile_url', 'xref']);
    }
    // No events at all: `activityShape` draws per event, so an identity with
    // any here would shift every draw after it and re-roll the community.
    const secondIds = new Set(second.map((i) => i.externalId));
    expect(
      fixture.activity.filter(
        (e) => e.connectionId === 'conn-discourse-2' && secondIds.has(e.identityExternalId),
      ),
    ).toHaveLength(0);
  });

  /**
   * The second Slack workspace changes only which connection owns an identity.
   * With one connection per source kind, a penalty keyed on the *kind* would be
   * indistinguishable from one keyed on the connection.
   */
  it('splits Slack across two workspaces and changes nothing else about them', () => {
    const second = fixture.identities.filter((i) => i.connectionId === 'conn-slack-2');
    expect(second).toHaveLength(stats.secondWorkspaceIdentities);
    expect(
      Math.abs(stats.secondWorkspaceIdentities / stats.identitiesBySource.slack - 0.1),
    ).toBeLessThan(0.02);
    for (const i of second) expect(i.sourceKind).toBe('slack');
    const first = fixture.identities.filter((i) => i.connectionId === 'conn-slack');
    expect(first.length + second.length).toBe(stats.identitiesBySource.slack);
  });

  it('marks Slack and Discourse emails verified and CSV/GitHub ones not', () => {
    for (const i of fixture.identities.slice(0, 2000)) {
      for (const o of i.observations) {
        if (o.field !== 'email') continue;
        const expected = i.sourceKind === 'slack' || i.sourceKind === 'discourse';
        expect(o.verified).toBe(expected);
      }
    }
  });

  it('produces valid 16-hex avatar hashes with a kind, and log-normal activity', () => {
    let hashes = 0;
    for (const i of fixture.identities) {
      const kinds = i.observations.filter((o) => o.field === 'avatar_kind');
      for (const o of i.observations) {
        if (o.field !== 'avatar_hash') continue;
        hashes += 1;
        expect(o.value).toMatch(/^[0-9a-f]{16}$/);
        expect(kinds.length).toBe(1);
      }
    }
    expect(hashes).toBe(
      stats.identitiesBySource.slack +
        stats.identitiesBySource.discourse +
        stats.identitiesBySource.github,
    );
    const perIdentity =
      fixture.activity.length / (fixture.identities.length - stats.identitiesBySource.csv);
    expect(perIdentity).toBeGreaterThan(2);
    expect(perIdentity).toBeLessThan(8);
    // `activityShape` places events within each human's tenure, from their
    // join to the fixture's present. Every event falls inside that window.
    const JOIN_WINDOW_START = Date.parse('2023-01-01T00:00:00Z');
    const NOW = Date.parse('2026-09-01T00:00:00Z');
    for (const e of fixture.activity) {
      const t = Date.parse(e.occurredAt);
      expect(t).toBeGreaterThanOrEqual(JOIN_WINDOW_START);
      expect(t).toBeLessThanOrEqual(NOW);
    }
  });

  it('noise levels scale the noisy fractions', () => {
    const low = generate({ humans: 3000, seed: 7, noise: 'low' }).stats;
    const high = generate({ humans: 3000, seed: 7, noise: 'high' }).stats;
    expect(low.csvWrongEmailRows).toBeLessThan(high.csvWrongEmailRows);
    expect(low.duplicateSlackAccounts).toBeLessThan(high.duplicateSlackAccounts);
    expect(low.nonLatinHumans).toBeLessThan(high.nonLatinHumans);
  });
});
