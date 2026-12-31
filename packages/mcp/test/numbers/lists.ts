/** Members, the activity feed, busy threads, organisations and the reply network. */

import { QUESTION_EVENT_TYPES } from '../../../engine/src/activity-types.js';
import {
  type Activity,
  type Answer,
  type Ask,
  askAll,
  askExport,
  type Comparison,
  contributes,
  converses,
  DAY,
  dayOf,
  distinct,
  type Facts,
  group,
  iso,
  micros,
  monthOf,
  recorded,
  sorted,
  starts,
  tally,
  weekOf,
  within,
} from './facts.js';

type Random = () => number;
const people = (items: Activity[]) => distinct(items.map((a) => a.member));
const ids = (items: { id: string }[]) => items.map((item) => item.id).sort();

export async function checkMembers(c: Comparison, ask: Ask, facts: Facts): Promise<void> {
  const from = weekOf(facts.now) - 77 * DAY;
  const { items, first } = await askAll(ask, 'search_members', 'members', {
    limit: 100,
    include: ['activity'],
  });
  c.same('members listed', [...facts.community].sort(), items.map((m) => m.memberId).sort());
  c.same('members total', facts.community.size, first.total);
  const byMember = group(facts.activity, (a) => a.member);
  for (const member of items) {
    const mine = (byMember.get(member.memberId) ?? []).filter((a) => !recorded(a.type));
    const recent = within(mine, from, from + 84 * DAY);
    const weeks = Array<number>(12).fill(0);
    for (const a of recent) {
      const week = Math.floor((a.at - from) / (7 * DAY));
      weeks[week] = (weeks[week] ?? 0) + 1;
    }
    c.same(
      `member ${member.memberId}`,
      [
        weeks,
        recent.length,
        iso(facts.firstSeen(member.memberId)),
        iso(facts.lastSeen(member.memberId)),
      ],
      [member.activity12w, member.activityCount, member.firstSeen, member.lastSeen],
    );
  }
  for (const id of [...facts.community].sort().slice(0, 12)) {
    const member = await ask('get_member', { id });
    const mine = byMember.get(id) ?? [];
    c.same(
      `member page ${id}`,
      [
        mine.filter((a) => !recorded(a.type)).length,
        mine.filter((a) => contributes(a.type)).length,
        facts.held(id).length,
      ],
      [member.activityCount, member.contributionCount, member.identityCount],
    );
  }
  const total = async (filters: Record<string, unknown>) =>
    (await ask('search_members', { limit: 1, filters })).total;
  for (const source of new Set(facts.accounts.map((account) => account.source)))
    c.same(
      `members on ${source}`,
      [...facts.community].filter((m) => facts.held(m).some((a) => a.source === source)).length,
      await total({ source }),
    );
  for (const days of [1, 7, 28, 30, 90]) {
    const since = dayOf(facts.now) - days * DAY;
    c.same(
      `members who contributed in ${days} days`,
      people(facts.ours.filter((a) => a.at >= since && starts(a.type))),
      await total({ contributed_since: iso(since) }),
    );
    c.same(
      `members seen in ${days} days`,
      [...facts.community].filter((m) => facts.lastSeen(m) >= since).length,
      await total({ seen_since: iso(since) }),
    );
  }
  for (const sort of ['last_seen', 'most_active', 'name', 'first_seen', 'impact']) {
    const page = await askAll(ask, 'search_members', 'members', {
      sort,
      limit: 9,
      filters: { team: 'all' },
    });
    c.same(
      `every member once, by ${sort}`,
      [...facts.active].sort(),
      page.items.map((m) => m.memberId).sort(),
    );
  }
}

const githubThread = (thread: string) => /^github:.*\/.*#/.test(thread);
const spelling = (thread: string) => (githubThread(thread) ? thread.toLowerCase() : thread);
/** A row that opens its thread by nature, so it never answers one. */
function opens(a: Activity): boolean {
  if (a.thread === null) return false;
  if (a.source === 'github')
    return githubThread(a.thread) && ['issue', 'pr', 'discussion'].includes(a.type);
  return (
    a.source === 'discord' &&
    (a.type === 'thread_created' ||
      (a.type === 'message' && a.externalId === `message:${a.thread.slice(15)}`))
  );
}

