/** Home, Pulse, the weekly digest and every metric the reports are drawn from. */
import {
  type Activity,
  type Ask,
  type Comparison,
  contributes,
  converses,
  DAY,
  day,
  dayOf,
  distinct,
  type Facts,
  group,
  iso,
  median,
  micros,
  monthOf,
  nextMonth,
  recorded,
  sorted,
  starts,
  tally,
  weekOf,
  within,
} from './facts.js';

type Grain = 'day' | 'week' | 'month';
const bucketOf = { day: dayOf, week: weekOf, month: monthOf };
const members = (items: Activity[]) => distinct(items.map((a) => a.member));

function buckets(grain: Grain, from: number, to: number): number[] {
  const starts: number[] = [];
  let at = bucketOf[grain](from);
  while (at < to) {
    starts.push(at);
    at = grain === 'month' ? nextMonth(at) : at + (grain === 'week' ? 7 * DAY : DAY);
  }
  return starts;
}

/** Threads a community member opened in the period, and the team's first answer inside it. */
function threadReplies(facts: Facts, from: number, to: number) {
  const threads = group(
    facts.activity.filter((a) => a.thread !== null && converses(a.type)),
    (a) => `${a.connection} ${a.thread}`,
  );
  return [...threads.values()].flatMap((posts) => {
    const opened = posts.find((a) => facts.community.has(a.member));
    if (!opened || opened.at < from || opened.at >= to) return [];
    const answer = posts.find(
      (a) =>
        facts.answering.has(a.member) &&
        a.type !== 'thread_created' &&
        a.at > opened.at &&
        a.at < to,
    );
    return [{ at: opened.at, seconds: answer ? (answer.at - opened.at) / 1e6 : null }];
  });
}
const answered = (threads: { seconds: number | null }[]) =>
  threads.flatMap((thread) => (thread.seconds === null ? [] : [thread.seconds]));

export async function checkHome(c: Comparison, ask: Ask, facts: Facts): Promise<void> {
  const stats = await ask('workspace_stats');
  const sources = (member: string) => new Set(facts.held(member).map((account) => account.source));
  c.same('members', facts.active.size, stats.members.active);
  c.same('community members', facts.community.size, stats.members.community);
  c.same(
    'members with several accounts',
    [...facts.active].filter((member) => facts.held(member).length > 1).length,
    stats.members.multiIdentity,
  );
  c.same('activity', facts.activity.length, stats.activityEvents);
  const held = facts.accounts.filter((account) => facts.active.has(account.member));
  c.same(
    'accounts by source',
    sorted(tally(held, (account) => account.source)),
    sorted(stats.identities.bySource),
  );
  c.same('accounts', held.length, stats.identities.accounts);
  c.same('accounts, with those of added facts', held.length, stats.identities.total);
  c.same(
    'members by source',
    sorted(
      tally(
        [...facts.community].flatMap((member) => [...sources(member)]),
        (source) => source,
      ),
    ),
    sorted(stats.members.bySource),
  );

  for (const source of [undefined, ...new Set(facts.accounts.map((account) => account.source))]) {
    const { pulse } = await ask('workspace_stats', { pulse: true, ...(source ? { source } : {}) });
    const name = `Pulse for ${source ?? 'every source'}`;
    const asOf = micros(pulse.asOf);
    const live = facts.ours.filter(
      (a) => !recorded(a.type) && (source === undefined || a.source === source),
    );
    const fiftieth = live.filter((a) => a.at <= asOf && a.at >= asOf - 28 * DAY).at(-50);
    const minutes = fiftieth ? (asOf - fiftieth.at) / 60e6 : Number.POSITIVE_INFINITY;
    const window = [30, 120, 360, 1440, 10080, 40320].find((size) => minutes <= size) ?? 40320;
    const from = asOf - window * 60e6;
    const current = live.filter((a) => a.at >= from && a.at <= asOf);
    const bars = Array<number>(30).fill(0);
    for (const a of current) {
      const bar = Math.min(29, Math.floor((a.at - from) / (window * 2e6)));
      bars[bar] = (bars[bar] ?? 0) + 1;
    }
    c.same(`${name}: window`, window, pulse.windowMinutes);
    c.same(
      `${name}: events, people, events before`,
      [current.length, members(current), within(live, from - window * 60e6, from).length],
      [pulse.events, pulse.activeMembers, pulse.previousEvents],
    );
    c.same(`${name}: bars`, bars, pulse.histogram);
    c.same(
      `${name}: by source`,
      sorted(tally(current, (a) => a.source)),
      sorted(
        Object.fromEntries(
          pulse.sources.map((s: { source: string; events: number }) => [s.source, s.events]),
        ),
      ),
    );
    c.same(
      `${name}: latest`,
      current
        .slice(-6)
        .reverse()
        .map((a) => Math.floor(a.at / 1000)),
      pulse.recentEvents.map((e: { occurredAt: string }) => Date.parse(e.occurredAt)),
    );
  }
}

