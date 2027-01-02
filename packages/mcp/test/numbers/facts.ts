/**
 * What is true about a workspace, worked out in plain code from its bare rows.
 *
 * The queries here read single tables and count nothing. Who is active, who is
 * staff, what is a contribution and which day something fell on are decided
 * again below, so a mistake in one of Datum's own queries shows up as a
 * difference instead of being repeated.
 */
import { readFileSync } from 'node:fs';
import type { TestDatabase } from '../../../db/test/harness.js';
import { PASSIVE_EVENT_TYPES } from '../../../engine/src/activity-types.js';
import { NON_CONTRIBUTION_TYPES } from '../../../engine/src/analytics-contribution.js';
import { invokeTool } from '../../src/agent-privacy.js';
import { directContext } from '../../src/context.js';
import { TOOLS_BY_NAME } from '../../src/tools/index.js';

// biome-ignore lint/suspicious/noExplicitAny: each check reads the fields of one tool's answer.
export type Answer = any;
export type Ask = (tool: string, args?: Record<string, unknown>) => Promise<Answer>;

/** Every instant is a whole number of microseconds, as Postgres keeps it. */
export const DAY = 86_400_000_000;
const NOT_CONVERSATION = new Set([
  'event_registered',
  'event_attended',
  'event_registration',
  'event_rsvp',
  'session_attended',
  'form_submitted',
  'registered_for_event',
  'attended_event',
]);

export const contributes = (type: string) =>
  !(NON_CONTRIBUTION_TYPES as readonly string[]).includes(type);
export const starts = (type: string) => !PASSIVE_EVENT_TYPES.has(type);
export const converses = (type: string) => starts(type) && !NOT_CONVERSATION.has(type);
/** Awards, quizzes and attendance: listed as activity, never counted as a member's own. */
export const recorded = (type: string) => /^(tightknit|circle)\./.test(type);

export const distinct = (values: Iterable<unknown>) => new Set(values).size;
export const within = <T extends { at: number }>(items: T[], from: number, to: number) =>
  items.filter((item) => item.at >= from && item.at < to);
export const iso = (at: number) => new Date(at / 1000).toISOString();
export const day = (at: number) => iso(at).slice(0, 10);
export const micros = (instant: string) =>
  Date.parse(instant.replace(/\.\d+/, '')) * 1000 +
  Number((/\.(\d+)/.exec(instant)?.[1] ?? '').padEnd(6, '0'));
export const dayOf = (at: number) => Math.floor(at / DAY) * DAY;
export const weekOf = (at: number) => dayOf(at) - ((new Date(at / 1000).getUTCDay() + 6) % 7) * DAY;
export const monthOf = (at: number) => {
  const d = new Date(at / 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) * 1000;
};
export const nextMonth = (at: number) => monthOf(monthOf(at) + 32 * DAY);
export const sorted = <T>(record: Record<string, T>) =>
  Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1));
export function tally<T>(items: Iterable<T>, key: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return counts;
}
export function group<T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const list = groups.get(key(item));
    if (list) list.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const order = [...values].sort((a, b) => a - b);
  const middle = (order.length - 1) / 2;
  return ((order[Math.floor(middle)] ?? 0) + (order[Math.ceil(middle)] ?? 0)) / 2;
}

export interface Activity {
  id: string;
  member: string;
  identity: string;
  connection: string;
  source: string;
  type: string;
  externalId: string;
  thread: string | null;
  ref: string | null;
  title: string | null;
  at: number;
}
export interface Account {
  id: string;
  member: string;
  source: string;
  first: number;
  last: number;
}
export interface Employer {
  member: string;
  id: string;
  key: string;
  first: number;
}

export type Facts = Awaited<ReturnType<typeof readFacts>>;

