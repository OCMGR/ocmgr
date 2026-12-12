import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import * as schema from '../packages/db/src/schema/index.js';
import { localLinks, markdownRows, missingLinks } from './compliance-helpers.js';
import { read } from './workspace.js';

// Resolve Drizzle through its owning workspace; no root runtime dependency.
const requireDb = createRequire(new URL('../packages/db/package.json', import.meta.url));
const { is, Table } = requireDb('drizzle-orm');
const { getTableConfig } = requireDb('drizzle-orm/pg-core');
const tables = Object.values(schema)
  .filter((value) => is(value, Table))
  .map((value) => {
    const config = getTableConfig(value) as { name: string; schema?: string };
    return config;
  });
const path = 'docs/compliance/data-retention.md';
const rows = markdownRows(path);

describe('data retention inventory', () => {
  it('classifies every tenant and auth table from the schema without stale public rows', () => {
    const publicTables = tables
      .filter((t) => !t.schema || t.schema === 'public')
      .map((t) => t.name);
    const names = rows.map((row) => row[0]?.replaceAll('`', '') ?? '');
    expect(publicTables.length).toBeGreaterThan(60);
    expect(new Set(names).size).toBe(names.length);
    for (const name of publicTables) expect(names, name).toContain(name);
    for (const name of names.filter((n) => /^\w+$/.test(n))) expect(publicTables).toContain(name);
    for (const name of schema.AUTH_TABLES) expect(names).toContain(name);
  });

  it('names real mechanisms and valid classifications for every row', () => {
    for (const row of rows) {
      expect(row).toHaveLength(5);
      const [name, classification, retention = '', mechanism = '', adr = ''] = row;
      expect(['personal', 'pseudonymous', 'operational', 'secret']).toContain(classification);
      expect(retention.length, name).toBeGreaterThan(20);
      expect(adr).toMatch(/^ADR \d{4}$/);
      expect(missingLinks(mechanism, path), name).toEqual([]);
      const sources = localLinks(mechanism, path);
      expect(sources.length, name).toBeGreaterThan(0);
      const symbols = [...mechanism.matchAll(/`(\w+)`/g)].map((match) => match[1]);
      for (const source of sources) {
        if (source.endsWith('.ts')) {
          expect(symbols.length, `${name}: name a real function or class`).toBeGreaterThan(0);
        } else if (source.endsWith('.yml')) {
          const workflow = parse(read(source)) as { jobs: Record<string, unknown> };
          expect(Object.keys(workflow.jobs).length, name).toBeGreaterThan(0);
        } else {
          expect(source).toMatch(/^(packages\/db\/migrations\/.*\.sql|deploy\/.*\.(sh|mjs))$/);
        }
      }
      for (const [, symbol] of mechanism.matchAll(/`(\w+)`/g)) {
        const declaration = new RegExp(
          `(?:function\\s+${symbol}\\s*\\(|(?:const|class)\\s+${symbol}\\b)`,
          'i',
        );
        expect(
          sources.some((source) => declaration.test(read(source))),
          `${name}: ${symbol}`,
        ).toBe(true);
      }
    }
  });
});