export async function checkActivity(
  c: Comparison,
  ask: Ask,
  facts: Facts,
  random: Random,
  { samples, places }: { samples: number; places: Map<string, string> },
): Promise<void> {
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)] as T;
  const settings = await ask('get_workspace_settings');
  const patience = (settings.replySlaHours ?? 24) * 3_600_000_000;
  const opening = new Map<string, string>();
  const titles = new Map<string, string>();
  for (const a of facts.activity) {
    if (starts(a.type) && !opening.has(a.member)) opening.set(a.member, a.id);
    const thread = `${a.connection} ${a.thread}`;
    const isRoot = !a.thread?.startsWith('slack:') || a.externalId === `msg:${a.thread.slice(6)}`;
    if (a.thread && isRoot && !titles.has(thread)) titles.set(thread, a.title ?? '');
  }
  const threadKey = (a: Activity) => `${places.get(a.connection)} ${spelling(a.thread ?? '')}`;
  const posts = group(
    [...facts.stored]
      .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
      .filter((a) => a.thread !== null && converses(a.type)),
    threadKey,
  );
  const needsReply = (a: Activity) => {
    if (!facts.community.has(a.member) || a.thread === null || a.ref === null) return false;
    if (!QUESTION_EVENT_TYPES.has(a.type) || a.at >= facts.now - patience) return false;
    const [question, ...later] = posts.get(threadKey(a)) ?? [];
    // The question itself, when a second connection stored it too, does not answer it.
    const copy = (b: Activity) => b.type === a.type && b.externalId === a.externalId;
    return question?.id === a.id && !later.some((b) => b.at <= facts.now && !opens(b) && !copy(b));
  };
  const types = [...new Set(facts.activity.map((a) => a.type))];
  const sources = [...new Set(facts.activity.map((a) => a.source))];
  const companies = [...new Set(facts.employers.map((employer) => employer.key))];

  for (let n = 0; n < samples; n++) {
    const filters: Record<string, unknown> = {};
    const more: Record<string, unknown> = {};
    const tests: ((a: Activity) => boolean)[] = [];
    const sometimes = (chance: number, add: () => void) => {
      if (random() < chance) add();
    };
    sometimes(0.3, () => {
      const source = pick(sources);
      filters.source = source;
      tests.push((a) => a.source === source);
    });
    sometimes(0.2, () => {
      const type = pick(types);
      filters.type = type;
      tests.push((a) => a.type === type);
    });
    sometimes(0.35, () => {
      const team = random() < 0.5;
      filters.team = team;
      tests.push((a) => (team ? facts.team : facts.community).has(a.member));
    });
    sometimes(0.25, () => {
      const wanted = random() < 0.7;
      filters.is_contribution = wanted;
      tests.push((a) => contributes(a.type) === wanted);
    });
    sometimes(0.25, () => {
      filters.initiated_by_member = true;
      tests.push((a) => starts(a.type));
    });
    sometimes(0.2, () => {
      if (companies.length === 0) return;
      const key = pick(companies);
      const staff = new Set(facts.employers.filter((e) => e.key === key).map((e) => e.member));
      filters.organisation = key;
      tests.push((a) => staff.has(a.member));
    });
    sometimes(0.2, () => {
      const title = pick(['T a1', '9', 't A3']);
      filters.title = title;
      tests.push((a) => {
        const own = a.title?.trim() || titles.get(`${a.connection} ${a.thread}`) || '';
        return own.toLowerCase().includes(title.toLowerCase());
      });
    });
    sometimes(0.2, () => {
      filters.first_contribution = true;
      tests.push((a) => facts.community.has(a.member) && opening.get(a.member) === a.id);
    });
    sometimes(0.2, () => {
      filters.needs_reply = true;
      tests.push(needsReply);
    });
    sometimes(0.2, () => {
      const member = pick(facts.activity).member;
      more.member_id = member;
      tests.push((a) => a.member === member);
    });
    const span = [pick(facts.activity).at, dayOf(facts.now), monthOf(facts.now)].map(
      (at) => micros(iso(at)), // The tool takes milliseconds.
    );
    const [since, until] = [pick(span), pick(span)];
    sometimes(0.35, () => {
      more.since = iso(since);
      tests.push((a) => a.at >= since);
    });
    if (random() < 0.35 && (more.since === undefined || until > since)) {
      more.until = iso(until);
      tests.push((a) => a.at < until);
    }

    const wanted = facts.activity.filter((a) => tests.every((test) => test(a)));
    const what = JSON.stringify({ ...more, filters });
    const exported = await askExport(ask, 'export_activity', { filters, ...more });
    c.same(`activity export ${what}`, ids(wanted), ids(exported.events));
    const sort = random() < 0.4 ? 'oldest' : 'newest';
    const { items, first } = await askAll(ask, 'list_activity', 'events', {
      filters,
      ...more,
      sort,
      limit: pick([25, 50, 100]),
      include: ['totals'],
    });
    c.same(`activity ${what}`, ids(wanted), ids(items));
    const times = items.map((event) => micros(event.occurredAt));
    const ordered = [...times].sort((a, b) => (sort === 'oldest' ? a - b : b - a));
    c.same(`activity order ${what}`, ordered, times);
    c.same(
      `activity totals ${what}`,
      [
        wanted.length,
        wanted.filter((a) => a.at >= facts.now - 28 * DAY && a.at <= facts.now).length,
      ],
      [first.total, first.last28Days],
    );
  }
}

