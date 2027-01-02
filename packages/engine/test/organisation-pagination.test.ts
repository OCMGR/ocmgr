import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { exportOrganisationPages } from '../src/exports.js';
import { listOrganisations, organisationsForMember } from '../src/organisations.js';

describe.skipIf(databaseUrl() === null)(
  'organisation pagination with tied names and counts',
  () => {
    let t: TestDatabase;
    let workspace: string;
    let expected: string[];
    beforeAll(async () => {
      t = await freshDatabase();
      workspace = await seedWorkspace(t.system);
      expected = await t.db.tenant(workspace, async (tx) => {
        const rows = await tx
          .insert(schema.organisations)
          .values(
            Array.from({ length: 600 }, (_, i) => ({
              key: `domain:shared-${i}.test`,
              kind: 'email_domain',
              name: 'Shared company',
            })),
          )
          .returning({ id: schema.organisations.id });
        await tx
          .insert(schema.organisations)
          .values({ key: 'domain:other.test', kind: 'email_domain', name: 'Other' });
        return rows.map((r) => r.id).sort();
      });
    });
    afterAll(async () => {
      await t?.close();
    });

    it("orders a member's equal-count organisations by name and then id under either plan", async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('missing member');
        const orgs = [
          { id: '00000000-0000-4000-8000-000000000003', name: 'Alpha' },
          { id: '00000000-0000-4000-8000-000000000002', name: 'Alpha' },
          { id: '00000000-0000-4000-8000-000000000001', name: 'Zulu' },
        ];
        await tx.insert(schema.organisations).values(
          orgs.map((org) => ({
            ...org,
            key: `domain:${org.id}.test`,
            kind: 'email_domain',
            memberCount: 1,
          })),
        );
        await tx.insert(schema.organisationMembers).values(
          orgs.map((org) => ({
            organisationId: org.id,
            memberId: member.id,
          })),
        );
        for (const indexes of [true, false]) {
          await tx.execute(sql.raw(`set local enable_indexscan = ${indexes ? 'on' : 'off'}`));
          await tx.execute(sql.raw(`set local enable_bitmapscan = ${indexes ? 'on' : 'off'}`));
          const rows = await organisationsForMember(tx, member.id);
          expect(rows.map(({ id }) => id)).toEqual([orgs[1]?.id, orgs[0]?.id, orgs[2]?.id]);
        }
      });
    });

    it.each(['members', 'growth', 'activity', 'warming'] as const)(
      'walks %s pages and filtered exports exactly once',
      async (sort) => {
        const options = { sort, query: 'Shared', team: false };
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await t.db.tenant(workspace, (tx) =>
            listOrganisations(tx, { ...options, limit: 137, ...(cursor ? { cursor } : {}) }),
          );
          expect(page.total).toBe(expected.length);
          ids.push(...page.organisations.map((o) => o.id));
          cursor = page.nextCursor;
        } while (cursor);
        expect(new Set(ids).size).toBe(expected.length);
        expect(ids).toEqual(expected);
        for (const [pageSize, reads] of [
          [undefined, 1],
          [137, Math.ceil(expected.length / 137)],
        ] as const) {
          const exported: string[] = [];
          let pages = 0;
          for await (const page of exportOrganisationPages(
            (fn) => t.db.tenant(workspace, fn),
            options,
            pageSize,
          )) {
            exported.push(...page.map((o) => o.id));
            pages += 1;
          }
          expect(exported).toEqual(expected);
          // Each page recounts every organisation, so a large export takes few.
          expect(pages).toBe(reads);
        }
      },
    );
  },
);
