/**
 * The catalogue is a **published contract**: a webhook consumer parses these
 * bytes in somebody else's codebase, and cannot be migrated on our schedule.
 * So the things checked here are the things that would break a stranger.
 *
 * No database, no container: this is schemas and strings.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CATALOGUE,
  eventProfile,
  ORGANISATION_IDENTITY_KEYS,
  ORGANISATION_IDENTITY_TOPICS,
  OUTPOST_TOPICS,
  PERSONAL_PROFILE_KEYS,
  PUBLIC_PROFILE_KEYS,
  parsePayload,
  SPEC_VERSION,
  TOPICS,
  UnknownTopicError,
} from '../src/index.js';

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));

describe('the event catalogue', () => {
  it('parses every sample against its own schema', () => {
    // The samples are what three surfaces render — the Destinations screen,
    // `ocmgr events topics`, `list_event_topics` — and a sample that has
    // drifted from its schema teaches somebody the wrong shape.
    for (const entry of CATALOGUE) {
      if (entry.derived === true) {
        // A derived topic is rendered, not recorded, so `parsePayload` refuses
        // it by design. Its sample is checked against its schema directly, and
        // against Common Room's own examples in `commonroom.test.ts`.
        expect(() => entry.schema.parse(entry.sample), entry.topic).not.toThrow();
        continue;
      }
      expect(() => parsePayload(entry.topic, entry.sample), entry.topic).not.toThrow();
    }
  });

  it('gives every topic a description a person could act on', () => {
    for (const entry of CATALOGUE) {
      expect(entry.description.length, entry.topic).toBeGreaterThan(30);
    }
  });

  it('names each topic once', () => {
    expect(new Set(TOPICS).size).toBe(TOPICS.length);
  });

  it('refuses a payload that is not its topic’s shape', () => {
    expect(() => parsePayload('member.merged', { specversion: 'v1' })).toThrow();
    // `.strict()`: a field nobody defined is a bug in a hook, and letting it
    // through would put it in a subscriber's payload where it becomes a
    // contract we never meant to make.
    expect(() =>
      parsePayload('member.redacted', {
        ...CATALOGUE.find((c) => c.topic === 'member.redacted')?.sample,
        surprise: 1,
      }),
    ).toThrow();
  });

  it('accepts optional deltas but rejects personal-value diff objects and unknown fields', () => {
    const sample = CATALOGUE.find((c) => c.topic === 'member.updated')?.sample;
    for (const field of ['profile_fields', 'custom_fields'])
      expect(() =>
        parsePayload('member.updated', {
          ...sample,
          [field]: [{ key: 'title', before: 'Engineer', after: 'Director' }],
        }),
      ).toThrow();
    expect(() =>
      parsePayload('member.updated', { ...sample, old_profile: { title: 'Engineer' } }),
    ).toThrow();
    const legacy = { ...sample };
    for (const key of [
      'tags_added',
      'tags_removed',
      'tag_ids_added',
      'tag_ids_removed',
      'segments_entered',
      'segments_left',
      'profile_fields',
      'custom_fields',
    ])
      delete legacy[key];
    expect(() => parsePayload('member.updated', legacy)).not.toThrow();
  });

  it('lets an organisation event leave out the fields that name it, and nothing else', () => {
    // A one-person organisation's name and domain can be a person's (ADR
    // 0017's amendment), so the three topics accept a payload
    // without them; `organisation_id` is the join and stays required.
    for (const topic of ORGANISATION_IDENTITY_TOPICS) {
      const sample = CATALOGUE.find((entry) => entry.topic === topic)?.sample ?? {};
      const withheld = Object.fromEntries(
        Object.entries(sample).filter(
          ([key]) => !(ORGANISATION_IDENTITY_KEYS as readonly string[]).includes(key),
        ),
      );
      expect(() => parsePayload(topic, withheld), topic).not.toThrow();
      const { organisation_id: _, ...anonymous } = withheld;
      expect(() => parsePayload(topic, anonymous), topic).toThrow();
    }
  });

  it('refuses a topic that is not in the catalogue', () => {
    expect(() => parsePayload('member.exploded', {})).toThrow(UnknownTopicError);
  });

  /**
   * Every *native* payload. The `commonroom.*` family deliberately does not:
   * its envelope is Common Room's, field for field, and adding a `specversion`
   * of ours to it would be the one change that makes it not their shape any
   * more. Their `version` string (`202304`, `202506`) is the equivalent, and it
   * is inside the payload where they put it.
   */
  it('carries the spec version in every native payload', () => {
    for (const entry of CATALOGUE) {
      if (entry.derived === true) {
        expect(entry.sample.specversion, entry.topic).toBeUndefined();
        expect((entry.sample.payload as Record<string, unknown>).version, entry.topic).toMatch(
          /^\d{6}$/,
        );
        continue;
      }
      expect(entry.sample.specversion, entry.topic).toBe(SPEC_VERSION);
    }
  });

  /**
   * `member.redacted` is the one that must never grow a field (ADR 0016): an
   * event announcing an erasure must not be a surviving copy of what was
   * erased. The assertion is on the *sample*, which is what a reader copies.
   */
  it('keeps member.redacted to ids', () => {
    const sample = CATALOGUE.find((c) => c.topic === 'member.redacted')?.sample as Record<
      string,
      unknown
    >;
    expect(Object.keys(sample).sort()).toEqual([
      'event_id',
      'identity_ids',
      'member_id',
      'occurred_at',
      'specversion',
      'workspace_id',
    ]);
  });

  it('defines no payload field that shadows the envelope', () => {
    // `recordEvent` writes the envelope over the data, so a topic field named
    // like an envelope key would be silently replaced by the event's own value.
    const envelope = new Set(['specversion', 'event_id', 'workspace_id', 'occurred_at']);
    const base = CATALOGUE.find((c) => c.topic === 'member.redacted')?.schema;
    for (const entry of CATALOGUE) {
      if (entry.derived === true) continue;
      const shape = (entry.schema as unknown as { shape: Record<string, unknown> }).shape;
      const baseShape = (base as unknown as { shape: Record<string, unknown> }).shape;
      for (const key of envelope) expect(shape[key], `${entry.topic}.${key}`).toBe(baseShape[key]);
    }
  });

  it('lets no sample carry an address or message text', () => {
    const rendered = JSON.stringify(CATALOGUE.map((c) => c.sample));
    expect(rendered).not.toContain('@');
    for (const key of PERSONAL_PROFILE_KEYS) {
      expect(
        rendered,
        `a sample shows ${key}, which the gate is supposed to hold back`,
      ).not.toContain(`"${key}"`);
    }
  });
});