export async function checkThreads(c: Comparison, ask: Ask, facts: Facts): Promise<void> {
  const since = dayOf(facts.now) - 28 * DAY;
  const views: [string, Record<string, unknown>, (a: Activity) => boolean][] = [
    ['community', {}, (a) => facts.community.has(a.member)],
    ['team', { filters: { team: true } }, (a) => facts.team.has(a.member)],
    ['28 days', { since: iso(since) }, (a) => facts.community.has(a.member) && a.at >= since],
  ];
  const key = (a: Activity) => `${a.connection} ${spelling(a.thread ?? '')}`;
  const talk = (a: Activity) => a.thread !== null && !recorded(a.type) && converses(a.type);
  const roots = new Map<string, string>();
  for (const a of [...facts.stored].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1)))
    if (talk(a) && !roots.has(key(a))) roots.set(key(a), a.id);
  for (const [name, args, keep] of views) {
    const threads = group(
      facts.activity.filter((a) => talk(a) && keep(a)),
      key,
    );
    const { items } = await askAll(ask, 'list_busy_threads', 'threads', { ...args, limit: 50 });
    c.same(
      `busy threads, ${name}`,
      [...threads]
        .map(([thread, found]) => [
          thread,
          found.filter((a) => a.id !== roots.get(thread) && !opens(a)).length,
          people(found),
          Math.max(...found.map((a) => a.at)),
        ])
        .sort(),
      items
        .map((t) => [
          `${t.connectionId} ${spelling(t.threadRef)}`,
          t.replies,
          t.participants,
          micros(t.lastActivityAt),
        ])
        .sort(),
    );
  }
}

function engagement(active: number, before: number, members: number): string {
  if (active < Math.max(2, Math.ceil(members / 10))) return 'quiet';
  if (active - before >= 2 && active >= 1.25 * before) return 'warming';
  if (before - active >= 2 && active <= 0.8 * before) return 'cooling';
  return 'active';
}

export async function checkOrganisations(c: Comparison, ask: Ask, facts: Facts): Promise<void> {
  const staffed = group(facts.employers, (employer) => employer.id);
  for (const team of [false, true])
    for (const min_members of [1, 2]) {
      const { now } = facts;
      const counted = team ? facts.active : facts.community;
      const expected = [...staffed].flatMap(([id, all]) => {
        const staff = new Set(all.map((e) => e.member).filter((m) => counted.has(m)));
        if (staff.size < min_members) return [];
        const acts = facts.activity.filter((a) => staff.has(a.member) && a.at <= now);
        const active = (from: number, to: number) =>
          people(acts.filter((a) => contributes(a.type) && a.at >= from && a.at <= to));
        const seen = [...staff].map(facts.firstSeen);
        const quarter = active(now - 90 * DAY, now);
        const before = active(now - 180 * DAY, now - 90 * DAY);
        return [
          {
            id,
            members: staff.size,
            joined: seen.filter((at) => at >= now - 84 * DAY && at <= now).length,
            activity: acts.filter((a) => !recorded(a.type) && a.at >= now - 90 * DAY).length,
            quarter,
            before,
            engagement: engagement(quarter, before, staff.size),
            sources: sorted(
              tally(
                [...staff].flatMap((m) => [...new Set(facts.held(m).map((a) => a.source))]),
                (source) => source,
              ),
            ),
            first: Math.floor(Math.min(...seen) / 1000),
          },
        ];
      });
      const name = `with ${min_members}+ members${team ? ', team included' : ''}`;
      const filters = { team, min_members };
      for (const sort of ['members', 'growth', 'activity', 'name', 'impact', 'warming']) {
        const { items, first } = await askAll(ask, 'list_organisations', 'organisations', {
          sort,
          limit: 3,
          filters,
        });
        c.same(`organisations by ${sort}, ${name}`, ids(expected), ids(items));
        if (sort !== 'members') continue;
        const month = monthOf(now) / 1000;
        c.same(
          `organisation totals, ${name}`,
          [
            expected.length,
            expected.filter((o) => o.first >= month && o.first <= now / 1000).length,
            expected.filter((o) => o.engagement === 'warming').length,
          ],
          [first.total, first.newThisMonth, first.warmingCount],
        );
        c.same(
          `organisation facts, ${name}`,
          expected.map((o) => Object.values(o)).sort(),
          items
            .map((o) => [
              o.id,
              o.members,
              o.growth12w,
              o.activity90d,
              o.activeMembers90d,
              o.activeMembersPrev90d,
              o.engagement,
              sorted(o.sources),
              Date.parse(o.firstSeen),
            ])
            .sort(),
        );
      }
      const exported = await askExport(ask, 'export_organisations', { filter: { filters } });
      const list: Answer[] = Array.isArray(exported) ? exported : exported.organisations;
      c.same(
        `organisation export, ${name}`,
        expected.map((o) => [o.id, o.members, o.engagement]).sort(),
        list.map((o) => [o.id, o.members, o.engagement]).sort(),
      );
    }
}
