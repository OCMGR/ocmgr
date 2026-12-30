/**
 * `piece:zoom`: webinars → community events; registrants and the
 * participant report → `event_registered` / `event_attended`, joined to the
 * event through `zoom:event:<id>` exactly as Luma's are.
 */

import { readFileSync } from 'node:fs';
import { parseMapping } from '@ocmgr/connector-catalogue';
import { describe, expect, it } from 'vitest';
import { pieceMapping, pieceMappings } from '../src/catalogue.js';
import {
  createPieceConnector,
  mapPieceResult,
  pieceConfigSchema,
  reviewedPattern,
} from '../src/connector.js';
import { context, fakeRuntime, stored } from './breadth-fakes.js';

const WEBINARS = {
  page_size: 300,
  next_page_token: '',
  webinars: [
    {
      id: 85746065432,
      uuid: 'z8yAAAAA8bbbQ==',
      topic: 'Community call',
      start_time: '2026-09-10T17:00:00Z',
      timezone: 'Europe/London',
      duration: 60,
      join_url: 'https://zoom.us/j/85746065432?pwd=passcode',
      agenda: 'internal agenda, never stored',
    },
    // A value that is not a webinar id is not walked: it would be a path.
    { id: '../../users/me', topic: 'Not a webinar', start_time: '2026-09-11T17:00:00Z' },
    {
      id: 91234567890,
      topic: 'Office hours',
      start_time: '2026-11-01T17:00:00Z',
      timezone: 'UTC',
    },
  ],
};
const REGISTRANTS: Record<string, unknown> = {
  '85746065432': {
    next_page_token: '',
    registrants: [
      {
        id: 'reg-ada',
        email: 'Ada@Example.com',
        first_name: 'Ada',
        last_name: 'Lovelace',
        create_time: '2026-09-01T10:00:00Z',
        status: 'approved',
        phone: '+44 20 7946 0000',
        comments: 'SECRET-COMMENT',
        custom_questions: [{ title: 'Why?', value: 'SECRET-ANSWER' }],
        join_url: 'https://zoom.us/w/85746065432?tk=SECRET-TOKEN',
      },
    ],
  },
  '91234567890': { next_page_token: '', registrants: [] },
};
const PARTICIPANTS: Record<string, unknown> = {
  '85746065432': {
    next_page_token: '',
    participants: [
      {
        id: 'zoom-ada',
        registrant_id: 'reg-ada',
        name: 'Ada Lovelace',
        user_email: 'ada@example.com',
        join_time: '2026-09-10T17:01:00Z',
        leave_time: '2026-09-10T17:20:00Z',
        duration: 1140,
      },
      // A rejoin is the same attendance.
      {
        id: 'zoom-ada',
        registrant_id: 'reg-ada',
        name: 'Ada Lovelace',
        user_email: 'ada@example.com',
        join_time: '2026-09-10T17:25:00Z',
        duration: 1800,
      },
      // Neither a registrant id nor a Zoom user id: a report row, not a person.
      { id: '', name: 'Dial-in caller', join_time: '2026-09-10T17:02:00Z' },
    ],
  },
};

function zoomRuntime() {
  return fakeRuntime((url) => {
    if (url === '/users/me/webinars') return { status: 200, body: WEBINARS };
    const registrants = /^\/webinars\/(\d+)\/registrants$/.exec(url);
    if (registrants) return { status: 200, body: REGISTRANTS[registrants[1] as string] };
    const report = /^\/past_webinars\/(\d+)\/participants$/.exec(url);
    if (report) {
      const body = PARTICIPANTS[report[1] as string];
      // Zoom answers 404 for the report of a webinar not yet held.
      return body === undefined ? { status: 404, body: {} } : { status: 200, body };
    }
    return undefined;
  });
}

async function walk(runtime = zoomRuntime()) {
  const connector = createPieceConnector(pieceMapping('piece:zoom'), runtime);
  const ctx = context(connector.configSchema.parse({}));
  const pages = [];
  let cursor = null;
  for (let i = 0; i < 50; i++) {
    const page = await connector.backfill(ctx, cursor);
    pages.push(page);
    cursor = page.nextCursor;
    if (cursor === null) break;
  }
  return {
    runtime,
    fragments: pages.flatMap((p) => p.fragments),
    activities: pages.flatMap((p) => p.activities),
    events: pages.flatMap((p) => p.events ?? []),
    pages,
  };
}

