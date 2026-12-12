/** API contact winners and aggregates across accounts, privacy and tenant scopes. */
import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { findContactMemberIds, renderContacts } from '../../../apps/api/src/compat/contact.js';
import { contactPage, oneContact } from '../../../apps/api/src/v2/contacts.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { measurePool } from './measure-pool.js';

it.skipIf(databaseUrl() === null)(
  'preserves cross-account email preference, raw values and tenant boundaries',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool);
    try {
      const remote = await seedWorkspace(t.system),
        ws = await seedWorkspace(t.system);
      const seed = async (workspace: string) =>
        t.db.tenant(workspace, async (tx) => {
          const connection = await seedConnection(tx),
            run = await seedIngestRun(tx, connection);
          const members: string[] = [],
            accounts: string[][] = [];
          for (let n = 0; n < 8; n++) {
            const [member] = await tx.insert(schema.members).values({}).returning();
            if (!member) throw Error('missing member');
            members.push(member.id);
            const own: string[] = [];
            for (let a = 0; a < 2; a++) {
              const [account] = await tx
                .insert(schema.identities)
                .values({
                  connectionId: connection,
                  sourceKind: 'github',
                  externalId: `${n}:${a}`,
                  memberId: member.id,
                  firstSeen: new Date(a ? '2025-02-01T00:00:00Z' : '2025-01-01T00:00:00Z'),
                  lastSeen: new Date(a ? '2026-02-01T00:00:00Z' : '2026-01-01T00:00:00Z'),
                })
                .returning();
              if (!account) throw Error('missing account');
              own.push(account.id);
            }
            accounts.push(own);
          }
          const account = (member: number, a: number) => {
            const id = accounts[member]?.[a];
            if (!id) throw Error('missing fixture account');
            return id;
          };
          const member = (n: number) => {
            const id = members[n];
            if (!id) throw Error('missing fixture member');
            return id;
          };
          // A valid retained inactive account is distinct from full erasure evidence.
          await tx.execute(
            sql`update members set status='tombstone',merged_into=${member(0)}::uuid where id=${member(7)}::uuid`,
          );
          const add = async (
            n: number,
            a: number,
            value: string | null,
            verified: boolean,
            day: number,
            field: 'email' | 'commit_email' | 'xref' | 'xref_mention' = 'email',
          ) => {
            await tx.insert(schema.observations).values({
              identityId: account(n, a),
              ingestRunId: run,
              field,
              value,
              valueNorm: value?.toLowerCase() ?? null,
              verified,
              observedAt: new Date(`2026-03-${String(day).padStart(2, '0')}T00:00:00Z`),
              ...(value === null ? { redactedAt: new Date('2026-04-01T00:00:00Z') } : {}),
            });
          };
          await add(0, 0, 'Raw.Case@Example.test', true, 1);
          await add(0, 1, 'new-unverified@example.test', false, 20);
          await add(1, 0, 'older-verified@example.test', true, 2);
          await add(1, 1, 'newer-verified@example.test', true, 3);
          await add(2, 0, 'older-claim@example.test', false, 2);
          await add(2, 1, 'newer-claim@example.test', false, 3);
          await add(3, 0, 'tie@example.test', true, 4);
          await add(3, 1, 'tie@example.test', true, 4);
          await add(4, 0, 'nonnull@example.test', true, 5);
          await add(4, 1, null, true, 25);
          await add(6, 0, 'commit-only@example.test', true, 5, 'commit_email');
          await add(7, 0, 'Raw.Case@Example.test', true, 26);
          await add(0, 0, 'github:ActualOwner', false, 6, 'xref');
          await add(1, 0, 'github:ActualOwner', false, 6, 'xref_mention');
          for (const [a, day] of [
            [0, 7],
            [0, 8],
            [1, 8],
          ] as const)
            await tx.insert(schema.activityEvents).values({
              connectionId: connection,
              identityId: account(0, a),
              externalId: `${a}:${day}`,
              type: 'message',
              occurredAt: new Date(`2026-01-${String(day).padStart(2, '0')}T00:00:00Z`),
              payload: null,
            });
          return { members, member };
        });
      const other = await seed(remote),
        f = await seed(ws);
      for (const allow of [false, true]) {
        await t.db.tenant(ws, (tx) =>
          tx.execute(
            sql`update workspace_settings set privacy=${JSON.stringify({ v2UnverifiedEmails: allow })}::jsonb`,
          ),
        );
        const options = {
          limit: 25,
          offset: 0,
          direction: 'asc' as const,
          cols: new Set(['primaryemail']),
          wantsRecordCount: false,
          publicUrl: 'https://example.test',
          emailActor: { type: 'user' as const, id: 'contact-reader' },
        };
        const result = await db.tenant(ws, (tx) => contactPage(tx, options));
        const emails = [
          'Raw.Case@Example.test',
          'newer-verified@example.test',
          allow ? 'newer-claim@example.test' : null,
          'tie@example.test',
          'nonnull@example.test',
          null,
          null,
        ];
        expect(result.contacts.map((c) => ({ id: c.id, email: c.primaryEmail }))).toEqual(
          f.members
            .slice(0, 7)
            .map((id, n) => ({ id: `c_${id}`, email: emails[n] }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        );
        const one = await db.tenant(ws, (tx) => oneContact(tx, f.member(0), options));
        expect(one?.primaryEmail).toBe('Raw.Case@Example.test');
        expect(await db.tenant(ws, (tx) => oneContact(tx, f.member(7), options))).toBeUndefined();
        expect(
          await db.tenant(ws, (tx) => oneContact(tx, other.member(0), options)),
        ).toBeUndefined();
        meter.statements.length = 0;
        await db.tenant(ws, (tx) => contactPage(tx, { ...options, cols: new Set() }));
        expect(
          meter.statements.some((q) => q.text.includes('select distinct on (i.member_id)')),
        ).toBe(false);
        meter.statements.length = 0;
        const empty = await db.tenant(ws, (tx) => contactPage(tx, { ...options, offset: 100 }));
        expect(empty.contacts).toEqual([]);
        expect(
          meter.statements.some((q) => q.text.includes('select distinct on (i.member_id)')),
        ).toBe(false);
      }
      await db.tenant(ws, async (tx) => {
        expect(
          await findContactMemberIds(tx, { key: 'email', value: 'RAW.CASE@example.test' }),
        ).toEqual([f.member(0)]);
        expect(
          await findContactMemberIds(tx, { key: 'email', value: 'commit-only@example.test' }),
        ).toEqual([f.member(6)]);
        expect(await findContactMemberIds(tx, { key: 'github', value: 'ActualOwner' })).toEqual([
          f.member(0),
        ]);
        const contacts = await renderContacts(tx, [f.member(0), f.member(1)], {
          publicUrl: 'https://example.test/',
        });
        expect(contacts).toEqual(
          [0, 1].map((n) => ({
            member_id: f.member(n),
            activities_count: n === 0 ? 3 : 0,
            first_seen: '2025-01-01T00:00:00.000Z',
            last_active: n === 0 ? '2026-01-08T00:00:00.000Z' : '2026-02-01T00:00:00.000Z',
            member_tags: [],
            segments: [],
            custom_fields: [],
            common_room_member_url: `https://example.test/members/${f.member(n)}`,
          })),
        );
        meter.statements.length = 0;
        expect(await renderContacts(tx, [], { publicUrl: 'https://example.test' })).toEqual([]);
        expect(meter.statements).toEqual([]);
      });
      expect(
        await t.db.tenant(remote, (tx) =>
          findContactMemberIds(tx, { key: 'email', value: 'RAW.CASE@example.test' }),
        ),
      ).toEqual([other.member(0)]);
    } finally {
      await t.close();
    }
  },
  60000,
);