export async function checkDigest(c: Comparison, ask: Ask, facts: Facts): Promise<void> {
  const quarterOf = (at: number) => {
    const d = new Date(at / 1000);
    return Date.UTC(d.getUTCFullYear(), Math.floor(d.getUTCMonth() / 3) * 3, 1) * 1000;
  };
  const periods = {
    week: { end: weekOf(facts.now), before: (at: number) => at - 7 * DAY },
    '28d': { end: dayOf(facts.now), before: (at: number) => at - 28 * DAY },
    quarter: { end: quarterOf(facts.now), before: (at: number) => quarterOf(at - DAY) },
  };
  const opening = new Map<string, number>();
  for (const a of facts.activity)
    if (starts(a.type) && !opening.has(a.member)) opening.set(a.member, a.at);

  for (const [period, { end, before }] of Object.entries(periods)) {
    const digest = await ask('get_digest', { period, sections: ['kpis'] });
    const { kpis } = digest;
    const start = before(end);
    const previous = before(start);
    c.same(`digest ${period}: period`, [previous, start, end].map(iso), [
      digest.previous.start,
      digest.period.start,
      digest.period.end,
    ]);
    for (const [side, from, to] of [
      ['value', start, end],
      ['previous', previous, start],
    ] as const) {
      const contributions = within(facts.ours, from, to).filter((a) => contributes(a.type));
      const people = [...new Set(contributions.map((a) => a.member))];
      const newcomers = people.filter((member) => {
        const at = opening.get(member);
        return at !== undefined && at >= from && at < to;
      }).length;
      c.same(
        `digest ${period}: active, new, returning, contributions (${side})`,
        [people.length, newcomers, people.length - newcomers, contributions.length],
        [
          kpis.active_members[side],
          kpis.new_members[side],
          kpis.returning_members[side],
          kpis.contributions[side],
        ],
      );
    }
    const threads = threadReplies(facts, start, end);
    const reply = kpis.median_first_reply;
    c.same(
      `digest ${period}: threads and answers`,
      [threads.length, answered(threads).length],
      [reply.known_threads, reply.answered_threads],
    );
    c.near(`digest ${period}: reply time`, median(answered(threads)), reply.seconds);
    c.near(
      `digest ${period}: reply time before`,
      median(answered(threadReplies(facts, previous, start))),
      reply.previous_seconds,
    );
    c.same(`digest ${period}: team left out`, facts.team.size, digest.team_excluded);
  }
}

