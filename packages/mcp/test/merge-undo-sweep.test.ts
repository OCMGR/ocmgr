import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { recomputeProfiles, refreshAnalytics, sweepSegmentRoutes } from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  type TestDatabase,
} from '../../db/test/harness.js';
import { TOOLS_BY_NAME } from '../src/tools/index.js';
import { changes, readable, readOne, readsOf } from './sweep-reads.js';
import { sweepTools } from './tool-sweep-fixture.js';

/** What an undone merge does leave behind in the reads, and why. */
const LEFT_BEHIND: Record<string, RegExp> = {
  // The merge and its undoing are both in the history.
  'the two changes are on record': /^(list_audit|list_events|get_ops_status|list_links)\b/,
  'both changes are in the history of a segment': /^segment_history\.transitions/,
  // Undoing says that the two accounts are not the same person.
  'the pair is decided': /^(explain_link|get_review_queue|list_member_review)\b/,
  'one fewer pair to review':
    /(pendingReview|review\.(open|workspaceOpen|byStatus\.\w+)|needs_you\.items\..*|get_digest\.text)$/,
  // The person who was separated has a new member; the old one is kept, ended.
  'the ended member is counted': /^workspace_stats\.members\.tombstone$/,
  'sent before, under the id of that time':
    /^(get_event_context\.untrusted_data\.member_id|list_sink_deliveries\.deliveries\.\*\.memberId|list_resolutions\.resolutions\.\*\.members\..*)$/,
  'a label made of the member id': /^preview_resolution\.references\..*\.memberLabel$/,
  'the same reads again, in one call': /^explore\./,
};

/** Tables whose rows are not the same after an undone merge, and why. */
const TABLES: Record<string, string> = {
  'public.audit_events': 'the history',
  'public.event_commits': 'the history',
  'public.outbound_events': 'the history',
  'public.outbound_publications': 'the history',
  'public.links': 'the merge, removed',
  'public.negative_assertions': 'not the same person',
  'public.review_items': 'decided',
  'public.members': 'the separated person has a new member',
  'public.member_profiles': 'built again',
  'public.member_custom_values': 'who set it stays, when it moved is new',
  'public.member_tags': 'who set it stays, when it moved is new',
  'public.segment_members': 'who set it stays, when it moved is new',
  'public.segment_memberships': 'the rows of both changes, marked as such',
  'public.outcome_tag_periods': 'a tag period for each member',
  'public.notes': 'names the member it is on now',
  'public.community_action_evidence': 'names the member of that time',
  'public.community_action_subjects': 'names the member of that time',
  'public.sink_deliveries': 'names the member of that time',
  'public.organisations': 'counted again',
  'analytics_private.member_view_sizes': 'counted again',
};

interface Made {
  id: string;
  linkId: string;
  memberId: string;
  segments: { id: string; name: string }[];
}

/** Lists in one order. A new member id can change the order of equal rows. */
const ordered = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const key = (v: unknown) => JSON.stringify(v) ?? '';
    return value.map(ordered).sort((a, b) => (key(a) < key(b) ? -1 : 1));
  }
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, ordered(v)]));
  return value;
};

