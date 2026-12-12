import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { listSegments } from '../src/segment-store.js';
import { measurePool } from './measure-pool.js';

it.skipIf(databaseUrl() === null)(
  'shares vocabulary reads while keeping each segment labels separate',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const fixture = await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`insert into tags(name) select 'Vocabulary '||n from generate_series(1,1000)n`,
        );
        const tags = await tx
          .insert(schema.tags)
          .values([
            { name: 'First' },
            { name: 'Second' },
            { name: 'Removed', deletedAt: new Date() },
          ])
          .returning();
        const first = tags[0];
        const second = tags[1];
        const removed = tags[2];
        if (!first || !second || !removed) throw Error('Missing tags');
        const [source] = await tx
          .insert(schema.segments)
          .values({ name: 'Source', definition: {} })
          .returning();
        if (!source) throw Error('Missing source segment');
        await tx.insert(schema.segments).values(
          Array.from({ length: 25 }, (_, n) => ({
            name: `Page ${String(n).padStart(2, '0')}`,
            definition: {
              filter: {
                all: [
                  {
                    field: 'contact.tags',
                    op: 'any_of',
                    value: [n % 2 ? second.id : first.id, removed.id, 'Unknown legacy tag'],
                  },
                  { field: 'contact.segments', op: 'any_of', value: [source.id] },
                ],
              },
            },
            statuses: [
              {
                key: 'ready',
                label: 'Ready',
                tone: 'healthy',
                filter: {
                  field: 'contact.tags',
                  op: 'any_of',
                  value: [n % 2 ? second.id : first.id],
                },
              },
            ],
          })),
        );
        return { first, second, removed, source };
      });
      const measured = measurePool(t.pool);
      const db = createDb(measured.pool);
      const reports = [];
      for (const label of ['before rename', 'after rename']) {
        measured.statements.length = 0;
        const started = performance.now();
        const page = await db.tenant(ws, (tx) => listSegments(tx, { query: 'Page', limit: 25 }));
        const vocabularies = measured.statements.filter((s) =>
          /^select "id", "name", "deleted_at" from "(?:tags|segments)"$/.test(s.text),
        );
        reports.push({
          label,
          ms: performance.now() - started,
          queries: vocabularies.length,
          rows: vocabularies.reduce((n, s) => n + s.rows, 0),
        });
        expect(page.segments).toHaveLength(25);
        for (const [n, segment] of page.segments.entries()) {
          const tag = n % 2 ? fixture.second : fixture.first;
          expect(segment.referenceLabels).toEqual({
            [tag.id]: label === 'after rename' && n % 2 === 0 ? 'First renamed' : tag.name,
            [fixture.source.id]: 'Source',
            // An archived reference is shown by name and marked as archived.
            [fixture.removed.id]: 'Removed (archived)',
          });
          expect(JSON.stringify(segment.definition)).toContain(fixture.removed.id);
          expect(JSON.stringify(segment.definition)).toContain('Unknown legacy tag');
        }
        expect(vocabularies).toHaveLength(2);
        if (label === 'before rename')
          await t.db.tenant(ws, (tx) =>
            tx.execute(
              sql`update tags set name='First renamed' where id=${fixture.first.id}::uuid`,
            ),
          );
      }
      measured.statements.length = 0;
      const plain = await db.tenant(ws, (tx) => listSegments(tx, { query: 'Source' }));
      expect(plain.segments).toHaveLength(1);
      expect(plain.segments[0]?.referenceLabels).toEqual({});
      expect(
        measured.statements.some((s) => /^select "id", "name", "deleted_at" from/.test(s.text)),
      ).toBe(false);
      writeFileSync(
        join(tmpdir(), 'ocmgr-segment-reference-performance.json'),
        JSON.stringify(reports, null, 2),
      );
    } finally {
      await t.close();
    }
  },
);
