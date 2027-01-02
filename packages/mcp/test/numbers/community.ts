/**
 * A small made-up community whose activity sits on the edges a count can get
 * wrong: the first and last microsecond of a day, week, month and rolling
 * window, dates in the future, staff, bots, people who only ever react, merged
 * and erased members, two connections to one Slack workspace and to one GitHub
 * organisation, and activity that arrived after the last hourly refresh.
 */
import type { ActivityEvent, IdentityFragment, SourceKind } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  ingest,
  matchIdentities,
  rebuildKeys,
  rebuildOrganisations,
  recomputeProfiles,
  refreshAnalytics,
  refreshKeyCounts,
  setWorkspaceSettings,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import {
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../../db/test/harness.js';
import { seededRandom } from '../../../db/test/interleave.js';
import { PASSIVE_EVENT_TYPES, QUESTION_EVENT_TYPES } from '../../../engine/src/activity-types.js';
import { NON_CONTRIBUTION_TYPES } from '../../../engine/src/analytics-contribution.js';
import type { Answer, Ask } from './facts.js';

const DAY = 86_400_000;
const KINDS: SourceKind[] = [
  'github',
  'slack',
  'slack',
  'discourse',
  'discord',
  'circle',
  'generic',
  'github',
  'luma',
  'dev',
];
const TALK = [
  'message',
  'comment',
  'post_created',
  'issue',
  'topic_created',
  'thread_created',
  'discussion',
  'answer',
  'pr',
];
const TYPES = [
  ...new Set([
    ...QUESTION_EVENT_TYPES,
    ...PASSIVE_EVENT_TYPES,
    ...NON_CONTRIBUTION_TYPES,
    ...TALK,
    'commit',
    'review',
    'event_registered',
    'event_attended',
    'event_rsvp',
    'form_submitted',
    'session_attended',
    'article',
    'My own type',
  ]),
];
const COMPANIES = [
  'acme.example',
  'beta.example',
  'gmail.com',
  'sub.acme.example',
  'gamma.example',
];

function threadsOf(kind: SourceKind): string[] {
  if (kind === 'github') return ['github:acme/app#1', 'github:Acme/App#1', 'github:acme/app#2'];
  if (kind === 'slack') return ['slack:C1:1.1', 'slack:C1:1.2', 'slack:C2:1.1'];
  if (kind === 'discord') return ['discord:thread:11', 'discord:thread:12'];
  return [`${kind}:t:1`, `${kind}:t:2`];
}

/** A thread between three people, so that some hold only staff, or one voice. */
function smallThread(kind: SourceKind, person: number): string {
  const n = 100 + Math.floor(person / 3);
  if (kind === 'github') return `github:acme/app#${n}`;
  if (kind === 'slack') return `slack:C3:${n}.1`;
  if (kind === 'discord') return `discord:thread:${n}`;
  return `${kind}:t:${n}`;
}

function openingId(thread: string): string | undefined {
  if (thread.startsWith('slack:')) return `msg:${thread.slice('slack:'.length)}`;
  if (thread.startsWith('discord:thread:'))
    return `message:${thread.slice('discord:thread:'.length)}`;
  return undefined;
}

/** Milliseconds plus microseconds, in the six-digit spelling Postgres keeps. */
function instant(ms: number, micros = 0): string {
  const total = ms * 1000 + micros;
  const whole = Math.floor(total / 1000);
  const rest = String(total - whole * 1000).padStart(3, '0');
  return new Date(whole).toISOString().replace('Z', `${rest}Z`);
}

export async function awkwardCommunity(
  t: TestDatabase,
  seed: number,
  ask: (workspaceId: string) => Ask,
): Promise<string> {
  const random = seededRandom(seed * 7919);
  const chance = (p: number) => random() < p;
  const below = (n: number) => Math.floor(random() * n);
  const pick = <T>(items: readonly T[]): T => items[below(items.length)] as T;

  const now = Date.now();
  const today = Math.floor(now / DAY) * DAY;
  const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY;
  const month = (offset: number) => {
    const d = new Date(today);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1);
  };
  const edges = [
    ...[-1, 0, 1, 7, 14, 28, 30, 56, 77, 84, 90, 180].map((days) => today - days * DAY),
    ...[-1, 0, 1, 2, 11, 12].map((weeks) => monday - weeks * 7 * DAY),
    ...[0, -1, -2, -3, -6, -12].map(month),
  ];
  // "The last 28 days" moves while the checks run: keep clear of where it ends.
  const settled = (ms: number) =>
    (((ms - now) % DAY) + DAY) % DAY < DAY / 48 ? ms + DAY / 48 : ms;
  const time = () => {
    const kind = random();
    if (kind < 0.35) return instant(pick(edges), pick([-1, 0, 1]));
    if (kind < 0.42) return instant(settled(now + below(40 * DAY)));
    if (kind < 0.5) return instant(now - below(DAY / 8));
    return instant(settled(now - Math.floor(random() ** 2 * 420 * DAY)), below(1000));
  };

  const ws = await seedWorkspace(t.system);
  const call = ask(ws);
  await t.db.tenant(ws, (tx) =>
    setWorkspaceSettings(tx, { teamDomains: ['staff.example'], judgmentEnabled: false }),
  );
  const connections: { id: string; kind: SourceKind; run: string }[] = [];
  for (const kind of KINDS) {
    const config =
      kind === 'slack' ? { teamId: 'T0123' } : kind === 'github' ? { org: 'acme' } : {};
    connections.push(
      await t.db.tenant(ws, async (tx) => {
        const id = await seedConnection(tx, kind);
        await tx.update(schema.connections).set({ config }).where(eq(schema.connections.id, id));
        return { id, kind, run: await seedIngestRun(tx, id) };
      }),
    );
  }

  let ids = 0;
  const accounts: { connection: string; externalId: string; quiet: boolean }[] = [];
  const read = new Map<SourceKind, ActivityEvent[]>();
  for (const { id: connectionId, kind: source, run: ingestRunId } of connections) {
    const fragments: IdentityFragment[] = [];
    const activities: ActivityEvent[] = [];
    for (let person = 0; person < 36; person++) {
      if (!chance(0.45)) continue;
      const externalId = `${source}-${person}`;
      const quiet = person % 11 === 5;
      const company = pick(COMPANIES);
      accounts.push({ connection: connectionId, externalId, quiet });
      const observedAt = time();
      const say = (field: IdentityFragment['field'], value: string, verified = false) =>
        fragments.push({
          source,
          connectionId,
          externalId,
          field,
          value,
          verified,
          observedAt,
          ingestRunId,
        });
      say('name', `Person ${person}`);
      say('handle', `person${person}`);
      if (person % 9 === 0) say('email', `p${person}@staff.example`, chance(0.7));
      else if (chance(0.7)) say('email', `p${person}@${company}`, chance(0.7));
      if (quiet) continue;
      for (let n = below(14); n > 0; n--) {
        const id = `a${++ids}`;
        const thread = chance(0.3)
          ? smallThread(source, person)
          : chance(0.65)
            ? pick(threadsOf(source))
            : undefined;
        // One company went silent, so that its engagement is worth working out.
        const old = company === 'gamma.example' && chance(0.9);
        activities.push({
          source,
          connectionId,
          ingestRunId,
          externalId: id,
          identityExternalId: externalId,
          type: chance(0.6) ? pick(TALK) : pick(TYPES),
          occurredAt: old ? instant(settled(now - (100 + below(60)) * DAY)) : time(),
          ...(chance(0.8) ? { ref: `https://example.com/${id}` } : {}),
          payload: { title: `T ${id}`, ...(thread ? { thread_ref: thread } : {}) },
        });
      }
    }
    // The post that opens a thread carries the thread's own id.
    for (const thread of threadsOf(source)) {
      const externalId = openingId(thread);
      const post = activities.find((a) => a.payload.thread_ref === thread && a.type === 'message');
      if (externalId && post) post.externalId = externalId;
    }
    // The second connection to one place reads some of the same activity.
    const twin = read.get(source);
    if (twin) {
      const known = new Set(fragments.map((f) => f.externalId));
      for (const activity of twin)
        if (known.has(activity.identityExternalId) && chance(0.5))
          activities.push({ ...activity, connectionId, ingestRunId });
    } else read.set(source, activities);
    await t.db.tenant(ws, async (tx) => {
      const stored = await ingest(tx, { connectionId, ingestRunId, fragments, activities });
      await rebuildKeys(tx, stored.touchedIdentityIds);
    });
  }
  await t.db.tenant(ws, refreshKeyCounts);
  await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all', {}));
  await t.db.tenant(ws, (tx) => recomputeProfiles(tx, 'all'));
  await t.db.tenant(ws, (tx) => refreshAnalytics(tx));

  // In an order that a seed repeats: ids are random, and many were created at once.
  const someone = async () => {
    const { rows } = await t.superuser.query<{ id: string }>(
      `select m.id from members m join identities i on i.member_id = m.id
       join connections c on c.id = i.connection_id
       where m.workspace_id = $1 and m.status = 'active'
       group by m.id order by min(c.created_at::text || i.external_id collate "C")`,
      [ws],
    );
    return pick(rows).id;
  };
  // Some of these are refused on purpose, such as merging an erased member.
  const attempt = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      const { code } = error as { code?: string };
      if (code !== 'CONFLICT' && code !== 'NOT_FOUND') throw error;
    }
  };
  for (let n = 0; n < 6; n++) {
    const [member_id, other_member_id] = [await someone(), await someone()];
    if (member_id !== other_member_id)
      await attempt(() =>
        call('merge_members', { member_id, other_member_id, reason: 'same person' }),
      );
  }
  for (const tag of ['team', 'champion', 'champion'])
    await attempt(async () => call('tag_member', { member_id: await someone(), tag }));
  for (let n = 0; n < seed % 3; n++) {
    const member_id = await someone();
    const { preview }: Answer = await call('redact_member', { member_id });
    await call('redact_member', {
      member_id,
      confirm: true,
      scope_version: preview.scopeVersion,
      reason: 'asked',
    });
  }
  const slack = connections.find((c) => c.kind === 'slack');
  if (slack && chance(0.6))
    await t.superuser.query(
      `insert into non_person_accounts (workspace_id, connection_id, external_id, evidence, evidence_at, classified_at)
       select $1, $2, unnest($3::text[]), 'bot', now(), now()`,
      [
        ws,
        slack.id,
        accounts
          .filter((a) => a.connection === slack.id)
          .slice(0, 3)
          .map((a) => a.externalId),
      ],
    );

  // And in some communities, a member of staff who is a bot everywhere.
  if (seed % 4 === 0)
    for (const { connection, externalId } of accounts.filter((a) => /-(9|18)$/.test(a.externalId)))
      await t.superuser.query(
        `insert into non_person_accounts (workspace_id, connection_id, external_id, evidence, evidence_at, classified_at)
         values ($1, $2, $3, 'bot', now(), now()) on conflict do nothing`,
        [ws, connection, externalId],
      );

  for (const { id: connectionId, kind: source, run: ingestRunId } of connections.slice(0, 4)) {
    const authors = accounts.filter((a) => a.connection === connectionId && !a.quiet);
    if (authors.length === 0) continue;
    const activities = Array.from({ length: 6 }, (): ActivityEvent => {
      const id = `a${++ids}`;
      return {
        source,
        connectionId,
        ingestRunId,
        externalId: id,
        identityExternalId: pick(authors).externalId,
        type: pick(TALK),
        occurredAt: time(),
        ref: `https://example.com/${id}`,
        payload: { title: `T ${id}`, thread_ref: pick(threadsOf(source)) },
      };
    });
    await t.db.tenant(ws, (tx) =>
      ingest(tx, { connectionId, ingestRunId, fragments: [], activities }),
    );
  }
  await t.db.tenant(ws, (tx) => rebuildOrganisations(tx));
  return ws;
}
