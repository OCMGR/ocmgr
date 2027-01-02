/**
 * Nothing a person's accounts ever held is shown or kept after the person is
 * erased (ADR 0016). One test plants the person in every table that can hold
 * them, on two accounts that were merged and on a duplicate another member
 * holds, erases them, then looks through every stored row, every read-only tool
 * and every compatibility, image and export route.
 *
 * A new table or a new route fails here until somebody says where it stands.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey, schema } from '@ocmgr/db';
import { mergeMembers, recomputeProfiles, redactMember, refreshAnalytics } from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { seedConnection, seedIdentity, seedIngestRun } from '../../../packages/db/test/harness.js';
import { visitPath } from '../../../packages/mcp/src/agent-privacy.js';
import {
  type Read,
  readOne,
  readsOf,
  SHARED_REFUSALS,
} from '../../../packages/mcp/test/sweep-reads.js';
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
  `${PLANTED} inbound_events`, // Also returned as base64 rawPayload.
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
// seedIdentity writes github as the account source even on a Slack connection.
// Only whole ids and their source-qualified account labels are structural.
const ACCOUNT_IDS = [SHARED_ID, 'QVEXT-90210'];
const ID_FIELDS: Record<string, string[]> = {
  get_member: ['identities[].externalId'],
  search_members: ['members[].accounts[].externalId'],
  get_routing_rule: ['destination.userId'],
  list_routing_rules: ['rules[].destination.userId'],
  list_routing_deliveries: ['deliveries[].userId'],
  explain_link: ['identities[].externalId'],
};
const LABEL_FIELDS: Record<string, string[]> = {
  get_member: ['identities[].label'],
  explain_link: ['identities[].label', 'links[].aLabel', 'links[].bLabel'],
  list_links: ['links[].aLabel', 'links[].bLabel'],
};

function omitAccountIds(name: string, answer: unknown) {
  if (name === 'explore') {
    // The first two calls in the fixture read a member and the member list.
    const { value } = answer as { value: unknown[] };
    omitAccountIds('get_member', value[0]);
    omitAccountIds('search_members', value[1]);
  }
  for (const path of ID_FIELDS[name] ?? [])
    visitPath(answer, path, (value, row, key) => {
      if (row && key && ACCOUNT_IDS.includes(value as string)) delete row[key];
    });
  for (const path of LABEL_FIELDS[name] ?? [])
    visitPath(answer, path, (value, row, key) => {
      if (row && key && ACCOUNT_IDS.some((id) => value === `github:${id}`)) delete row[key];
    });
}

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
  'Source ids, relationships, states and accounting. No copied member label': [
    'activity_contexts',
    'activity_tags',
    'attention_followers',
    'attention_items',
    'attention_notifications',
    'attention_signals',
    'community_action_evidence',
    'community_action_subjects',
    'community_actions',
    'connection_request_counters',
    'conversion_attributions',
    'crm_field_states',
    'data_checks',
    'deliveries',
    'destination_held_deliveries',
    'destination_usage_receipts',
    'dm_channels',
    'enrichment_requests',
    'enrichment_usage',
    'issue_occurrences',
    'judgment_usage',
    'judgments',
    'mcp_event_deliveries',
    'mcp_subscription_members',
    'member_tags',
    'organisation_tags',
    'outbox_deliveries',
    'outbox_scans',
    'polar_events',
    'routine_event_receipts',
    'sink_event_receipts',
    'usage_days',
  ],
  'Derived key and domain counts are maintained by the key writer, which the fixture bypasses': [
    'employer_domain_counts',
    'identity_key_counts',
  ],
  'Erasure removes CRM confirmations and clears matching classification evidence': [
    'crm_confirmations',
    'non_person_accounts',
  ],
  'Retained source account ids are planted and checked separately': ['identities'],
  'Deletion keys retained for the vendor, replaced with a neutral key here': ['sink_deliveries'],
  'Shared thread references and avatar diagnostics survive the member': [
    'activity_tone',
    'avatar_hashes',
  ],
  'Connector checkpoints, configuration and caches. Slack actor cleanup has its own tests': [
    'piece_states',
    'piece_store',
  ],
  'Gateway addresses and provider session URLs': ['agent_link_addresses', 'routine_deliveries'],
  'Redirect hosts, token associations and hashes stay when identities are detached': [
    'link_clicks',
    'link_recipients',
  ],
  'Run metadata, cursors, source hosts, warnings and failure diagnostics': [
    'ingest_runs',
    'ingest_run_groups',
    'migration_aliases',
    'migration_runs',
    'migration_streams',
    'outbound_publications',
    'presence_sources',
  ],
  'Attendance and presence use source ids and days. The exports join the name from the profile': [
    'attendance_observations',
    'presence_days',
  ],
  'Segment status, reasons and follow-up history have separate attribution rules': [
    'segment_members',
    'segment_memberships',
  ],
  'Company and event descriptions belong to the company or event': [
    'community_events',
    'organisation_custom_values',
  ],
  'Authored feedback and notes have their own retention and linked workflow rules': [
    'agent_feedback',
    'attention_activity',
  ],
  'Separate erasure tests cover keyed data, images, workflow history and outcomes': [
    'enrichment_cache',
    'entity_images',
    'ephemeral_refs',
    'outcome_cases',
    'workflow_dispatches',
    'workflow_runs',
    'workflow_steps',
  ],
};

it('finds the planted values in bytea, percent encoding and base64', () => {
  const bytes = Buffer.from(`text before ${EMAIL} and after`);
  expect(holds(byteaText(`\\x${bytes.toString('hex')}`) ?? '')).toContain(EMAIL);
  for (const value of VALUES) {
    expect(holds(encodeURIComponent(value))).toContain(value);
    expect(holds(Buffer.from(value).toString('base64'))).toContain(value);
  }
});

it('permits exact account references only in the fields that carry them', () => {
  const answer = {
    value: [
      { identities: [{ externalId: SHARED_ID, label: `github:${SHARED_ID}` }] },
      { members: [{ accounts: [{ externalId: 'QVEXT-90210' }] }] },
      { identities: [{ externalId: SHARED_ID }] },
    ],
  };
  omitAccountIds('explore', answer);
  expect(answer.value).toEqual([
    { identities: [{}] },
    { members: [{ accounts: [{}] }] },
    { identities: [{ externalId: SHARED_ID }] },
  ]);
  const rule = { destination: { userId: SHARED_ID, userName: SHARED_ID }, name: SHARED_ID };
  omitAccountIds('get_routing_rule', rule);
  expect(rule).toEqual({ destination: { userName: SHARED_ID }, name: SHARED_ID });
  const member = {
    identities: [{ externalId: `email:${KEYED}`, label: `github:${SHARED_ID} notes` }],
  };
  omitAccountIds('get_member', member);
  expect(holds(JSON.stringify(member))).toEqual(expect.arrayContaining([KEYED, SHARED_ID]));
});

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
    const dir = mkdtempSync(join(tmpdir(), 'ocmgr-erased-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const { call, fixture } = sweepTools(t, dir);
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
    const planted: Awaited<ReturnType<typeof plant>>[] = [];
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
        // Both members have this field. The merge saves the displaced value.
        await act('set_custom_field', {
          member_id: member,
          field: 'shared_field',
          value: `${PLANTED} label_duplicates ${key}`,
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
      planted.push(await plant(ws, account, member, key));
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
    // The shared fixture's report belongs to another caller.
    const action = (await act('report_community_action', {
      member_id: person,
      kind: 'contact',
      state: 'succeeded',
      operation_key: 'followup',
      update_id: 'sent',
    })) as { id: string };
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'circle');
      const [attendee] = await tx
        .insert(schema.identities)
        .values({
          connectionId,
          sourceKind: 'circle',
          externalId: '42:user:77',
          memberId: person,
        })
        .returning();
      if (!attendee) throw new Error('missing attendee');
      await tx.insert(schema.attendanceObservations).values({
        connectionId,
        identityId: attendee.id,
        ingestRunId: await seedIngestRun(tx, connectionId),
        eventId: '7',
        spaceId: '20',
        observedAt: sql`now()`,
        basis: 'circle_attended_live_event_workflow',
      });
    });
    const members = [person, await memberOf(made.twin.id), made.bystander.memberId];
    const everything = (erased: boolean) =>
      reads(call, ws, ids, key.token, members, planted, link.id, action.id, erased);

    const before = await rowsOf(ws);
    expect(
      before.rows.label_duplicates?.some((row) => row.includes(`${PLANTED} label_duplicates`)),
    ).toBe(true);
    expect(
      before.rows.migration_pages?.some((row) => row.includes(`${PLANTED} migration_pages`)),
    ).toBe(true);
    expect(untold(before.rows), 'tables with no person planted, and no reason given').toEqual([]);
    const answers = await everything(false);
    const found = Object.values(answers).filter((text) => holds(text).length);
    expect(found.length, 'answers that show the person beforehand').toBeGreaterThan(30);

    await redactMember(t.db, ws, {
      memberId: person,
      reason: 'erasure request',
      actor: { type: 'user', id: 'u1' },
    });

    const stored = await rowsOf(ws);
    expect.soft(stored.tombstones).toEqual(before.tombstones);
    expect(stored.rows.routing_rules?.some((row) => row.includes('A colleague'))).toBe(true);
    expect.soft(leftIn(stored.rows), 'rows that still hold the person').toEqual([]);
    const after = await everything(true);
    expect(
      Object.entries(after).flatMap(([name, text]) => {
        const shown = holds(text);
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
    // HubSpot's ids are digits.
    const contact = String(parseInt(key, 36));
    await q(
      `insert into crm_assertions (workspace_id, connection_id, identity_id, object_type, external_id, digest, data, fetched_at)
       values ($1,$2,$3,'contact',$4,$4,$5,now())`,
      [
        ws,
        connection,
        identity,
        contact,
        {
          source: 'hubspot',
          objectType: 'contact',
          externalId: contact,
          sourceUpdatedAt: null,
          fetchedAt: new Date().toISOString(),
          archived: false,
          properties: { title: word('crm_assertions') },
          propertySources: {},
          companyIds: [],
          missingProperties: [],
        },
      ],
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
    await q(
      `insert into presence_days (workspace_id, connection_id, identity_id, day, basis)
       values ($1,$2,$3,(now() at time zone 'UTC')::date,'daily_active')`,
      [ws, connection, identity],
    );
    const { id: migration } = await q(
      `insert into migration_runs (workspace_id, connection_id, ingest_run_id, source_workspace) values ($1,$2,$3,$4) returning id`,
      [ws, connection, run, key],
    );
    const snapshot = {
      version: 1,
      dataset: 'activities',
      id: key,
      extractedAt: new Date().toISOString(),
      provider: 'github',
      sourceContainer: word('migration_records'),
    };
    await q(
      `insert into migration_pages (workspace_id, run_id, dataset, cursor_key, digest, payload)
       values ($1,$2,'contacts','first','digest',$3)`,
      [
        ws,
        migration,
        {
          records: [
            {
              version: 1,
              dataset: 'contacts',
              id: key,
              extractedAt: snapshot.extractedAt,
              name: word('migration_pages'),
            },
          ],
          nextCursor: null,
          total: 1,
        },
      ],
    );
    const { id: record } = await q(
      `insert into migration_records (workspace_id, run_id, connection_id, dataset, external_key, external_id, identity_id, data)
       values ($1,$2,$3,'activities',$4,$4,$5,$6) returning id`,
      [ws, migration, connection, key, identity, snapshot],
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
    let send: string | undefined;
    if (key !== 'twin') {
      await q(
        `insert into profile_overrides (workspace_id, member_id, field, value, actor_type) values ($1,$2,'title',$3,'user')`,
        [ws, member, word('profile_overrides')],
      );
      send = (
        await q(
          `insert into agent_member_sends (workspace_id, id, subscription_id, principal, member_id, note) values ($1,gen_random_uuid(),'s','user:u1',$2,$3) returning id`,
          [ws, member, word('agent_member_sends')],
        )
      ).id;
      await q(
        `insert into act_journal (workspace_id, run_key, ordinal, call_key, server_id, tool, member_ids, result)
         select $1, gen_random_uuid(), 0, $3, id, 'send', array[$2::uuid], jsonb_build_object('to',$4::text) from gateway_servers where workspace_id = $1 limit 1`,
        [ws, member, key, word('act_journal')],
      );
      await q(
        `with hook as (insert into signal_webhooks (workspace_id, name, destination, topics, filters) values ($1,$3,'https://example.com','{member.tagged}','{}') returning id)
         insert into signal_deliveries (workspace_id, hook_id, topic, member_id, data) select $1, id, 'member.tagged', $2, jsonb_build_object('name',$4::text) from hook`,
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
    const inbound = await q(
      `insert into inbound_events (workspace_id, connection_id, provider_event_id, payload, raw_payload, headers, error, verified, adapter, status, effects)
       select $1, connection_id, $3, jsonb_build_object('event',jsonb_build_object('type','message','user',external_id,'text',$4::text)), convert_to($4,'UTF8'), jsonb_build_object('x',$4::text), $4, true, 'connector', 'processed',
         jsonb_build_object('identityIds','[]'::jsonb,'activityIds','[]'::jsonb,'touchedIdentityIds',jsonb_build_array(id))
       from identities where id = $2 returning id`,
      [ws, identity, `delivery-${key}`, word('inbound_events')],
    );
    // A colleague who is a routing rule's recipient can be erased as well.
    const rule = await q(
      `insert into routing_rules (workspace_id, name, source_kind, destination_kind, destination_connection_id, destination_user_id, destination_user_name)
       select $1, $3, 'slack', 'user', connection_id, external_id, $4 from identities where id = $2 returning id`,
      [ws, identity, `Rule ${key}`, word('routing_rules')],
    );
    return { migration, rule: rule.id, inbound: inbound.id, activity, send };
  }

  /** Single-item reads use the same rows on both sides of erasure. */
  async function reads(
    call: Call,
    ws: string,
    ids: Ids,
    token: string,
    members: string[],
    planted: Awaited<ReturnType<typeof plant>>[],
    link: string,
    action: string,
    erased: boolean,
  ) {
    await h.t.db.tenant(ws, (tx) => refreshAnalytics(tx));
    const out: Record<string, string> = {};
    const [person, , bystander] = members as [string, string, string];
    const refusals = {
      ...SHARED_REFUSALS,
      // Erased events and conversions have no detail. The one-person company dissolves.
      ...(erased
        ? {
            get_event_context: 'NOT_FOUND',
            get_community_action: 'NOT_FOUND',
            explain_attribution: 'NOT_FOUND',
            get_organisation: 'NOT_FOUND',
          }
        : {}),
    };
    const details: Read[] = [
      ['get_community_action', { id: action }],
      ['get_sink', { sink: ids.sink }],
      ['get_tracked_link', { id: link }],
      ['get_tracked_link_qr', { id: link }],
      ['list_link_clicks', { id: link }],
      ['get_event_context', { eventId: ids.event }],
    ];
    for (const row of planted) {
      details.push(
        ['get_routing_rule', { rule: row.rule }],
        ['get_inbound_event', { id: row.inbound }],
        ['get_migration_status', { id: row.migration }],
        ['get_migration_report', { id: row.migration }],
        ['list_migration_records', { id: row.migration, includeData: true }],
        ['explain_attribution', { id: row.activity }],
      );
      if (row.send) details.push(['get_event_context', { eventId: row.send }]);
    }
    const replaced = new Set(details.map(([name]) => name));
    // These details describe configuration, progress or references, never a profile.
    const metadata = new Set([
      'get_migration_status',
      'get_community_action',
      'get_sink',
      'get_tracked_link',
      'get_tracked_link_qr',
      'list_link_clicks',
      'get_connection',
      'get_connection_stats',
      'get_gateway_server',
      'get_report',
      'get_activity_summary',
      'get_segment_member_status',
      'get_tone_summary',
    ]);
    for (const [who, member] of members.entries()) {
      // A read that names no member answers the same whoever it is asked for.
      const reads = readsOf({ ...ids, member, other: bystander }).filter(
        ([name, args]) => !replaced.has(name) && (!who || JSON.stringify(args).includes(member)),
      );
      if (who === 0) reads.push(...details);
      for (const [n, [name, args]] of reads.entries()) {
        // Only the erased person's own timeline says so.
        const answer = await readOne(
          call,
          ws,
          [name, args],
          erased && who === 0 ? { ...refusals, list_member_timeline: 'CONFLICT' } : refusals,
        );
        const title = `${name} ${n} member ${who}`;
        if (!erased && name === 'get_community_action')
          expect(answer).toMatchObject({ member_id: person });
        if (!erased && name === 'get_routing_rule')
          expect(answer).toMatchObject({ destination: { userName: `${PLANTED} routing_rules` } });
        if (erased) omitAccountIds(name, answer);
        out[title] = JSON.stringify(answer);
        if (name === 'export_presence') {
          out['presence.csv'] = readFileSync((answer as { path: string }).path, 'utf8');
          if (!erased) expect(holds(out['presence.csv']), name).not.toEqual([]);
        }
        const single =
          replaced.has(name) ||
          (name.startsWith('get_') &&
            ('id' in args || 'member_id' in args || 'memberId' in args || 'organisation' in args) &&
            !(name in refusals)) ||
          name === 'explain_link';
        if (!erased && member !== bystander && single && !metadata.has(name))
          expect(holds(out[title]), title).not.toEqual([]);
      }
    }
    const { rows: activity } = await h.t.superuser.query(
      'select id from activity_events where workspace_id = $1',
      [ws],
    );
    const get = async (path: string, status = 200) => {
      asked.add(path);
      const response = await h.request(path, { token });
      expect(response.status, path).toBe(status);
      if (path.startsWith('/v1/export') || path === '/v1/presence/export')
        expect(response.headers.get('content-type'), path).toContain('text/csv');
      const body = await response.text();
      out[path] = body;
      return body;
    };
    // A list, and each of its items by id.
    const listed = async (path: string) => {
      const body = JSON.parse(await get(path)) as Listed;
      const items = Array.isArray(body) ? body : (body.data ?? body.labels ?? []);
      expect(items.length, path).toBeGreaterThan(0);
      return items.map((item) => `${path}/${item.id}`);
    };
    const activityPath = (id: string) => `/api/v2/activities/a_${id}?cols=subSourceNames`;
    const csv = [
      '/v1/export?format=csv&download=1',
      `/v1/export/event-attendance?member_id=${person}&format=csv&download=1`,
      '/v1/presence/export',
    ];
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
      ...members.flatMap((m) => [`/api/v2/contacts/c_${m}`, `/api/v2/activities?contactId=c_${m}`]),
      ...activity.map((row) => activityPath(row.id)),
      ...csv,
      '/v1/export/organisations?format=csv&download=1',
      '/v1/export/activity?format=csv&download=1',
    ];
    for (const path of paths) await get(path);
    if (!erased) {
      // The other detail routes return definitions, ids or the bystander.
      for (const path of [
        ...csv,
        ...planted.map((row) => activityPath(row.activity as string)),
        ...members.filter((id) => id !== bystander).map((id) => `/api/v2/contacts/c_${id}`),
      ])
        expect(holds(out[path] ?? ''), path).not.toEqual([]);
    }
    // No images in the fixture.
    for (const m of members) await get(`/v1/members/${m}/avatar`, 404);
    await get(`/v1/organisations/${ids.organisation}/logo`, 404);
    for (const email of [EMAIL, LINKED.email, TWIN.email, KEYED]) {
      // KEYED occurs only in the retained external id, never as an observation.
      const missing = erased || email === KEYED;
      const matches = await get(`/community/v1/members/ids?email=${email}`);
      expect(JSON.parse(matches).length, email).toBe(missing ? 0 : 1);
      for (const path of [`/community/v1/members?email=${email}`, `/community/v1/user/${email}`]) {
        const body = await get(path, missing ? 404 : 200);
        // The 404 repeats the query in its message.
        if (missing) out[path] = body.replace(`no contact with email ${email}`, '');
      }
    }
    return out;
  }

  /** Each row with text, by table; the audit trail keeps what people decided (ADR 0016). */
  async function rowsOf(ws: string) {
    const { rows: tables } = await h.t.superuser.query(`select c.table_name as name,
      array_agg(c.column_name::text) filter (where c.data_type = 'bytea') as bytes
      from information_schema.columns c join information_schema.tables b using (table_schema, table_name)
      where c.table_schema = 'public' and b.table_type = 'BASE TABLE' and c.table_name not like 'auth\\_%'
        and c.data_type in ('text', 'jsonb', 'ARRAY', 'bytea')
      group by 1 having exists (select 1 from information_schema.columns w
        where w.table_schema = 'public' and w.table_name = c.table_name and w.column_name = 'workspace_id')
      order by 1`);
    const out: Record<string, string[]> = {};
    const tombstones: Record<string, Record<string, string | null>> = {};
    for (const { name, bytes } of tables) {
      const column = TOMBSTONE_COLUMNS[name];
      const rows = await h.t.superuser.query(
        `select to_jsonb(x) as row from "${name}" x where workspace_id = $1`,
        [ws],
      );
      out[name] = rows.rows.map(({ row }) => {
        if (column) {
          tombstones[name] ??= {};
          tombstones[name][row.id] = row[column];
          delete row[column];
        }
        // to_jsonb represents bytea as a backslash, x and hex digits.
        const decoded = (bytes ?? []).map((key: string) => byteaText(row[key]));
        return JSON.stringify([row, ...decoded]);
      });
    }
    return { rows: out, tombstones };
  }
});

type Listed = { id: string }[] | { data?: { id: string }[]; labels?: { id: string }[] };
type Call = ReturnType<typeof sweepTools>['call'];
function byteaText(value: string | null) {
  return value?.startsWith('\\x') ? Buffer.from(value.slice(2), 'hex').toString('utf8') : value;
}
const needles = VALUES.map((value) => ({
  value,
  plain: value.toLowerCase(),
  encoded: encodeURIComponent(value).toLowerCase(),
  base64: Buffer.from(value).toString('base64'),
}));
function holds(text: string) {
  const lower = text.toLowerCase();
  return needles
    .filter(
      ({ plain, encoded, base64 }) =>
        lower.includes(plain) || lower.includes(encoded) || text.includes(base64),
    )
    .map(({ value }) => value);
}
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
