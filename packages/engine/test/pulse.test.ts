import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { classifyError } from '../src/errors.js';
import places from '../src/geography/places.json' with { type: 'json' };
import { approximatePlace } from '../src/geography.js';
import { tagMember } from '../src/labels.js';
import { communityPulse, pulseWindow, StatsOptions } from '../src/pulse.js';
import { stats } from '../src/stats.js';

describe('adaptive activity windows and approximate places', () => {
  const now = new Date('2026-09-13T12:00:00Z');
  it('widens for quiet communities and never hides the age behind an old snapshot', () => {
    expect(pulseWindow(new Date(now.getTime() - 20 * 60_000), now)).toBe(30);
    expect(pulseWindow(new Date(now.getTime() - 90 * 60_000), now)).toBe(120);
    expect(pulseWindow(new Date(now.getTime() - 5 * 86400_000), now)).toBe(10080);
    expect(pulseWindow(undefined, now)).toBe(40320);
  });
  it('refuses a source that is not a source kind as the caller’s mistake', () => {
    // Left to the enum cast, a typo would be a Postgres error: DATABASE, exit 4.
    const refused = StatsOptions.safeParse({ pulse: true, source: 'githb' });
    expect(refused.success).toBe(false);
    if (!refused.success) expect(classifyError(refused.error).code).toBe('USAGE');
    expect(StatsOptions.parse({ pulse: true, source: 'github' })).toEqual({
      pulse: true,
      source: 'github',
    });
  });
  it('recognises city/country aliases but only returns whole-degree area coordinates', () => {
    expect(approximatePlace('London', 'UK')).toMatchObject({
      country: 'GB',
      precision: 'city',
      latitude: 52,
      longitude: 0,
    });
    expect(approximatePlace('London, United Kingdom', null)?.country).toBe('GB');
    expect(approximatePlace('Bengaluru', 'India')?.country).toBe('IN');
    expect(approximatePlace('Atlantis', 'Germany')).toMatchObject({
      country: 'DE',
      precision: 'country',
    });
    expect(approximatePlace(null, 'FR')?.precision).toBe('country');
    expect(approximatePlace('Remote', null)).toBeUndefined();
    expect(approximatePlace('Portland', null)).toBeUndefined();
  });
  it('does not guess past an unknown country or mistake a state suffix for a country', () => {
    expect(approximatePlace('Berlin', 'Atlantis')).toBeUndefined();
    expect(approximatePlace('Vancouver, CA', null)).toBeUndefined();
    expect(approximatePlace('Vancouver, Washington', null)).toBeUndefined();
    expect(approximatePlace('Augusta, Georgia', null)).toBeUndefined();
    expect(approximatePlace('Vancouver, Canada', null)?.country).toBe('CA');
    expect(approximatePlace('Berlin', '   ')?.country).toBe('DE');
  });
  it('recognises small countries omitted from the coarse basemap', () => {
    expect(approximatePlace(null, 'Singapore')).toMatchObject({
      country: 'SG',
      precision: 'country',
    });
    expect(approximatePlace(null, 'Monaco')).toMatchObject({ country: 'MC', precision: 'country' });
    expect(approximatePlace('Singapore', 'SG')).toMatchObject({ country: 'SG', precision: 'city' });
  });
  it('gives every catalog country name and code priority over other countries’ aliases', () => {
    for (const [name, code] of places.countries as [string, string, ...unknown[]][]) {
      expect(approximatePlace(null, name)?.country, name).toBe(code);
      expect(approximatePlace(null, code.toLowerCase())?.country, code).toBe(code);
    }
    expect(approximatePlace('Madrid', 'ES')).toEqual(approximatePlace('Madrid', 'Spain'));
    expect(approximatePlace(null, 'NGA')?.country).toBe('NG');
    // Both Saint Martin and Sint Maarten list this translated alias.
    expect(approximatePlace(null, 'San Martín')).toBeUndefined();
  });
  it('accepts a city’s own code even when the country table lacks its territory', () => {
    for (const [city, code] of [
      ['Cayenne', 'GF'],
      ['Fort-de-France', 'MQ'],
      ['Longyearbyen', 'SJ'],
    ] as const) {
      expect(approximatePlace(city, code.toLowerCase())).toMatchObject({
        country: code,
        precision: 'city',
      });
    }
    expect(approximatePlace(null, 'GF')).toBeUndefined();
    expect(approximatePlace('Madrid', 'GF')).toBeUndefined();
    expect(approximatePlace('Cayenne, Spain', 'GF')).toBeUndefined();
    expect(approximatePlace('Cayenne', 'MQ')).toBeUndefined();
  });
  it('keeps country codes tied to their principal area, not a dependency sharing the code', () => {
    for (const [code, name] of [
      ['FR', 'France'],
      ['AU', 'Australia'],
      ['KZ', 'Kazakhstan'],
      ['BR', 'Brazil'],
    ]) {
      expect(approximatePlace(null, code ?? null)).toEqual(approximatePlace(null, name ?? null));
      expect(approximatePlace(null, code ?? null)?.label).toBe(name);
    }
    expect(approximatePlace('Tokyo, 日本', null)?.country).toBe('JP');
  });
});

