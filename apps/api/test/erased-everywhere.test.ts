/**
 * Nothing a person's accounts ever held is shown or kept after the person is
 * erased (ADR 0016). One test plants the person in every table that can hold
 * them, on two accounts that were merged and on a duplicate another member
 * holds, erases them, then looks through every stored row, every read-only tool
 * and every compatibility, image and export route.
 *
 * A new table or a new route fails here until somebody says where it stands.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey, schema } from '@ocmgr/db';
import { mergeMembers, recomputeProfiles, redactMember, refreshAnalytics } from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity, seedIngestRun } from '../../../packages/db/test/harness.js';
import { readsOf } from '../../../packages/mcp/test/sweep-reads.js';
import {
  EMAIL,
  type Ids,
  PSEUDONYMOUS_CANARIES,
  sweepTools,
} from '../../../packages/mcp/test/tool-sweep-fixture.js';
import { createApp } from '../src/app.js';
import { V2_NOT_IMPLEMENTED } from '../src/v2/router.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const SHARED_ID = 'U0KESTREL';
/** The second account, merged into the person. */
const LINKED = {
  name: 'Linked Kestrelson',
  email: 'linked@kestrel-two.test',
  handle: 'kestrel2x',
};
/** The same Slack account, read through another connection and held by another member. */
const TWIN = {
  name: 'Twinned Kestrelson',
  email: 'twinned@kestrel-three.test',
  handle: 'kestrel3x',
};
/** Starts every other value planted below; the table's name follows it. */
const PLANTED = 'Kestrelmark';
const KEYED = 'keyed@kestrel-four.test';
const VALUES = [
  ...PSEUDONYMOUS_CANARIES,
  ...Object.values(LINKED),
  ...Object.values(TWIN),
  PLANTED,
  KEYED,
  SHARED_ID,
  'kestrel-two',
  'kestrel-three',
];

/**
 * What the tombstone keeps so that the person cannot come back: the id each
 * source gave the account and the activity (ADR 0016). `get_member`,
 * `explain_link` and `list_links` name an account by it, with addresses masked.
 */
const TOMBSTONE_COLUMNS: Record<string, string> = {
  activity_events: 'external_id',
  identities: 'external_id',
  // A rule names the account it messages, and sends nothing to an erased one.
  routing_rules: 'destination_user_id',
};
const TOMBSTONE_READS = new Set([
  'explain_link',
  'explore',
  'get_member',
  'list_links',
  'list_routing_deliveries',
  'list_routing_rules',
  'search_members',
]);

/** Tables with text in which this test plants nobody, and why. */
const NOT_PLANTED: Record<string, readonly string[]> = {
  'The workspace’s own settings, definitions and credentials': [
    'api_keys',
    'attention_preferences',
    'connections',
    'custom_fields',
    'destination_holds',
    'gateway_policy_requests',
    'gateway_servers',
    'instance_app_installations',
    'link_hosts',
    'link_slugs',
    'mcp_principal_tenants',
    'mcp_subscriptions',
    'oauth_states',
    'organisation_aliases',
    'organisation_exclusions',
    'organisation_sets',
    'outcome_plans',
    'presence_sources',
    'provider_workflows',
    'report_stars',
    'reports',
    'routine_destinations',
    'segments',
    'signal_webhooks',
    'sinks',
    'tags',
    'tracked_links',
    'workflow_definitions',
    'workspace_keys',
    'workspace_logos',
    'workspace_settings',
    'vault_canary',
  ],
  'Ids, hashes, states, counts, times and error codes, with no value a source gave': [
    'activity_contexts',
    'activity_tags',
    'activity_tone',
    'agent_link_addresses',
    'attendance_observations',
    'attention_followers',
    'attention_items',
    'attention_notifications',
    'attention_signals',
    'avatar_hashes',
    'community_action_evidence',
    'community_action_subjects',
    'community_actions',
    'connection_request_counters',
    'conversion_attributions',
    'crm_confirmations',
    'crm_field_states',
    'data_checks',
    'deliveries',
    'destination_held_deliveries',
    'destination_usage_receipts',
    'dm_channels',
    'employer_domain_counts',
    'enrichment_requests',
    'enrichment_usage',
    'identities',
    'identity_key_counts',
    'ingest_run_groups',
    'ingest_runs',
    'issue_occurrences',
    'judgment_usage',
    'judgments',
    'label_duplicates',
    'link_clicks',
    'link_recipients',
    'mcp_event_deliveries',
    'mcp_subscription_members',
    'member_tags',
    'migration_aliases',
    'migration_pages',
    'migration_runs',
    'migration_streams',
    'non_person_accounts',
    'organisation_tags',
    'outbound_publications',
    'outbox_deliveries',
    'outbox_scans',
    'piece_states',
    'piece_store',
    'polar_events',
    'presence_days',
    'routine_deliveries',
    'routine_event_receipts',
    'segment_members',
    'segment_memberships',
    // The far id, which a deletion at the vendor still needs, and the fields’ digests.
    'sink_deliveries',
    'sink_event_receipts',
    'usage_days',
  ],
  'What a company or an event is, not a person': ['community_events', 'organisation_custom_values'],
  'What colleagues write about Datum or an open issue, which AGENTS.md keeps': [
    'agent_feedback',
    'attention_activity',
  ],
  'Cleared by key or through its event: the enrichment, identity-images, gateway, outcome and workflow erasure tests':
    [
      'enrichment_cache',
      'entity_images',
      'ephemeral_refs',
      'outcome_cases',
      'workflow_dispatches',
      'workflow_runs',
      'workflow_steps',
    ],
};

