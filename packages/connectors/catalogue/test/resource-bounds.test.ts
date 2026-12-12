import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applyJson,
  applyJsonRecord,
  applyRecord,
  Mapping,
  MappingBudget,
  planFor,
} from '../src/index.js';

function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Missing test fixture');
  return value;
}

const ctx = { connectionId: 'connection', ingestRunId: 'run', observedAt: '2026-09-26T00:00:00Z' };
function mapping() {
  return Mapping.parse({
    id: 'bounded',
    version: 1,
    title: 'Bounded mapping',
    format: 'json',
    source_kind: 'generic',
    streams: {
      users: {
        records: '/users',
        external_id: { from: ['id'], fallback: 'drop' },
        unknown_columns: 'ignore',
        columns: {
          id: { aliases: ['id'], skip: true },
          name: { aliases: ['name'], field: 'name', split: ';' },
        },
      },
    },
  });
}
const refused = /Mapping exceeds its resource budget/;

describe('mapping resource budgets', () => {
  it('preserves ordinary multi-value mappings and refuses excessive tokens within one small record', () => {
    expect(
      applyJson(mapping(), { users: [{ id: 'a', name: 'Ada;Grace' }] }, ctx).fragments.map(
        (f) => f.value,
      ),
    ).toEqual(['Ada', 'Grace']);
    expect(() =>
      applyJson(mapping(), { users: [{ id: 'a', name: 'a;'.repeat(3000) }] }, ctx),
    ).toThrow(refused);
  });

  it('bounds cumulative output across records and streams, even when each record fits', () => {
    const value = { id: 'a', name: 'Ada' };
    expect(() =>
      applyJson(mapping(), { users: [value, value] }, ctx, new MappingBudget(10000, 8)),
    ).toThrow(refused);
    const multi = mapping();
    multi.streams.other = present(multi.streams.users);
    expect(() => applyJson(multi, { users: [value] }, ctx, new MappingBudget(10000, 8))).toThrow(
      refused,
    );
  });

  it('bounds JSON array joins, including separator bytes before concatenation', () => {
    const m = mapping();
    present(present(m.streams.users).columns.name).split = ';'.repeat(20);
    expect(() =>
      applyJson(
        m,
        { users: [{ id: 'a', name: ['a', 'b', 'c', 'd'] }] },
        ctx,
        new MappingBudget(40),
      ),
    ).toThrow(refused);
  });

  it('bounds derived joins and retained repeated identity IDs', () => {
    const m = mapping();
    present(m.streams.users).derived = [
      { field: 'name', join: ['name', 'name'], separator: '-'.repeat(30), verified: false },
    ];
    expect(() =>
      applyJson(m, { users: [{ id: 'a', name: 'Ada' }] }, ctx, new MappingBudget(50)),
    ).toThrow(refused);
    expect(() =>
      applyJson(
        mapping(),
        { users: [{ id: 'x'.repeat(60), name: 'a;b;c' }] },
        ctx,
        new MappingBudget(300),
      ),
    ).toThrow(refused);
  });

  it('charges repeated dedupe references before hashing and preserves historical hash bytes', () => {
    const m = mapping();
    const stream = present(m.streams.users);
    stream.dedupe_key = ['name', 'id', 'name'];
    const record = applyJsonRecord(m, 'users', { id: 'a', name: 'Ada;Grace' }, ctx);
    const expected = createHash('sha256')
      .update('Ada\u0001Grace\u0000a\u0000Ada\u0001Grace\u0000')
      .digest('hex')
      .slice(0, 32);
    expect(record.dedupeKey).toBe(expected);
    stream.dedupe_key = Array(32).fill('name');
    expect(() =>
      applyJson(
        m,
        {
          users: [{ id: 'a', name: `${'A'.repeat(50)};${'B'.repeat(50)}` }],
        },
        ctx,
        new MappingBudget(1024, 1000),
      ),
    ).toThrow(refused);
  });

  it('charges repeated external IDs and actor selectors even when they reject their candidate', () => {
    const m = mapping();
    const stream = present(m.streams.users);
    m.source_kind = 'csv';
    stream.external_id.from = Array(32).fill('name');
    const role = `support@${'a'.repeat(40)}.com`;
    expect(() =>
      applyJson(m, { users: [{ id: 'a', name: role }] }, ctx, new MappingBudget(1024, 1000)),
    ).toThrow(refused);

    m.source_kind = 'generic';
    stream.kind = 'activity';
    stream.external_id.from = ['id'];
    stream.actor_from = Array(32).fill('name');
    present(stream.columns.name).transform = 'email';
    expect(() =>
      applyJson(
        m,
        { users: [{ id: 'a', name: 'x'.repeat(60) }] },
        ctx,
        new MappingBudget(1024, 1000),
      ),
    ).toThrow(refused);
  });

  it('charges exclusion selectors against the page even when every row is excluded', () => {
    const m = mapping();
    present(m.streams.users).exclude_records = [{ pointer: '/id', equals: 'a' }];
    expect(() =>
      applyJson(m, { users: [{ id: 'a' }, { id: 'a' }] }, ctx, new MappingBudget(1000, 1)),
    ).toThrow(refused);
  });

  it('admits a full default page of ordinary records and still bounds per-row fan-out', () => {
    // A flat 50,000-value page would refuse the default 5,000-row CSV page and a
    // 5,000-record push from about the thousandth record.
    const wide = mapping();
    Object.assign(present(wide.streams.users).columns, {
      email: { aliases: ['email'], field: 'email', transform: 'email' },
      company: { aliases: ['company'], field: 'company' },
      title: { aliases: ['title'], field: 'title' },
      location: { aliases: ['location'], field: 'location' },
    });
    const person = (i: number) => ({
      id: `u${i}`,
      name: 'Ada;Grace',
      email: `p${i}@example.com`,
      company: 'Acme',
      title: 'Engineer',
      location: 'London',
    });
    const ordinary = Array.from({ length: 5000 }, (_, i) => person(i));
    expect(applyJson(wide, { users: ordinary }, ctx).fragments).toHaveLength(30000);
    const csv = structuredClone(wide);
    csv.format = 'csv';
    const headers = ['id', 'name', 'email', 'company', 'title', 'location'];
    const plan = planFor(present(csv.streams.users), headers);
    const page = new MappingBudget();
    for (let i = 0; i < 5000; i++)
      applyRecord(csv, 'users', Object.values(person(i)), ctx, { plan, budget: page });
    // Each record fits its own budget; a full page of them is still refused.
    const fanned = Array.from({ length: 5000 }, (_, i) => ({
      id: `u${i}`,
      name: 'a;'.repeat(400),
    }));
    expect(() => applyJsonRecord(mapping(), 'users', present(fanned[0]), ctx)).not.toThrow();
    expect(() => applyJson(mapping(), { users: fanned }, ctx)).toThrow(refused);
  });

  it('shares the same budget across CSV mapping calls and counts rejected values', () => {
    const m = mapping();
    m.format = 'csv';
    present(present(m.streams.users).columns.name).transform = 'email';
    const plan = planFor(present(m.streams.users), ['id', 'name']);
    const budget = new MappingBudget(10000, 8);
    expect(applyRecord(m, 'users', ['a', 'invalid'], ctx, { plan, budget }).rejected).toHaveLength(
      1,
    );
    expect(() => applyRecord(m, 'users', ['b', 'invalid;invalid'], ctx, { plan, budget })).toThrow(
      refused,
    );
  });

  it('accepts mapping complexity exactly at each schema bound', () => {
    const m = mapping();
    const stream = present(m.streams.users);
    const accepts = (value: unknown) => {
      const parsed = Mapping.safeParse(value);
      expect(parsed.error?.issues ?? []).toEqual([]);
    };
    accepts({
      ...m,
      streams: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [String(i), stream])),
    });
    accepts({
      ...m,
      streams: {
        users: {
          ...stream,
          columns: {
            ...Object.fromEntries(
              Array.from({ length: 128 - Object.keys(stream.columns).length }, (_, i) => [
                `extra${i}`,
                { aliases: [`extra ${i}`], skip: true },
              ]),
            ),
            ...stream.columns,
          },
        },
      },
    });
    const derived = { field: 'name', join: ['name'] };
    accepts({ ...m, streams: { users: { ...stream, derived: Array(64).fill(derived) } } });
    accepts({
      ...m,
      streams: { users: { ...stream, derived: [{ ...derived, join: Array(32).fill('name') }] } },
    });
  });

  it('rejects excessive mapping complexity at the shared schema', () => {
    const m = mapping();
    const stream = present(m.streams.users);
    expect(
      Mapping.safeParse({
        ...m,
        streams: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [String(i), stream])),
      }).success,
    ).toBe(false);
    for (const field of ['dedupe_key', 'actor_from']) {
      expect(
        Mapping.safeParse({
          ...m,
          streams: { users: { ...stream, [field]: Array(129).fill('name') } },
        }).success,
      ).toBe(false);
    }
    expect(
      Mapping.safeParse({
        ...m,
        streams: { users: { ...stream, external_id: { from: Array(129).fill('name') } } },
      }).success,
    ).toBe(false);
    expect(
      Mapping.safeParse({
        ...m,
        streams: {
          users: { ...stream, exclude_records: Array(129).fill({ pointer: '/id', equals: 'a' }) },
        },
      }).success,
    ).toBe(false);
    expect(
      Mapping.safeParse({
        ...m,
        streams: {
          users: { ...stream, columns: { id: { aliases: Array(129).fill('id'), skip: true } } },
        },
      }).success,
    ).toBe(false);
    // A column that is otherwise valid, so only the count can refuse it (an
    // empty alias list would be refused on its own).
    expect(
      Mapping.safeParse({
        ...m,
        streams: {
          users: {
            ...stream,
            columns: Object.fromEntries(
              Array.from({ length: 129 }, (_, i) => [
                String(i),
                { aliases: [`c${i}`], skip: true },
              ]),
            ),
          },
        },
      }).error?.issues.map((issue) => issue.message),
    ).toEqual(['At most 128 mapping columns are allowed']);
    const derived = { field: 'name', join: ['name'] };
    expect(
      Mapping.safeParse({
        ...m,
        streams: { users: { ...stream, derived: Array(65).fill(derived) } },
      }).success,
    ).toBe(false);
    expect(
      Mapping.safeParse({
        ...m,
        streams: { users: { ...stream, derived: [{ ...derived, join: Array(33).fill('name') }] } },
      }).success,
    ).toBe(false);
  });
});