describe.skipIf(databaseUrl() === null)('Pulse over the tenant graph', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection, { activity: 30 });
      const secondAccount = await seedIdentity(tx, connection, { activity: 25 });
      await tx
        .update(schema.identities)
        .set({ memberId: person.memberId })
        .where(eq(schema.identities.id, secondAccount.id));
      await tx.insert(schema.memberProfiles).values({
        memberId: person.memberId,
        attrs: { name: 'Ada', location_city: ['London'], location_country: 'UK' },
      });
      const unknown = await seedIdentity(tx, connection, { activity: 2 });
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: unknown.memberId, attrs: { location_city: 'Remote' } });
      const team = await seedIdentity(tx, connection, { activity: 80 });
      await tagMember(tx, { memberId: team.memberId, tag: 'team', actor: { type: 'system' } });
      await tx.insert(schema.activityEvents).values([
        {
          connectionId: connection,
          identityId: person.id,
          externalId: 'future',
          type: 'message',
          occurredAt: new Date(Date.now() + 86400_000),
        },
        {
          connectionId: connection,
          identityId: person.id,
          externalId: 'previous',
          type: 'message',
          occurredAt: new Date(Date.now() - 45 * 60_000),
        },
      ]);
    });
    await t.db.tenant(other, async (tx) => {
      const c = await seedConnection(tx);
      await seedIdentity(tx, c, { activity: 500 });
    });
  });
  afterAll(async () => {
    await t?.close();
  });
  it('keeps the headline, histogram, sources, map and feed in the same scope', async () => {
    const p = await t.db.tenant(ws, (tx) => communityPulse(tx));
    expect(p.windowMinutes).toBe(30);
    expect(p.events).toBe(57);
    expect(p.activeMembers).toBe(2);
    expect(p.previousEvents).toBe(1);
    expect(p.mappedMembers).toBe(1);
    expect(p.countries).toBe(1);
    expect(p.locations).toHaveLength(1);
    expect(p.histogram).toHaveLength(30);
    expect(p.histogram.reduce((a, b) => a + b, 0)).toBe(p.events);
    expect(p.sources).toEqual([{ source: 'github', events: 57, lastEventAt: expect.any(String) }]);
    expect(p.recentEvents).toHaveLength(6);
    expect(p.recentEvents.every((e) => !e.team && e.occurredAt <= p.asOf)).toBe(true);
  });
  it('keeps the latest source timestamp as precise as recent activity across buckets', async () => {
    const isolated = await seedWorkspace(t.system);
    const pulse = await t.db.tenant(isolated, async (tx) => {
      const c = await seedConnection(tx);
      const person = await seedIdentity(tx, c);
      await tx.execute(sql`
        insert into activity_events (connection_id, identity_id, external_id, type, occurred_at)
        select ${c}::uuid, ${person.id}::uuid, age::text, 'message',
               date_trunc('second', now()) - age
        from unnest(array[interval '2 days', interval '0.999877 seconds',
                          interval '0.999873 seconds']) as times(age)
      `);
      return communityPulse(tx);
    });
    expect(pulse.sources[0]?.lastEventAt).toMatch(/\.000127Z$/);
    expect(pulse.sources[0]?.lastEventAt).toBe(pulse.recentEvents[0]?.occurredAt);
  });
  it('filters sources on the server and gives an honest quiet/empty window', async () => {
    const p = await t.db.tenant(ws, (tx) => communityPulse(tx, 'slack'));
    expect(p.windowMinutes).toBe(40320);
    expect(p.events).toBe(0);
    expect(p.activeMembers).toBe(0);
    expect(p.locations).toEqual([]);
    expect(p.recentEvents).toEqual([]);
  });
  it('does not attach an expensive pulse to the ordinary sidebar stats', async () => {
    expect((await t.db.tenant(ws, (tx) => stats(tx))).pulse).toBeUndefined();
    expect((await t.db.tenant(ws, (tx) => stats(tx, { pulse: true }))).pulse?.events).toBe(57);
  });
});