describe('the personal-data gate', () => {
  const attrs = {
    name: 'Ada Lovelace',
    handle: 'ada',
    company: 'Acme',
    email: 'ada@acme.io',
    profile_url: 'https://github.com/ada',
    avatar_url: 'https://example.test/a.png',
    bio: 'not a golden-record key we publish',
  };

  it('withholds contact details by default', () => {
    const profile = eventProfile(attrs, false) as Record<string, unknown>;
    expect(Object.keys(profile).sort()).toEqual(['company', 'handle', 'name']);
    for (const key of PERSONAL_PROFILE_KEYS) expect(profile[key]).toBeUndefined();
  });

  it('includes them when the workspace has asked for it', () => {
    const profile = eventProfile(attrs, true) as Record<string, unknown>;
    expect(profile.email).toBe('ada@acme.io');
    expect(profile.profile_url).toBe('https://github.com/ada');
  });

  it('treats the city and country as personal data, as sinks do (F-events-5)', () => {
    const located = { ...attrs, location_city: 'Budapest', location_country: 'HU' };
    const closed = eventProfile(located, false) as Record<string, unknown>;
    expect(closed).not.toHaveProperty('location_city');
    expect(closed).not.toHaveProperty('location_country');
    expect(eventProfile(located, true)).toMatchObject({
      location_city: 'Budapest',
      location_country: 'HU',
    });
    expect(eventProfile({ location: 'Remote' }, false)).toBeUndefined();
  });

  it('publishes nothing outside the two lists, either way', () => {
    const known = new Set<string>([...PUBLIC_PROFILE_KEYS, ...PERSONAL_PROFILE_KEYS]);
    for (const on of [true, false]) {
      const profile = eventProfile(attrs, on) ?? {};
      for (const key of Object.keys(profile)) expect(known.has(key), key).toBe(true);
    }
  });

  it('is undefined rather than {} when there is nothing to say', () => {
    expect(eventProfile({}, true)).toBeUndefined();
    expect(eventProfile(null, true)).toBeUndefined();
    expect(eventProfile({ email: 'a@b.io' }, false)).toBeUndefined();
  });
});

