import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { IN_SET_LIST_MAX, inSet } from '../src/in-set.js';
import { members } from '../src/schema/index.js';

const text = (ids: string[]) => new PgDialect().sqlToQuery(inSet(members.id, ids, 'uuid'));

describe('inSet', () => {
  it('writes a few values as a list, one text per count', () => {
    const one = text(['00000000-0000-4000-8000-000000000001']);
    expect(one.sql).toBe('"members"."id" in ($1)');
    expect(one.params).toEqual(['00000000-0000-4000-8000-000000000001']);
    const ids = Array.from(
      { length: IN_SET_LIST_MAX },
      (_, i) => `00000000-0000-4000-8000-00000000000${i}`,
    );
    expect(text(ids).params).toEqual(ids);
    expect(text(ids).sql).not.toContain('any(');
  });

  it('writes more values, or none, as one array', () => {
    const ids = Array.from(
      { length: IN_SET_LIST_MAX + 1 },
      (_, i) => `00000000-0000-4000-8000-00000000000${i}`,
    );
    const many = text(ids);
    expect(many.sql).toBe('"members"."id" = any($1::uuid[])');
    expect(many.params).toEqual([ids]);
    expect(text([]).sql).toBe('"members"."id" = any($1::uuid[])');
  });
});