describe('piece:zoom', () => {
  it('selects the first valid join and its profile per resolved webinar attendee', () => {
    const ctx = context({ enabled: true });
    const mapping = pieceMapping('zoom');
    const row = {
      ocmgr_parent: { id: '85746065432' },
      registrant_id: 'ada',
      id: 'u1',
      name: 'Rejoin',
      join_time: '2026-09-10T17:01:00.123456Z',
    };
    const first = { ...row, id: '', name: 'First', join_time: '2026-09-10T18:01:00.123+01:00' };
    for (const joins of [
      [row, first],
      [first, row],
    ]) {
      const page = mapPieceResult(
        mapping,
        'attendance',
        [
          { ...row, join_time: 'invalid' },
          ...joins,
          { ...row, registrant_id: 'bob' },
          { ...row, registrant_id: '' },
          { ...first, ocmgr_parent: { id: '85746065433' } },
        ],
        ctx,
      );
      expect(page.activities).toMatchObject([
        {
          externalId: '85746065432:registrant:ada:event_attended',
          occurredAt: '2026-09-10T17:01:00.123Z',
        },
        { identityExternalId: 'registrant:bob' },
        { identityExternalId: 'zoom_user:u1' },
        { externalId: '85746065433:registrant:ada:event_attended' },
      ]);
      expect(page.fragments.map((f) => f.value)).toEqual(['First', 'Rejoin', 'Rejoin', 'First']);
    }
  });

  it('preserves fractional calendar times and clips a title before a split character', () => {
    const prefix = 'a'.repeat(511);
    const start = '2026-09-10T17:01:00.123456Z';
    const page = mapPieceResult(
      pieceMapping('zoom'),
      'webinars',
      [{ id: 85746065432, topic: `${prefix}🎉`, start_time: start }],
      context({ enabled: true }),
    );
    expect(page.events).toMatchObject([{ title: prefix, startsAt: start }]);
  });

  it('rejects competing rules for choosing an attendance row', () => {
    const text = readFileSync(
      new URL('../../../connectors/catalogue/pieces/zoom.yaml', import.meta.url),
      'utf8',
    );
    expect(() =>
      parseMapping(
        text.replace(
          'earliest_per_activity: true',
          'earliest_per_activity: true\n    dedupe_key: [event]',
        ),
        'zoom.yaml',
      ),
    ).toThrow(/earliest_per_activity/);
  });
  it('writes one online community event per webinar, with no join link', async () => {
    const { events } = await walk();
    expect(events.map((e) => e.externalId).sort()).toEqual(['85746065432', '91234567890']);
    const call = events.find((e) => e.externalId === '85746065432');
    expect(call).toEqual({
      externalId: '85746065432',
      threadRef: 'zoom:event:85746065432',
      title: 'Community call',
      startsAt: '2026-09-10T17:00:00.000Z',
      endsAt: null,
      timezone: 'Europe/London',
      venue: 'online',
      platform: 'zoom',
      url: null,
      status: 'scheduled',
      cancellationKnown: false,
    });
  });

  it('turns registrants and attendees into activity on the event thread', async () => {
    const { activities, fragments } = await walk();
    const registered = activities.filter((a) => a.type === 'event_registered');
    const attended = activities.filter((a) => a.type === 'event_attended');
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      externalId: '85746065432:registrant:reg-ada:event_registered',
      identityExternalId: 'registrant:reg-ada',
      occurredAt: '2026-09-01T10:00:00.000Z',
      payload: {
        title: 'Community call',
        thread_ref: 'zoom:event:85746065432',
        event_id: '85746065432',
      },
    });
    // One attendance per person per webinar, at the first join, on the
    // registration's identity, saying how attendance is known.
    expect(attended).toHaveLength(1);
    expect(attended[0]).toMatchObject({
      externalId: '85746065432:registrant:reg-ada:event_attended',
      identityExternalId: 'registrant:reg-ada',
      occurredAt: '2026-09-10T17:01:00.000Z',
      payload: { thread_ref: 'zoom:event:85746065432', attendance_basis: 'joined' },
    });
    expect(fragments.filter((f) => f.field === 'email').map((f) => f.value)).toContain(
      'ada@example.com',
    );
  });

  it('never stores registration answers, comments, join links or durations', async () => {
    const { pages } = await walk();
    const text = pages.map(stored).join('\n');
    for (const secret of [
      'SECRET-COMMENT',
      'SECRET-ANSWER',
      'SECRET-TOKEN',
      'passcode',
      'internal agenda',
      '+44 20',
      '1140',
      'duration',
    ])
      expect(text).not.toContain(secret);
  });

  it('marks no address verified', async () => {
    const { fragments } = await walk();
    expect(fragments.length).toBeGreaterThan(0);
    expect(fragments.every((f) => f.verified === false)).toBe(true);
  });

  it('is idempotent: a second walk produces the same rows', async () => {
    const first = await walk();
    const second = await walk();
    const key = (w: Awaited<ReturnType<typeof walk>>) =>
      JSON.stringify([
        w.activities.map((a) => a.externalId).sort(),
        w.events.map((e) => e.externalId).sort(),
      ]);
    expect(key(second)).toBe(key(first));
  });

  it('walks only parent ids of the reviewed shape, into relative paths', async () => {
    const { runtime } = await walk();
    const urls = runtime.asked.map((a) => a.url ?? '');
    expect(urls.every((u) => u.startsWith('/') && !u.includes('://'))).toBe(true);
    expect(urls.some((u) => u.includes('..') || u.includes('users/me/registrants'))).toBe(false);
    expect(urls).toContain('/past_webinars/91234567890/participants');
    // The webinar not yet held answered 404, which ended its report and nothing else.
  });

  it('polls both walks with their own cursors and cadence', () => {
    const mapping = pieceMapping('piece:zoom');
    expect(mapping.piece.triggers.map((t) => [t.name, t.kind, t.cadence_minutes])).toEqual([
      ['webinar-registrants', 'recipe-poll', 60],
      ['webinar-attendance', 'recipe-poll', 60],
      ['zoom-events', 'recipe-poll', 60],
      ['webinar-past-occurrences', 'recipe-poll', 60],
    ]);
    expect(mapping.piece.setup.auth).toMatchObject({
      scopes: [
        'webinar:read:list_webinars',
        'webinar:read:list_registrants',
        'webinar:read:list_past_participants',
      ],
    });
  });
});