describe.skipIf(databaseUrl() === null)('an undone merge', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_LINKS', 'off');
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  it.each(['first', 'second'] as const)(
    'leaves everything as it was (%s survives)',
    async (survivor) => {
      const { call, fixture } = sweepTools(t, mkdtempSync(join(tmpdir(), 'ocmgr-undo-')));
      const { ws, ids } = await fixture('standard');
      const act = (name: string, args: object) => call(ws, name, args, false) as Promise<Made>;
      const people = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx, 'discourse');
        const run = await seedIngestRun(tx, connection);
        const { rows } = await tx.execute<{ id: string }>(
          sql`select id from identities where member_id = ${ids.other}::uuid`,
        );
        const a = { identity: ids.identity, member: ids.member };
        const b = { identity: rows[0]?.id as string, member: ids.other };
        const c0 = await seedIdentity(tx, connection, { activity: 2 });
        const c = { identity: c0.id, member: c0.memberId };
        await tx.insert(schema.observations).values(
          [
            [b, 'name', 'Bea Birch'],
            [b, 'handle', 'beabirch'],
            [b, 'email', 'bea@birch.test'],
            [b, 'title', 'Engineer'],
            [b, 'company', 'Birch'],
            [a, 'title', 'Designer'],
            [c, 'name', 'Cy Cole'],
            [c, 'email', 'cy@birch.test'],
          ].map(([p, field, value]) => ({
            identityId: (p as typeof a).identity,
            ingestRunId: run,
            field: field as 'name',
            value: value as string,
            valueNorm: (value as string).toLowerCase(),
            verified: true,
            observedAt: new Date(),
          })),
        );
        let n = 0;
        const busy = survivor === 'first' ? [a, a, a, a, b, c, b, a] : [b, b, b, b, b, a, c, b, a];
        await tx.insert(schema.activityEvents).values(
          busy.map((p, i) => ({
            connectionId: connection,
            identityId: p.identity,
            externalId: `thread-${n++}`,
            type: 'message',
            threadRef: `t${i % 2}`,
            occurredAt: new Date(Date.now() - (20 - i) * 3_600_000),
            payload: { title: `Post ${i}` },
          })),
        );
        await tx.execute(sql`insert into negative_assertions (a_identity_id, b_identity_id, author_type, author_id, group_id)
        values (least(${a.identity}::uuid, ${c.identity}::uuid), greatest(${a.identity}::uuid, ${c.identity}::uuid), 'user', 'u1', gen_random_uuid())`);
        await tx.execute(sql`insert into review_items (a_identity_id, b_identity_id, score, logit, breakdown, evidence)
        values (least(${b.identity}::uuid, ${c.identity}::uuid), greatest(${b.identity}::uuid, ${c.identity}::uuid), 0.6, 1,
          '{"tier":"probabilistic","signals":[],"anchors":[]}', '["same company"]')`);
        await tx.execute(sql`insert into presence_days (connection_id, identity_id, day, basis)
        select connection_id, id, current_date - 2, 'daily_active' from identities where id = any(${sql.param([a.identity, b.identity])}::uuid[])`);
        await recomputeProfiles(tx, [a.member, b.member, c.member]);
        return { a, b, c };
      });
      for (const [who, own] of [
        [people.a, 'a'],
        [people.b, 'b'],
        [people.c, 'c'],
      ] as const) {
        const member_id = who.member;
        await act('tag_member', { member_id, tag: `own-${own}` });
        await act('tag_member', { member_id, tag: 'shared' });
        await act('set_custom_field', { member_id, field: 'level', value: `level ${own}` });
        await act('set_custom_field', { member_id, field: `only_${own}`, value: own });
        await act('add_note', {
          targetType: 'member',
          targetId: member_id,
          body: `about ${own}`,
          requestId: `n-${own}`,
        });
        const s = await act('create_segment', { name: `Own ${own}` });
        await act('add_to_segment', { segment: s.id, member_ids: [member_id] });
        await act('set_segment_member_status', {
          segment: s.id,
          memberId: member_id,
          status: 'contacted',
        });
        await act('create_segment', {
          name: `Filter ${own}`,
          definition: {
            filter: { all: [{ field: 'contact.tags', op: 'any_of', value: [`own-${own}`] }] },
          },
        });
        await act('report_community_action', {
          member_id,
          kind: 'welcome',
          state: 'succeeded',
          operation_key: `w-${own}`,
          update_id: 'x',
        });
      }
      await act('add_to_segment', {
        segment: ids.segment,
        member_ids: [people.b.member, people.c.member],
      });
      await act('create_segment', {
        name: 'Filter all',
        definition: {
          filter: { all: [{ field: 'contact.tags', op: 'any_of', value: ['shared'] }] },
        },
      });
      const list0 = (await act('list_segments', {})).segments;
      for (const name of ['Own b', 'Filter b', 'Own a', 'Filter a']) {
        const id = list0.find((x) => x.name === name)?.id as string;
        await act('save_outcome', {
          name: `O ${name}`,
          state: 'active',
          request_key: `k_${name.replace(' ', '_')}`,
          definition: {
            start: 'segment',
            startSegment: id,
            goal: 'contribution',
            hours: 24,
            once: true,
          },
        });
        await t.superuser.query(
          `insert into routing_rules (workspace_id, name, event_types, destination_connection_id, destination_channel_id, segment_id)
        select $1, $2, array['segment.entered','segment.left'], id, 'C1', $3 from connections where workspace_id=$1 limit 1`,
          [ws, `R ${name}`, id],
        );
      }
      // What an arrival or a departure would set off.
      const setOff = async () => {
        await t.db.tenant(ws, (tx) => sweepSegmentRoutes(tx, {}));
        const { rows } = await t.superuser.query(
          `select (select count(*)::int from outcome_cases where workspace_id = $1) as cases,
            (select count(*)::int from deliveries where workspace_id = $1 and event_id is not null) as cards`,
          [ws],
        );
        return rows[0];
      };
      const holder = async () => {
        const { rows } = await t.superuser.query(
          'select id, member_id from identities where id = any($1)',
          [Object.values(people).map((p) => p.identity)],
        );
        return new Map(
          Object.entries(people).map(([k, p]) => [
            k,
            rows.find((r) => r.id === p.identity)?.member_id as string,
          ]),
        );
      };
      const segs = (await act('list_segments', {})).segments;
      const snapshot = async () => {
        await t.db.tenant(ws, (tx) => refreshAnalytics(tx));
        const now = await holder();
        const label = (v: unknown) => {
          let text = JSON.stringify(v) ?? 'null';
          for (const [k, id] of now) text = text.replaceAll(id, `<${k}>`);
          return JSON.parse(text);
        };
        const out: Record<string, unknown> = {};
        const reads = ['a', 'b', 'c'].flatMap((k) =>
          readsOf({
            ...ids,
            member: now.get(k) as string,
            identity: people[k as 'a'].identity,
            other: now.get('c') as string,
          })
            .map((r, i) => [`${k}#${i}#${r[0]}`, r] as const)
            .filter(([, r]) => k === 'a' || JSON.stringify(r[1]).includes(now.get(k) as string)),
        );
        for (const s of segs)
          reads.push([
            `report of ${s.name}`,
            [
              'run_query',
              {
                sql: `select count(*) as rows, count(left_at) as gone, min(entered_at) as first, count(distinct member_id) n from analytics.segment_memberships where segment_id = '${s.id}'`,
              },
            ],
          ] as never);
        for (const s of segs)
          for (const name of ['segment_status', 'segment_history'])
            reads.push([`${name} of ${s.name}`, [name, { segment: s.id }]] as never);
        for (const [key, r] of reads)
          out[key] = ordered(label(readable(await readOne(call, ws, r))));
        const tables: Record<string, string[]> = {};
        const { rows } = await t.superuser.query(`select c.table_schema||'.'||c.table_name as t
        from information_schema.columns c join information_schema.tables b using (table_schema, table_name)
        where b.table_type='BASE TABLE' and c.column_name='workspace_id' and c.table_schema in ('public','analytics_private')`);
        for (const { t: name } of rows) {
          const r = await t.superuser.query(
            `select to_jsonb(x) - 'workspace_id' as r from ${name} x where workspace_id=$1`,
            [ws],
          );
          tables[name] = r.rows.map((x) => JSON.stringify(label(x.r))).sort();
        }
        return { out, tables };
      };
      await snapshot();
      const first = await snapshot();
      const before = await snapshot();
      expect(await setOff()).toEqual({ cases: 0, cards: 0 });

      const merged = await act('merge_members', {
        member_id: people.a.member,
        other_member_id: people.b.member,
        reason: 'same',
      });
      expect(merged.memberId).toBe(people[survivor === 'first' ? 'a' : 'b'].member);
      expect(await setOff(), 'on the merge').toEqual({ cases: 0, cards: 0 });
      await act('unmerge_link', { link_id: merged.linkId, reason: 'not the same' });
      expect(await setOff(), 'on the undo').toEqual({ cases: 0, cards: 0 });
      const after = await snapshot();

      const left: string[] = [];
      for (const [key, was] of Object.entries(before.out)) {
        // Times and run counts move between two reads with nothing in between.
        const moving = changes(first.out[key], was);
        const name = key.split(/[#\s]/).find((part) => TOOLS_BY_NAME.has(part)) ?? key;
        for (const path of changes(was, after.out[key])) {
          if (moving.has(path)) continue;
          const at = `${name}${path}`;
          if (!Object.values(LEFT_BEHIND).some((known) => known.test(at)))
            left.push(`${key}: ${path}`);
        }
      }
      expect(left).toEqual([]);
      const tables = Object.keys(before.tables).filter(
        (name) => JSON.stringify(before.tables[name]) !== JSON.stringify(after.tables[name]),
      );
      expect(tables.filter((name) => !(name in TABLES))).toEqual([]);
    },
    200_000,
  );
});
