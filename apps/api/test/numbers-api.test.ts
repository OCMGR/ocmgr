/**
 * The Common Room compatible routes, compared with numbers worked out
 * separately. See packages/mcp/test/numbers.test.ts, which does the same for
 * everything the tools answer.
 */
import { createApiKey } from '@ocmgr/db';
import { describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../../packages/db/test/harness.js';
import { awkwardCommunity } from '../../../packages/mcp/test/numbers/community.js';
import {
  type Answer,
  askDatum,
  Comparison,
  DAY,
  dayOf,
  group,
  iso,
  readFacts,
  recorded,
} from '../../../packages/mcp/test/numbers/facts.js';
import { createApp } from '../src/app.js';

const [from = 3, to = from] = process.env.NUMBERS_SEEDS?.split('-').map(Number) ?? [];
const SEEDS = Array.from({ length: to - from + 1 }, (_, n) => from + n);

describe.skipIf(databaseUrl() === null)('API numbers worked out twice', () => {
  it.each(SEEDS)('agree for community %i', async (seed) => {
    const t = await freshDatabase();
    try {
      const ws = await awkwardCommunity(t, seed, (id) => askDatum(t, id));
      const facts = await readFacts(t, ws);
      const { token } = await t.db.tenant(ws, (tx) =>
        createApiKey(tx, {
          name: 'numbers',
          scopes: ['read'],
          purpose: 'integration',
          createdBy: { type: 'system' },
        }),
      );
      const app = createApp({ db: t.db, publicUrl: 'http://localhost:3000' });
      const get = async (path: string): Promise<Answer> => {
        const response = await app.request(path, {
          headers: { authorization: `Bearer ${token}` },
        });
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(200);
        return body;
      };
      const pages = async (path: string) => {
        const items: Answer[] = [];
        let total: number | undefined;
        let cursor: string | null = null;
        do {
          const next: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
          const page: Answer = await get(`${path}&limit=100&cols=recordCount${next}`);
          total ??= page.meta.recordCount;
          items.push(...page.data);
          cursor = page.meta.nextCursor ?? null;
        } while (cursor);
        return { items, total };
      };
      const c = new Comparison();

      const contacts = await pages('/api/v2/contacts?direction=asc');
      c.same(
        'contacts',
        [...facts.active].sort(),
        contacts.items.map((contact) => contact.id.replace(/^c_/, '')).sort(),
      );
      c.same('contact count', facts.active.size, contacts.total);
      const activities = await pages('/api/v2/activities?direction=asc');
      c.same(
        'activities',
        facts.activity.map((a) => a.id).sort(),
        activities.items.map((a) => a.id.replace(/^[a-z]+_/, '')).sort(),
      );
      c.same('activity count', facts.activity.length, activities.total);
      const [start, end] = [dayOf(facts.now) - 30 * DAY, dayOf(facts.now)];
      const month = await pages(`/api/v2/activities?startDate=${iso(start)}&endDate=${iso(end)}`);
      c.same(
        'activities of 30 days',
        facts.activity.filter((a) => a.at >= start && a.at <= end).length,
        month.total,
      );

      const { rows } = await t.superuser.query<{ member: string; email: string }>(
        `select distinct i.member_id as member, o.value_norm as email
         from observations o join identities i on i.id = o.identity_id
         where o.workspace_id = $1 and o.field = 'email' and o.redacted_at is null`,
        [ws],
      );
      const owners = group(
        rows.filter((row) => facts.active.has(row.member)),
        (row) => row.email,
      );
      const milliseconds = (at: number) => Math.floor(at / 1000);
      for (const [email, [owner, ...others]] of owners) {
        if (!owner || others.length > 0) continue;
        const found = await get(`/community/v1/members?email=${encodeURIComponent(email)}`);
        const contact = Array.isArray(found) ? found[0] : (found.members?.[0] ?? found);
        const mine = facts.activity.filter((a) => a.member === owner.member && !recorded(a.type));
        c.same(
          `contact ${owner.member}`,
          [
            mine.length,
            milliseconds(mine.at(-1)?.at ?? facts.lastSeen(owner.member)),
            milliseconds(facts.firstSeen(owner.member)),
          ],
          [
            contact.activities_count,
            Date.parse(contact.last_active),
            Date.parse(contact.first_seen),
          ],
        );
      }
      expect(c.differences).toEqual([]);
      expect(c.checks).toBeGreaterThan(15);
    } finally {
      await t.close();
    }
  });
});
