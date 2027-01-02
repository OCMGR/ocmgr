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

type Row = Record<string, unknown>;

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
      let outcome = '';
      for (const name of ['Own b', 'Filter b', 'Own a', 'Filter a']) {
        const id = list0.find((x) => x.name === name)?.id as string;
        const plan = await act('save_outcome', {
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
        outcome = plan.id;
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
      const lost = people[survivor === 'first' ? 'b' : 'a'];
      const snapshot = async () => {
        await t.db.tenant(ws, (tx) => refreshAnalytics(tx));
        const now = await holder();
        const label = (v: unknown) => {
          let text = JSON.stringify(v) ?? 'null';
          for (const [k, id] of now) text = text.replaceAll(id, `<${k}>`);
          return JSON.parse(text);
        };
        const out: Record<string, unknown> = {};
        const histories = new Map<string, Row[]>();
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
        for (const [key, r] of reads) {
          const value =
            r[0] === 'get_outcome_report'
              ? await readOne(call, ws, [r[0], { id: outcome }], {})
              : await readOne(call, ws, r);
          // History keeps the original ids. Compare every earlier transition,
          // and check the new endpoints against the physical rows below.
          if (r[0] === 'segment_history') {
            const history = value as { segmentId: string; transitions: Row[] };
            const moved = (t: Row) => {
              const cause = (t.change as Row | undefined)?.cause;
              return cause === 'link' || cause === 'unmerge';
            };
            histories.set(history.segmentId, history.transitions.filter(moved));
            out[key] = { ...history, transitions: history.transitions.filter((t) => !moved(t)) };
          } else out[key] = ordered(label(readable(value)));
        }
        const tables: Record<string, Row[]> = {};
        const { rows } = await t.superuser.query(`select c.table_schema||'.'||c.table_name as t
        from information_schema.columns c join information_schema.tables b using (table_schema, table_name)
        where b.table_type='BASE TABLE' and c.column_name='workspace_id' and c.table_schema in ('public','analytics_private')`);
        for (const { t: name } of rows) {
          const r = await t.superuser.query(
            `select to_jsonb(x) - 'workspace_id' as r from ${name} x where workspace_id=$1`,
            [ws],
          );
          tables[name] = r.rows.map((x) => x.r);
        }
        return { out, tables, now, histories };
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
      const fresh = after.now.get(survivor === 'first' ? 'b' : 'a') as string;
      expect(fresh).not.toBe(lost.member);
      const added = (name: string) => {
        const was = before.tables[name] ?? [];
        const rows = after.tables[name] ?? [];
        const existing = new Set(was.map((r) => r.id));
        return rows.filter((r) => !existing.has(r.id));
      };
      const memberships = 'public.segment_memberships';
      const original = before.tables[memberships] ?? [];
      const closed = original.filter((r) => r.member_id === lost.member);
      const extra = added(memberships);
      const temporary = closed.filter(
        (r) =>
          !original.some(
            (other) => other.segment_id === r.segment_id && other.member_id === merged.memberId,
          ),
      );
      expect(extra).toHaveLength(closed.length + temporary.length);
      for (const row of extra) {
        const back = row.member_id === fresh;
        const prior = (back ? closed : temporary).find((r) => r.segment_id === row.segment_id);
        if (!prior) throw new Error('Unexpected membership');
        expect(row).toMatchObject({
          member_id: back ? fresh : merged.memberId,
          kind: prior.kind,
          pending_for: null,
          entered_reason: { from: lost.member },
          change: { cause: back ? 'unmerge' : 'link' },
          status: prior.status,
          set_by_type: prior.set_by_type,
          set_by_id: prior.set_by_id,
          snoozed_until: prior.snoozed_until,
          follow_up: prior.follow_up,
        });
        expect(Date.parse(String((row.entered_reason as Row).since))).toBe(
          Date.parse(String(prior.entered_at)),
        );
        if (back) expect(row).toMatchObject({ left_at: null, left_reason: null });
        else
          expect(row).toMatchObject({
            left_change: { cause: 'unmerge' },
            left_reason: row.kind === 'filter' ? { moved: true } : { by: 'unmerged' },
          });
      }
      expect(after.histories.size).toBe(segs.length);
      for (const [id, actual] of after.histories) {
        const expected: Row[] = [];
        for (const r of [...closed, ...extra]) {
          if (r.segment_id !== id) continue;
          const profile = after.tables['public.member_profiles']?.find(
            (p) => p.member_id === r.member_id,
          );
          const name = (profile?.attrs as Row | undefined)?.name;
          const person = { memberId: r.member_id, kind: r.kind, ...(name ? { name } : {}) };
          if (extra.includes(r))
            expected.push({
              ...person,
              direction: 'entered',
              at: new Date(String(r.entered_at)).toISOString(),
              reason: r.entered_reason,
              change: r.change,
              sizeAfter: r.size_after,
            });
          if (r.member_id !== fresh) {
            // The pre-merge snapshot still has the old open row.
            const end = after.tables[memberships]?.find((x) => x.id === r.id);
            if (!end) throw new Error('Missing departure');
            // The history leaves out the version that a merge kept for its undoing.
            const { definition_version, ...merged } = end.left_reason as Row;
            expected.push({
              ...person,
              direction: 'left',
              at: new Date(String(end.left_at)).toISOString(),
              reason: merged.by === 'merged' ? merged : end.left_reason,
              change: end.left_change,
              sizeAfter: end.left_size_after,
            });
          }
        }
        expect(ordered(actual), id).toEqual(ordered(expected));
      }
      const events = added('public.outbound_events');
      const transitions = events.filter((e) => String(e.topic).startsWith('segment.member_'));
      const endpoint = (r: Row, direction: 'entered' | 'left') => [
        r.segment_id,
        r.member_id,
        `segment.member_${direction}`,
        Date.parse(String(r[`${direction}_at`])),
      ];
      const endpoints = [
        ...closed.map((r) => {
          const end = after.tables[memberships]?.find((x) => x.id === r.id);
          if (!end) throw new Error('Missing closed membership');
          return endpoint(end, 'left');
        }),
        ...extra.map((r) => endpoint(r, 'entered')),
        ...extra.filter((r) => r.member_id !== fresh).map((r) => endpoint(r, 'left')),
      ];
      expect(
        ordered(
          transitions.map((e) => {
            const payload = e.payload as Row;
            expect(payload).not.toHaveProperty('membership_id');
            return [
              payload.segment_id,
              payload.member_id,
              e.topic,
              Date.parse(String(e.occurred_at)),
            ];
          }),
        ),
      ).toEqual(ordered(endpoints));
      expect(ordered(added('public.outbound_publications').map((e) => e.id))).toEqual(
        ordered(events.map((e) => e.id)),
      );
      expect(added('public.links')).toMatchObject([
        { id: merged.linkId, removed_at: expect.any(String) },
      ]);
      const [a, b] = [people.a.identity, people.b.identity].sort();
      expect(added('public.negative_assertions')).toMatchObject([
        { a_identity_id: a, b_identity_id: b, revoked_at: null },
      ]);
      const periods = 'public.outcome_tag_periods';
      const oldTags = (before.tables[periods] ?? []).filter((r) => r.member_id === lost.member);
      const restored = added(periods).filter((r) => r.left_at === null);
      expect(ordered(restored.map((r) => [r.member_id, r.tag_id]))).toEqual(
        ordered(oldTags.map((r) => [fresh, r.tag_id])),
      );
      const borrowed = oldTags.filter(
        (r) =>
          !before.tables[periods]?.some(
            (o) => o.member_id === merged.memberId && o.tag_id === r.tag_id,
          ),
      );
      expect(
        ordered(
          added(periods)
            .filter((r) => r.left_at !== null)
            .map((r) => [r.member_id, r.tag_id]),
        ),
      ).toEqual(ordered(borrowed.map((r) => [merged.memberId, r.tag_id])));

      for (const [name, was] of Object.entries(before.tables)) {
        const rows = after.tables[name] ?? [];
        // Ledger rows are appended. No existing evidence may change.
        if (
          [
            'public.audit_events',
            'public.event_commits',
            'public.outbound_events',
            'public.outbound_publications',
            'public.links',
            'public.negative_assertions',
          ].includes(name)
        ) {
          expect(rows, name).toEqual(expect.arrayContaining(was));
          continue;
        }
        if (name === memberships || name === periods) {
          for (const row of was) {
            const current = rows.find((r) => r.id === row.id);
            if (row.member_id !== lost.member) expect(current, name).toEqual(row);
            else {
              // The merge closed this interval and stamped its closing detail.
              expect(current, name).toEqual({
                ...row,
                left_at: expect.any(String),
                ...(name === memberships
                  ? {
                      left_reason: {
                        by: 'merged',
                        into: merged.memberId,
                        ...(row.kind === 'explicit' ? {} : { definition_version: 1 }),
                      },
                      left_change: { cause: 'link', summary: 'linked accounts' },
                      left_size_after: expect.any(Number),
                    }
                  : {}),
              });
            }
          }
          continue;
        }
        if (name === 'public.review_items') {
          // Only the pair that was undone gets a decision and a new write time.
          expect(ordered(rows)).toEqual(
            ordered(
              was.map((r) =>
                r.id === ids.review
                  ? {
                      ...r,
                      status: 'rejected',
                      updated_at: rows.find((x) => x.id === r.id)?.updated_at,
                    }
                  : r,
              ),
            ),
          );
          continue;
        }
        // The person gets a fresh member. The retired profile and member stay.
        if (name === 'public.members')
          expect(rows.find((r) => r.id === lost.member)).toMatchObject({
            status: 'tombstone',
            merged_into: merged.memberId,
            anchor_identity_id: lost.identity,
          });
        if (name === 'public.member_profiles')
          expect(rows.find((r) => r.member_id === lost.member)).toEqual(
            was.find((r) => r.member_id === lost.member),
          );
        const current = rows.filter(
          (r) =>
            !(name === 'public.members' && r.id === lost.member) &&
            !(name === 'public.member_profiles' && r.member_id === lost.member),
        );
        const comparable = (row: Row) => {
          const r = { ...row };
          if (name === 'public.members') {
            // A first merge records anchors and creates the separated member.
            if (r.id === lost.member || r.id === fresh) delete r.created_at;
            if (r.id === lost.member || r.id === fresh || r.id === merged.memberId)
              delete r.anchor_identity_id;
          }
          if (name === 'public.member_profiles') {
            // Recomputed profiles have a new version and clock.
            delete r.updated_at;
            delete r.version;
          }
          if (name === 'public.organisations') delete r.rebuilt_at; // Recounted after both changes.
          if (name === 'analytics_private.member_view_sizes') delete r.computed_at; // Same counts, new snapshot.
          if (
            [
              'public.member_tags',
              'public.segment_members',
              'public.member_custom_values',
              'public.notes',
            ].includes(name) &&
            r.member_id === fresh
          ) {
            // A moved label records which original account and member wrote it.
            expect(r).toMatchObject({
              origin_member_id: lost.member,
              origin_identity_id: lost.identity,
            });
            r.origin_member_id = null;
            r.origin_identity_id = null;
          }
          // Receipts keep the id used at the time of the action.
          if (
            [
              'public.community_action_subjects',
              'public.community_action_evidence',
              'public.sink_deliveries',
            ].includes(name)
          )
            return r;
          return JSON.parse(JSON.stringify(r).replaceAll(fresh, lost.member));
        };
        const sorted = (records: Row[]) => records.map((r) => JSON.stringify(comparable(r))).sort();
        expect(sorted(current), name).toEqual(sorted(was));
      }
    },
    200_000,
  );
});