/**
 * The compose file's `TOPICS` is what Outpost will accept a publish for. If it
 * and the catalogue disagree, every event of the missing topic fails with a
 * 4xx that is not retried — a silent hole that would only show up as
 * `ocmgr events list --status failed` on somebody else's install.
 */
describe('deploy/docker-compose.yml', () => {
  const compose = readFileSync(root('deploy/docker-compose.yml'), 'utf8');

  it('configures Outpost with exactly the catalogue', () => {
    const line = compose.split('\n').find((l) => l.trimStart().startsWith('TOPICS:'));
    expect(line, 'the events profile no longer sets TOPICS').toBeDefined();
    expect((line as string).split('TOPICS:')[1]?.trim()).toBe(OUTPOST_TOPICS);
  });

  it('keeps Redis and RabbitMQ inside the profile (ground rule 6)', () => {
    // Both services must carry `profiles: [events]` within a few lines of
    // their own key; the base stack is db + app and nothing else.
    for (const service of ['redis:', 'rabbitmq:', 'outpost:']) {
      const at = compose.indexOf(`\n  ${service}\n`);
      expect(at, `${service} is not a top-level service any more`).toBeGreaterThan(0);
      expect(compose.slice(at, at + 200)).toContain('profiles: [events]');
    }
  });

  it('pins every image in the profile by digest', () => {
    const images = [...compose.matchAll(/^\s+image: (\S+)$/gm)].map((m) => m[1] as string);
    const pinned = images.filter((i) => !i.startsWith('${') && i !== 'ocmgr-outpost:local');
    expect(pinned.length).toBeGreaterThan(3);
    for (const image of pinned) expect(image, image).toMatch(/@sha256:[0-9a-f]{64}$/);
    // Outpost adds our startup wrapper and binaries rebuilt from the release's
    // own commit plus reviewed patches; every base and the source stay pinned.
    const guarded = readFileSync(
      new URL('../../../deploy/events/Dockerfile.outpost', import.meta.url),
      'utf8',
    );
    expect(guarded).toMatch(/^FROM hookdeck\/outpost:v1\.11\.1@sha256:[0-9a-f]{64}$/m);
    // Every base image is pinned by digest; a stage built FROM an earlier
    // stage of this file names it instead.
    const stages = new Set<string>();
    for (const [line, base, stage] of guarded.matchAll(/^FROM (\S+)(?: AS (\S+))?$/gm)) {
      if (!base) continue;
      if (!stages.has(base)) expect(base, line).toMatch(/@sha256:[0-9a-f]{64}$/);
      if (stage) stages.add(stage);
    }
    // v1.11.1's commit, by full id: a tag can move, a commit id cannot.
    expect(guarded).toMatch(/^ENV OUTPOST_COMMIT=028327db959be25a8391e93ee781f8013dd22c19$/m);
    expect(guarded).not.toMatch(/^ARG OUTPOST_COMMIT\b/m);
    expect(guarded).toContain('git apply --verbose /patches/*.patch');
    expect(guarded).toContain(
      'COPY --from=outpost-build /out/outpost /out/outpost-server /usr/local/bin/',
    );
    // outpost-server embeds the portal UI from internal/portal/dist, which the
    // source holds empty: the build must produce it, or the portal is blank.
    expect(guarded).toContain('COPY --from=outpost-portal /portal/dist/ internal/portal/dist/');
    expect(guarded).toContain('test -f internal/portal/dist/index.html');
  });
});