export async function readFacts(t: TestDatabase, ws: string) {
  const rows = async (query: string): Promise<Answer[]> =>
    (await t.superuser.query(query, [ws])).rows;
  const at = (column: string) => `(extract(epoch from ${column}) * 1000000)::bigint::text`;

  const accounts: Account[] = (
    await rows(`select id, member_id as member, source_kind::text as source,
      ${at('first_seen')} as first, ${at('last_seen')} as last
      from identities where workspace_id = $1`)
  ).map((row) => ({ ...row, first: Number(row.first), last: Number(row.last) }));
  const accountsOf = group(accounts, (account) => account.member);
  const accountById = new Map(accounts.map((account) => [account.id, account]));

  const erasures = await rows(
    `select subjects from audit_events where workspace_id = $1 and action = 'member.redacted'`,
  );
  const erased = new Set(erasures.map((row) => row.subjects.memberId));
  const erasedAccounts = new Set(erasures.flatMap((row) => row.subjects.twinIdentityIds ?? []));
  const active = new Set<string>(
    (await rows(`select id, status from members where workspace_id = $1`))
      .filter((member) => member.status === 'active' && !erased.has(member.id))
      .map((member) => member.id),
  );

  const domains: string[] =
    (await rows(`select team_domains from workspace_settings where workspace_id = $1`))[0]
      ?.team_domains ?? [];
  const staffAccounts = new Set(
    (
      await rows(`select identity_id as id, value from observations
        where workspace_id = $1 and field = 'email' and verified and value is not null`)
    )
      .filter((row) => domains.includes(String(row.value).split('@')[1]?.toLowerCase() ?? ''))
      .map((row) => row.id),
  );
  const tags = await rows(`select mt.member_id as member, t.name from member_tags mt
    join tags t on t.id = mt.tag_id where mt.workspace_id = $1 and t.deleted_at is null`);
  const taggedTeam = new Set(
    tags.filter((tag) => tag.name.toLowerCase() === 'team').map((tag) => tag.member),
  );
  const botAccounts = new Set(
    (
      await rows(`select i.id from non_person_accounts n join identities i
        on i.connection_id = n.connection_id and i.external_id = n.external_id
        where n.workspace_id = $1 and n.classified_at is not null and n.cleared_at is null
          and n.redacted_at is null`)
    ).map((row) => row.id),
  );
  const held = (member: string) => accountsOf.get(member) ?? [];
  const team = new Set(
    [...active].filter(
      (member) =>
        taggedTeam.has(member) || held(member).some((account) => staffAccounts.has(account.id)),
    ),
  );
  const onlyBots = (member: string) =>
    held(member).length > 0 && held(member).every((account) => botAccounts.has(account.id));
  /** Everybody the headline counts mean: neither staff nor only bots. */
  const community = new Set([...active].filter((member) => !team.has(member) && !onlyBots(member)));
  /** Whose answer is the team's: a bot of theirs that greets everybody has answered nobody. */
  const answering = new Set([...team].filter((member) => !onlyBots(member)));

  const stored: Activity[] = (
    await rows(`select id, identity_id as identity, connection_id as connection, type, ref,
      external_id as "externalId", thread_ref as thread, payload ->> 'title' as title,
      ${at('occurred_at')} as at from activity_events where workspace_id = $1`)
  ).map((row) => {
    const account = accountById.get(row.identity);
    return {
      ...row,
      at: Number(row.at),
      member: account?.member ?? '',
      source: account?.source ?? '',
    };
  });
  const inOrder = (a: Activity, b: Activity) => a.at - b.at || (a.id < b.id ? -1 : 1);
  const activity = stored
    .filter((a) => active.has(a.member) && !erasedAccounts.has(a.identity))
    .sort(inOrder);

  const employers: Employer[] = (
    await rows(`select om.member_id as member, o.id, o.key, ${at('o.first_seen')} as first
      from organisation_members om join organisations o on o.id = om.organisation_id
      where om.workspace_id = $1 and not om.erasure_pending`)
  ).map((row) => ({ ...row, first: Number(row.first) }));

  const edge = (member: string, side: 'first' | 'last') => {
    const values = held(member).map((account) => account[side]);
    return side === 'first' ? Math.min(...values) : Math.max(...values);
  };
  return {
    now: Date.now() * 1000,
    accounts,
    held,
    active,
    team,
    answering,
    community,
    /** Every stored row, an erased member's included. */
    stored,
    /** What a live member did, oldest first. */
    activity,
    ours: activity.filter((a) => community.has(a.member)),
    employers,
    tags,
    firstSeen: (member: string) => edge(member, 'first'),
    lastSeen: (member: string) => edge(member, 'last'),
  };
}

/** Collects differences, so that one run reports all of them. */
export class Comparison {
  checks = 0;
  readonly differences: string[] = [];

  same(what: string, expected: unknown, actual: unknown): void {
    this.checks++;
    const [want, got] = [JSON.stringify(expected), JSON.stringify(actual)];
    if (want === got) return;
    let detail = `expected ${want?.slice(0, 300)}, Datum says ${got?.slice(0, 300)}`;
    if (Array.isArray(expected) && Array.isArray(actual)) {
      const [wanted, given] = [expected, actual].map((list) => list.map((x) => JSON.stringify(x)));
      const missing = wanted?.filter((x) => !given?.includes(x)) ?? [];
      const extra = given?.filter((x) => !wanted?.includes(x)) ?? [];
      detail += `; missing ${missing.length}: ${missing.slice(0, 3).join(' ')}; extra ${extra.length}: ${extra.slice(0, 3).join(' ')}`;
    }
    this.differences.push(`${what}: ${detail}`);
  }

  near(what: string, expected: number | null, actual: number | null | undefined): void {
    this.same(
      what,
      expected && Math.round(expected),
      actual ? Math.round(actual) : (actual ?? null),
    );
  }
}

/** Asks Datum the way an agent does, through the tool with its input checks. */
export function askDatum(t: TestDatabase, workspaceId: string): Ask {
  const ctx = directContext({
    db: t.db,
    workspaceId,
    writeEnabled: true,
    adminEnabled: true,
  });
  return async (name, args = {}) => {
    const tool = TOOLS_BY_NAME.get(name);
    if (!tool) throw new Error(`No tool called ${name}`);
    return invokeTool(tool, ctx, tool.input.parse(args));
  };
}

export async function askAll(ask: Ask, tool: string, key: string, args: Record<string, unknown>) {
  const items: Answer[] = [];
  let first: Answer;
  let cursor: string | undefined;
  do {
    const page = await ask(tool, { ...args, ...(cursor ? { cursor } : {}) });
    first ??= page;
    items.push(...page[key]);
    cursor = page.nextCursor;
  } while (cursor);
  return { items, first };
}

/** An export answers inline when small and with a file when large. */
export async function askExport(ask: Ask, tool: string, args: Record<string, unknown>) {
  const answer = await ask(tool, { format: 'json', ...args });
  return JSON.parse(answer.content ?? readFileSync(answer.path, 'utf8'));
}