export async function checkMetrics(c: Comparison, ask: Ask, facts: Facts): Promise<void> {
  const today = dayOf(facts.now);
  const periods: [number, number][] = [
    [today - 90 * DAY, today],
    [today - 7 * DAY, today],
    [monthOf(today), today + DAY],
    [monthOf(monthOf(today) - DAY), monthOf(today)],
    [today - 33 * DAY, today - 3 * DAY],
  ];
  for (const [from, to] of periods)
    for (const team of [false, true]) {
      const name = `${day(from)} to ${day(to)}${team ? ' with the team' : ''}`;
      const metric = async (metricName: string, more: Record<string, unknown> = {}) =>
        (
          await ask('get_metric', {
            name: metricName,
            period: { start: day(from), end: day(to) },
            team,
            ...more,
          })
        ).rows;
      const everybody = team ? facts.active : facts.community;
      const all = (team ? facts.activity : facts.ours).filter((a) => contributes(a.type));
      const items = within(all, from, to);
      const people = [...new Set(items.map((a) => a.member))];
      const split = (some: string[], since: number) => {
        const fresh = some.filter((member) => facts.firstSeen(member) >= since).length;
        return { new: fresh, returning: some.length - fresh };
      };
      const sources = [...new Set(items.map((a) => a.source))].sort();
      const inBucket = <T extends { at: number }>(list: T[], grain: Grain, at: number) =>
        list.filter((item) => bucketOf[grain](item.at) === at);

      c.same(`active members, ${name}`, people.length, (await metric('active_members'))[0].members);
      c.same(
        `new and returning, ${name}`,
        Object.entries(split(people, from)).filter(([, n]) => n > 0),
        (await metric('new_members')).map((r: { kind: string; members: number }) => [
          r.kind,
          r.members,
        ]),
      );
      c.same(
        `members by source, ${name}`,
        sources.map((source) => [source, members(items.filter((a) => a.source === source))]),
        (await metric('source_mix')).map((r: { source: string; members: number }) => [
          r.source,
          r.members,
        ]),
      );
      c.same(
        `contributions by source, ${name}`,
        sorted(tally(items, (a) => a.source)),
        (await metric('activity_by_source')).map((r: { source: string; contributions: number }) => [
          r.source,
          r.contributions,
        ]),
      );
      const perMember = [...group(items, (a) => a.member).values()];
      c.same(
        `contributor funnel, ${name}`,
        [
          perMember.length,
          perMember.filter((mine) => mine.length > 1).length,
          perMember.filter((mine) => distinct(mine.map((a) => weekOf(a.at))) >= 3).length,
        ],
        (await metric('contributor_funnel')).map((r: { members: number }) => r.members),
      );
      const gap = from - (to - from);
      const earlier = new Set(all.filter((a) => a.at < gap).map((a) => a.member));
      const recently = new Set(within(all, gap, from).map((a) => a.member));
      c.same(
        `reactivated, ${name}`,
        people.filter((member) => earlier.has(member) && !recently.has(member)).length,
        (await metric('reactivation'))[0].members,
      );
      const threads = threadReplies(facts, from, to);
      if (!team) {
        const [row] = await metric('responsiveness');
        c.same(
          `threads and answers, ${name}`,
          [threads.length, answered(threads).length],
          [row.known_threads, row.answered_threads],
        );
        c.near(`reply time, ${name}`, median(answered(threads)), row.median_seconds);
      }

      for (const grain of ['day', 'week', 'month'] as const) {
        if (grain === 'day' && to - from > 40 * DAY) continue;
        const spans = buckets(grain, from, to);
        c.same(
          `active members by ${grain}, ${name}`,
          spans.map((at) => [day(at), members(inBucket(items, grain, at))]),
          (await metric('active_members', { grain })).map(
            (r: { period: string; members: number }) => [r.period, r.members],
          ),
        );
        c.same(
          `new and returning by ${grain}, ${name}`,
          spans.flatMap((at) => {
            const here = [...new Set(inBucket(items, grain, at).map((a) => a.member))];
            return Object.entries(split(here, Math.max(at, from))).map(([kind, n]) => [
              day(at),
              kind,
              n,
            ]);
          }),
          (await metric('new_members', { grain })).map(
            (r: { period: string; kind: string; members: number }) => [r.period, r.kind, r.members],
          ),
        );
        c.same(
          `contributions by source and ${grain}, ${name}`,
          spans.flatMap((at) =>
            sources.map((source) => [
              day(at),
              source,
              inBucket(items, grain, at).filter((a) => a.source === source).length,
            ]),
          ),
          (await metric('activity_by_source', { grain })).map(
            (r: { period: string; source: string; contributions: number }) => [
              r.period,
              r.source,
              r.contributions,
            ],
          ),
        );
        if (team) continue;
        c.same(
          `threads and reply time by ${grain}, ${name}`,
          spans.map((at) => {
            const here = inBucket(threads, grain, at);
            const middle = median(answered(here));
            return [
              day(at),
              here.length,
              answered(here).length,
              middle === null ? null : Math.round(middle),
            ];
          }),
          (await metric('responsiveness', { grain })).map(
            (r: {
              period: string;
              known_threads: number;
              answered_threads: number;
              median_seconds: number | null;
            }) => [
              r.period,
              r.known_threads,
              r.answered_threads,
              r.median_seconds === null ? null : Math.round(r.median_seconds),
            ],
          ),
        );
      }

      for (const cohort_range of ['window', 'all']) {
        const expected = buckets('month', from, to)
          .filter((month) => month <= facts.now)
          .flatMap((month) => {
            const here = new Set(within(items, month, nextMonth(month)).map((a) => a.member));
            const cohorts = group(
              [...everybody].filter((member) => {
                const seen = facts.firstSeen(member);
                return seen < nextMonth(month) && (cohort_range === 'all' || seen >= monthOf(from));
              }),
              (member) => day(monthOf(facts.firstSeen(member))),
            );
            return [...cohorts].map(([cohort, joined]) => [
              cohort,
              day(month),
              joined.length,
              joined.filter((member) => here.has(member)).length,
            ]);
          })
          .sort((a, b) => (`${a[0]}${a[1]}` < `${b[0]}${b[1]}` ? -1 : 1));
        c.same(
          `retention (${cohort_range}), ${name}`,
          expected,
          (await metric('retention', { cohort_range })).map(
            (r: {
              cohort: string;
              month: string;
              cohort_members: number;
              active_members: number;
            }) => [r.cohort, r.month, r.cohort_members, r.active_members],
          ),
        );
      }
    }
}
