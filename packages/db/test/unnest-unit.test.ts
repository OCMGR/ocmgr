import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { unnestRows } from '../src/unnest.js';

const dialect = new PgDialect();

describe('unnestRows', () => {
  it('binds one typed array per column, preserving SQL NULL and JSON null separately', () => {
    const rows = [
      {
        id: '018f0000-0000-7000-8000-000000000010',
        value: '雪😀"\\,{}',
        json: '{"a":null}',
        flag: true,
        at: '2026-01-01T00:00:00.123456Z',
      },
      { id: null, value: null, json: null, flag: false, at: null },
      { id: null, value: 'null', json: 'null', flag: null, at: null },
    ];
    const query = dialect.sqlToQuery(
      sql`select payload::jsonb from ${unnestRows(rows, [
        ['id', 'uuid', (r) => r.id],
        ['odd"name', 'text', (r) => r.value],
        ['payload', 'text', (r) => r.json],
        ['verified', 'boolean', (r) => r.flag],
        ['observed_at', 'timestamptz', (r) => r.at],
      ])}`,
    );
    expect(query.sql).toBe(
      'select payload::jsonb from unnest($1::uuid[], $2::text[], $3::text[], $4::boolean[], $5::timestamptz[]) as input("id", "odd""name", "payload", "verified", "observed_at")',
    );
    expect(query.params).toEqual([
      [rows[0]?.id, null, null],
      ['雪😀"\\,{}', null, 'null'],
      ['{"a":null}', null, 'null'],
      [true, false, null],
      ['2026-01-01T00:00:00.123456Z', null, null],
    ]);
  });

  it('keeps query text and parameter count independent of slice length, including empty slices', () => {
    const render = (rows: string[]) =>
      dialect.sqlToQuery(unnestRows(rows, [['value', 'text', (r) => r]]));
    const empty = render([]);
    const full = render(Array.from({ length: 1000 }, (_, i) => String(i)));
    expect(empty.sql).toBe(full.sql);
    expect(empty.params).toEqual([[]]);
    expect(full.params).toHaveLength(1);
    expect(full.params[0]).toHaveLength(1000);
  });
});