describe.skipIf(databaseUrl() === null)('an erased person', () => {
  let h: ApiHarness;
  const asked = new Set<string>();
  beforeAll(async () => {
    vi.stubEnv('OCMGR_LINKS', 'on');
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    h = await apiHarness();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.close();
  });

  it('is in no table, tool, export or route', async () => {
    const t = h.t;
    const { call, fixture } = sweepTools(t, mkdtempSync(join(tmpdir(), 'ocmgr-erased-')));
    const { ws, ids } = await fixture('standard');
    const act = (name: string, args: unknown) =>
      call(ws, name, args, false) as Promise<Record<string, unknown>>;

    const made = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'slack');
      const second = await seedConnection(tx, 'slack');
      await tx.execute(sql`update connections set config = config || '{"teamId":"T0KESTREL"}'
        where id in (${first}::uuid, ${second}::uuid)`);
      const linked = await seedIdentity(tx, first, { externalId: SHARED_ID, activity: 2 });
      const twin = await seedIdentity(tx, second, { externalId: SHARED_ID, activity: 2 });
      const keyed = await seedIdentity(tx, first, { externalId: `email:${KEYED}`, activity: 1 });
      const bystander = await seedIdentity(tx, first, { externalId: 'U0BYSTAND', activity: 2 });
      // Two sources of their own, so that the twin's member outlives the erasure.
      const other = await seedIdentity(tx, first, { externalId: 'U0TWINOWN', activity: 1 });
      for (const [account, values] of [
        [linked, LINKED],
        [twin, TWIN],
      ] as const) {
        const run = await seedIngestRun(tx, account.connectionId);
        await tx.insert(schema.observations).values(
          (['name', 'email', 'handle'] as const).map((field) => ({
            identityId: account.id,
            ingestRunId: run,
            field,
            value: values[field],
            valueNorm: values[field].toLowerCase(),
            verified: true,
            observedAt: new Date(),
          })),
        );
      }
      await recomputeProfiles(tx, [linked.memberId, twin.memberId, bystander.memberId]);
      return { linked, twin, keyed, bystander, other };
    });
    for (const [into, from] of [
      [made.twin, made.other],
      [made.linked, made.keyed],
    ] as const)
      await t.db.tenant(ws, (tx) =>
        mergeMembers(tx, {
          memberId: into.memberId,
          otherMemberId: from.memberId,
          actor: { type: 'user', id: 'u1' },
        }),
      );
    const link = (await act('create_tracked_link', {
      target_url: 'https://example.com',
      channel: 'email',
    })) as { id: string };
    const people = [
      { key: 'first', account: ids.identity, member: ids.member },
      { key: 'linked', account: made.linked.id, member: made.linked.memberId },
      { key: 'twin', account: made.twin.id, member: made.twin.memberId },
    ];
    for (const { key, account, member } of people) {
      // What people write about a member goes with the member, so nothing here
      // is on the twin's, who is somebody else with one account in common.
      if (key !== 'twin') {
        await act('add_note', {
          targetType: 'member',
          targetId: member,
          body: `${PLANTED} notes`,
          requestId: key,
        });
        const { notes } = (await act('list_notes', {
          targetType: 'member',
          targetId: member,
        })) as { notes: { id: string; body: string }[] };
        for (const note of notes)
          await act('update_note', { note_id: note.id, body: `${note.body}, edited` });
        await act('set_custom_field', {
          member_id: member,
          field: `only_${key}`,
          value: `${PLANTED} member_custom_values`,
        });
        await act('tag_member', { member_id: member, tag: `own-${key}` });
        await act('add_identity_fragment', {
          member_id: member,
          fragment: { source: 'manual', field: 'title', value: `${PLANTED} observations` },
        });
        await act('add_to_segment', { segment: ids.segment, member_ids: [member] });
        await act('set_segment_member_status', {
          segment: ids.segment,
          memberId: member,
          status: 'contacted',
        });
      }
      await plant(ws, account, member, key);
    }
    await act('mint_link_recipients', { id: link.id, segment: ids.segment });
    await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: ids.member,
        otherMemberId: made.linked.memberId,
        reason: `${PLANTED} links`,
        actor: { type: 'user', id: 'u1' },
      }),
    );
    const person = await memberOf(ids.identity);
    // The shared fixture has a rule that messages a namesake, and the key under
    // which a vendor is still to delete the person. Neither is the person's to lose.
    await t.superuser.query(
      `update routing_rules set destination_user_name = 'A colleague'
       where workspace_id = $1 and destination_user_id = 'U_PRIVATE_RECIPIENT'`,
      [ws],
    );
    await t.superuser.query(
      `update sink_deliveries set far_id = 'vendor-key', deletion = jsonb_build_object('state', deletion->'state', 'userIds', '["vendor-key"]'::jsonb, 'vendorStatus', 'unknown')
       where workspace_id = $1 and deletion is not null`,
      [ws],
    );
    const key = await t.db.tenant(ws, (tx) =>
      createApiKey(tx, { name: 'all', scopes: ['admin'], createdBy: { type: 'user' } }),
    );
    const everything = () =>
      reads(call, ws, ids, key.token, [person, made.twin.memberId, made.bystander.memberId]);

    const before = { rows: await rowsOf(ws), reads: await everything() };
    expect(untold(before.rows), 'tables with no person planted, and no reason given').toEqual([]);

    const found = Object.values(before.reads).filter((text) => holds(text).length);
    expect(found.length, 'answers that show the person beforehand').toBeGreaterThan(30);

    await redactMember(t.db, ws, {
      memberId: person,
      reason: 'erasure request',
      actor: { type: 'user', id: 'u1' },
    });

    expect(leftIn(await rowsOf(ws)), 'rows that still hold the person').toEqual([]);
    const after = await everything();
    expect(
      Object.entries(after).flatMap(([name, text]) => {
        const shown = holds(text).filter(
          (value) => !(TOMBSTONE_READS.has(name.split(' ')[0] as string) && isTombstoneId(value)),
        );
        return shown.length ? [`${name}: ${shown.join(', ')}`] : [];
      }),
      'answers that still show the person',
    ).toEqual([]);
  }, 300_000);

  it('is looked for in every GET route outside the tools', async () => {
    const mounted = createApp({ db: {} as never })
      .routes.filter((r) => r.method === 'GET' && /^\/(community\/v1|api\/v2)\//.test(r.path))
      .map((r) => r.path);
    const refused = V2_NOT_IMPLEMENTED.map((r) => `/api/v2${r.path}`);
    expect(
      [...new Set(mounted)].filter(
        (route) =>
          !refused.includes(route) &&
          ![...asked].some((path) =>
            new RegExp(`^${route.replace(/:\w+/g, '[^/?]+')}(\\?|$)`).test(path),
          ),
      ),
    ).toEqual([]);
  });

  const memberOf = async (identity: string) =>
    (await h.t.superuser.query('select member_id from identities where id = $1', [identity]))
      .rows[0].member_id as string;

  /** One row for the person in each table a source, a worker or an agent writes. */
  async function plant(ws: string, identity: string, member: string, key: string) {
    const q = async (text: string, params: unknown[] = []) =>
      (await h.t.superuser.query(text, params)).rows[0] as Record<string, string>;
    const word = (table: string) => `${PLANTED} ${table}`;
    const { connection_id: connection } = await q(
      'select connection_id from identities where id = $1',
      [identity],
    );
    const run = await h.t.db.tenant(ws, (tx) => seedIngestRun(tx, connection as string));
    const activity = (
      await q(
        `insert into activity_events (workspace_id, connection_id, external_id, identity_id, type, occurred_at, payload, ref, thread_ref)
         values ($1,$2,$3,$4,'event_registered',now(),jsonb_build_object('title',$5::text),$5,$3) returning id`,
        [ws, connection, `thread-${key}`, identity, word('activity_events')],
      )
    ).id;
    await q(
      `insert into activity_attributions (workspace_id, activity_event_id, utm_source, utm_content, referrer_host) values ($1,$2,$3,$3,'example.com')`,
      [ws, activity, word('activity_attributions')],
    );
    await q(
      `insert into thread_facts (workspace_id, connection_id, thread_ref, title, url, origin, posted_at, root_identity_id, source, root_external_id)
       values ($1,$2,$3,$4,$4,'site',now(),$5,'tightknit',$3)`,
      [ws, connection, `thread-${key}`, word('thread_facts'), identity],
    );
    await q(
      `insert into crm_assertions (workspace_id, connection_id, identity_id, object_type, external_id, digest, data, fetched_at)
       values ($1,$2,$3,'contact',$4,$4,jsonb_build_object('name',$5::text),now())`,
      [ws, connection, identity, `crm-${key}`, word('crm_assertions')],
    );
    await q(
      `insert into event_rsvp_observations (workspace_id, connection_id, identity_id, ingest_run_id, thread_ref, rsvp_status, basis, observed_at)
       values ($1,$2,$3,$4,$5,'yes','circle_roster_listed',now())`,
      [ws, connection, identity, run, word('event_rsvp_observations')],
    );
    await q(
      `insert into identity_gamification (workspace_id, connection_id, identity_id, stats, observed_at) values ($1,$2,$3,jsonb_build_object('level',$4::text),now())`,
      [ws, connection, identity, word('identity_gamification')],
    );
    await q(
      `insert into identity_quiz_results (workspace_id, connection_id, identity_id, course_id, quiz_id, attempt_id, attempt_created_at, result, observed_at)
       values ($1,$2,$3,'c','q',$4,now(),'passed',now())`,
      [ws, connection, identity, word('identity_quiz_results')],
    );
    const { id: migration } = await q(
      `insert into migration_runs (workspace_id, connection_id, ingest_run_id, source_workspace) values ($1,$2,$3,$4) returning id`,
      [ws, connection, run, key],
    );
    const { id: record } = await q(
      `insert into migration_records (workspace_id, run_id, connection_id, dataset, external_key, external_id, identity_id, data)
       values ($1,$2,$3,'activities',$4,$4,$5,jsonb_build_object('title',$6::text)) returning id`,
      [ws, migration, connection, key, identity, word('migration_records')],
    );
    await q(
      `insert into migration_record_identities (workspace_id, record_id, identity_id) values ($1,$2,$3)`,
      [ws, record, identity],
    );
    await q(
      `insert into tool_idempotency (workspace_id, tool, principal, key_hash, input_hash, result, completed_at, expires_at)
       values ($1,'send_sink_test','user:u1',$2,'i',jsonb_build_object('sent',$3::text),now(),now() + interval '1 day')`,
      [ws, key, word('tool_idempotency')],
    );
    await q(
      `insert into identity_keys (workspace_id, identity_id, kind, value) values ($1,$2,'email_local',$3) on conflict do nothing`,
      [ws, identity, word('identity_keys')],
    );
    if (key !== 'twin') {
      await q(
        `insert into profile_overrides (workspace_id, member_id, field, value, actor_type) values ($1,$2,'title',$3,'user')`,
        [ws, member, word('profile_overrides')],
      );
      await q(
        `insert into agent_member_sends (workspace_id, id, subscription_id, principal, member_id, note) values ($1,gen_random_uuid(),'s','user:u1',$2,$3)`,
        [ws, member, word('agent_member_sends')],
      );
      await q(
        `insert into act_journal (workspace_id, run_key, ordinal, call_key, server_id, tool, member_ids, result)
         select $1, gen_random_uuid(), 0, $3, id, 'send', array[$2::uuid], jsonb_build_object('to',$4::text) from gateway_servers where workspace_id = $1 limit 1`,
        [ws, member, key, word('act_journal')],
      );
      await q(
        `with hook as (insert into signal_webhooks (workspace_id, name, destination, topics, filters) values ($1,$3,'https://example.com','{member.updated}','{}') returning id)
         insert into signal_deliveries (workspace_id, hook_id, topic, member_id, data) select $1, id, 'member.updated', $2, jsonb_build_object('name',$4::text) from hook`,
        [ws, member, key, word('signal_deliveries')],
      );
    }
    const review = await q(
      `insert into review_items (workspace_id, a_identity_id, b_identity_id, score, logit, breakdown, evidence)
       select $1, least($2::uuid,o.id), greatest($2::uuid,o.id), 0.7, 1, '{"tier":"probabilistic","signals":[],"anchors":[]}', jsonb_build_array($3::text)
       from identities o where o.workspace_id = $1 and o.external_id = 'U0BYSTAND' returning id, a_identity_id, b_identity_id`,
      [ws, identity, word('review_items')],
    );
    await q(
      `insert into match_decisions (workspace_id, review_item_id, decision, score, breakdown, actor_type)
       values ($1,$2,'skip',0.7,jsonb_build_object('tier','probabilistic','anchors','[]'::jsonb,'signals',jsonb_build_array(jsonb_build_object('name','name','evidence',$3::text))),'user')`,
      [ws, review.id, word('match_decisions')],
    );
    await q(
      `insert into negative_assertions (workspace_id, a_identity_id, b_identity_id, author_type, reason, group_id) values ($1,$2,$3,'user',$4,gen_random_uuid())`,
      [ws, review.a_identity_id, review.b_identity_id, word('negative_assertions')],
    );
    await q(
      `insert into inbound_events (workspace_id, connection_id, provider_event_id, payload, raw_payload, headers, error, verified, adapter, status, effects)
       select $1, connection_id, $3, jsonb_build_object('event',jsonb_build_object('type','message','user',external_id,'text',$4::text)), convert_to($4,'UTF8'), jsonb_build_object('x',$4::text), $4, true, 'connector', 'processed',
         jsonb_build_object('identityIds','[]'::jsonb,'activityIds','[]'::jsonb,'touchedIdentityIds',jsonb_build_array(id))
       from identities where id = $2`,
      [ws, identity, `delivery-${key}`, word('inbound_events')],
    );
    // A colleague who is a routing rule's recipient can be erased as well.
    await q(
      `insert into routing_rules (workspace_id, name, source_kind, destination_kind, destination_connection_id, destination_user_id, destination_user_name)
       select $1, $3, 'slack', 'user', connection_id, external_id, $4 from identities where id = $2`,
      [ws, identity, `Rule ${key}`, word('routing_rules')],
    );
  }

  /** Every read-only tool and every other GET route, as they answer about each member. */
  async function reads(call: Call, ws: string, ids: Ids, token: string, members: string[]) {
    await h.t.db.tenant(ws, (tx) => refreshAnalytics(tx));
    const out: Record<string, string> = {};
    const [person, , bystander] = members as [string, string, string];
    for (const [who, member] of members.entries())
      for (const [n, [name, args]] of readsOf({ ...ids, member, other: bystander }).entries()) {
        // A read that names no member answers the same whoever it is asked for.
        if (member !== person && !JSON.stringify(args).includes(member)) continue;
        out[`${name} ${n} member ${who}`] = JSON.stringify(
          await call(ws, name, args, false).catch((error: Error) => ({ refused: error.message })),
        );
      }
    const { rows: activity } = await h.t.superuser.query(
      'select id from activity_events where workspace_id = $1',
      [ws],
    );
    // A list, and each of its items by id.
    const listed = async (path: string) => {
      const body = (await (await h.request(path, { token })).json()) as Listed;
      const items = Array.isArray(body) ? body : (body.data ?? body.labels ?? []);
      expect(items.length, path).toBeGreaterThan(0);
      return [path, ...items.map((item) => `${path}/${item.id}`)];
    };
    const paths = [
      '/community/v1/api-token-status',
      '/community/v1/members/customFields',
      '/community/v1/activityTypes',
      '/community/v1/segments',
      `/community/v1/segments/${ids.segment}/status`,
      '/api/v2/me',
      '/api/v2/api-token-status',
      '/api/v2/providers',
      '/api/v2/activity-types',
      '/api/v2/activity-categories',
      '/api/v2/activity-sentiment',
      ...(await listed('/community/v1/tags')),
      ...(await listed('/api/v2/segments')),
      ...(await listed('/api/v2/tags')),
      ...(await listed('/api/v2/custom-fields')),
      '/api/v2/contacts?cols=recordCount',
      `/api/v2/contacts?segmentId=${ids.segment}`,
      '/api/v2/activities?cols=contactId,recordCount',
      ...members.flatMap((m) => [
        `/api/v2/contacts/c_${m}`,
        `/api/v2/activities?contactId=c_${m}`,
        `/v1/members/${m}/avatar`,
      ]),
      ...activity.map((row) => `/api/v2/activities/a_${row.id}`),
      `/v1/organisations/${ids.organisation}/logo`,
      ...['members', 'organisations', 'activity'].map(
        (x) => `/v1/export/${x}?format=csv&download=1`,
      ),
    ];
    for (const path of paths) {
      asked.add(path);
      out[path] = await (await h.request(path, { token })).text();
    }
    // These name the address they were asked for when they refuse.
    for (const email of [EMAIL, LINKED.email, TWIN.email, KEYED])
      for (const path of ['members', 'members/ids', 'user'].map((p) =>
        p === 'user' ? `user/${email}` : `${p}?email=${email}`,
      )) {
        const response = await h.request(`/community/v1/${path}`, { token });
        asked.add(`/community/v1/${path}`);
        out[`/community/v1/${path}`] = response.status === 404 ? '' : await response.text();
      }
    return out;
  }

  /** Each row with text, by table; the audit trail keeps what people decided (ADR 0016). */
  async function rowsOf(ws: string) {
    const { rows: tables } = await h.t.superuser.query(`select c.table_name as name
      from information_schema.columns c join information_schema.tables b using (table_schema, table_name)
      where c.table_schema = 'public' and b.table_type = 'BASE TABLE' and c.table_name not like 'auth\\_%'
        and c.data_type in ('text', 'jsonb', 'ARRAY', 'bytea')
      group by 1 having exists (select 1 from information_schema.columns w
        where w.table_schema = 'public' and w.table_name = c.table_name and w.column_name = 'workspace_id')
      order by 1`);
    const out: Record<string, string[]> = {};
    for (const { name } of tables)
      out[name] = (
        await h.t.superuser.query(
          `select (to_jsonb(x) - $2::text)::text as row from "${name}" x where workspace_id = $1`,
          [ws, TOMBSTONE_COLUMNS[name] ?? ''],
        )
      ).rows.map((r) => r.row);
    return out;
  }
});

type Listed = { id: string }[] | { data?: { id: string }[]; labels?: { id: string }[] };
type Call = ReturnType<typeof sweepTools>['call'];
const holds = (text: string) =>
  VALUES.filter((value) => text.toLowerCase().includes(value.toLowerCase()));
const isTombstoneId = (value: string) => value === SHARED_ID || value.startsWith('QVEXT');
function untold(rows: Record<string, string[]>) {
  const told = new Set(Object.values(NOT_PLANTED).flat());
  return Object.entries(rows)
    .filter(([name, all]) => !told.has(name) && !all.some((row) => holds(row).length))
    .map(([name]) => name);
}
function leftIn(rows: Record<string, string[]>) {
  return Object.entries(rows).flatMap(([name, all]) =>
    all.flatMap((row) =>
      holds(row).length ? [`${name}: ${holds(row).join(', ')} ${row.slice(0, 300)}`] : [],
    ),
  );
}