/**
 * The loader's anchoring rule is a check on the pattern's text,
 * which `^[0-9]{9,12}|me$` passes while matching `../../users/me` — the anchors
 * bind to the alternatives, so each half matches a prefix or a suffix. The host
 * compiles every reviewed pattern as `^(?:…)$`, so each alternative has to match
 * the whole value.
 */
describe('reviewed patterns are anchored by the host, not by their text', () => {
  const alternation = '^[0-9]{9,12}|me$';

  it('walks no parent id outside the shape when a fan-out pattern alternates', async () => {
    const mapping = structuredClone(pieceMapping('piece:zoom'));
    for (const recipe of [
      ...mapping.piece.backfill,
      ...mapping.piece.triggers.flatMap((t) => (t.recipe ? [t.recipe] : [])),
    ])
      if (recipe.each) recipe.each.id_pattern = alternation;
    const runtime = zoomRuntime();
    const connector = createPieceConnector(mapping, runtime);
    const ctx = context(connector.configSchema.parse({}));
    let cursor: Parameters<typeof connector.backfill>[1] = null;
    for (let i = 0; i < 50; i++) {
      const page = await connector.backfill(ctx, cursor);
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    const urls = runtime.asked.map((a) => a.url ?? '');
    expect(urls).toContain('/webinars/85746065432/registrants');
    expect(urls.filter((u) => u.includes('..') || u.includes('users%2Fme'))).toEqual([]);
  });

  it('refuses a config value outside the shape when a prop pattern alternates', () => {
    const mapping = structuredClone(pieceMapping('piece:typeform'));
    const [name, prop] = Object.entries(mapping.piece.props).find(([, p]) => p.pattern) ?? [];
    if (name === undefined || prop === undefined) throw new Error('typeform has a patterned prop');
    prop.pattern = '^[A-Za-z0-9]{6,32}|x$';
    const schema = pieceConfigSchema(mapping);
    expect(() => schema.parse({ [name]: 'abcdef12' })).not.toThrow();
    expect(() => schema.parse({ [name]: '../../x' })).toThrow('This value is not accepted.');
    expect(() => schema.parse({ [name]: 'abcdef12/../../x' })).toThrow();
  });

  // The wrap cannot narrow an alternative that matches anything alone; the
  // loader refuses a pattern that lets through "", ".", ".." or "../x".
  it('is refused by the loader when its wrapped form admits a dot segment', () => {
    const file = new URL('../../../connectors/catalogue/pieces/zoom.yaml', import.meta.url);
    const text = readFileSync(file, 'utf8');
    expect(() => parseMapping(text, 'zoom.yaml')).not.toThrow();
    const bad = text.replace("id_pattern: '^[0-9]{9,12}$'", () => "id_pattern: '^[0-9]{9,12}|.*$'");
    expect(bad).not.toBe(text);
    expect(() => parseMapping(bad, 'zoom.yaml')).toThrow(/must refuse/);
    const typeform = new URL('../../../connectors/catalogue/pieces/typeform.yaml', import.meta.url);
    const form = readFileSync(typeform, 'utf8');
    const badProp = form.replace(
      "pattern: '^[A-Za-z0-9]{6,32}$'",
      () => "pattern: '^[A-Za-z0-9.]{1,32}$'",
    );
    expect(badProp).not.toBe(form);
    expect(() => parseMapping(badProp, 'typeform.yaml')).toThrow(
      /prop pattern used in a path must refuse/,
    );
    // A segment-shaped pattern that admits a "/" is refused too: a substituted
    // path value is one segment (`^[0-9]+(/.*)?$` would let `1/../../admin` by).
    for (const slash of ['^[0-9]{9,12}(/.*)?$', '^x/.*$']) {
      const withSlash = text.replace("id_pattern: '^[0-9]{9,12}$'", () => `id_pattern: '${slash}'`);
      expect(() => parseMapping(withSlash, 'zoom.yaml'), slash).toThrow(/any value with a "\/"/);
    }
    // Every shipped mapping loads under the rule (pieceMappings parses them all).
    expect(pieceMappings().length).toBeGreaterThan(0);
  });

  it('wraps without changing what an already-anchored pattern matches', () => {
    expect(reviewedPattern('^[0-9]{9,12}$').test('85746065432')).toBe(true);
    expect(reviewedPattern('^[0-9]{9,12}$').test('8574606543x')).toBe(false);
    expect(reviewedPattern(alternation).test('../../users/me')).toBe(false);
  });
});

/**
 * The fan-out queue is the stored cursor and is bounded at 1000. A vendor
 * that ignores page_size and returns more parents must be refused before
 * storing a cursor that every later tick would fail to parse.
 */
describe('a parent page larger than the fan-out queue', () => {
  it('is refused when it is read, saying why, instead of stored as a cursor', async () => {
    const webinars = Array.from({ length: 1001 }, (_, i) => ({
      id: 85_000_000_000 + i,
      topic: `Webinar ${i}`,
      start_time: '2026-09-10T17:00:00Z',
    }));
    const runtime = fakeRuntime((url) =>
      url === '/users/me/webinars'
        ? { status: 200, body: { next_page_token: '', webinars } }
        : { status: 200, body: { next_page_token: '', registrants: [] } },
    );
    const connector = createPieceConnector(pieceMapping('piece:zoom'), runtime);
    const ctx = context(connector.configSchema.parse({}));
    await expect(connector.backfill(ctx, null)).rejects.toThrow(/ignored the recipe's page size/);
  });
});
