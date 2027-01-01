/** Random segment filters, each worked out person by person and compared. */
import {
  type Activity,
  type Ask,
  askExport,
  type Comparison,
  contributes,
  DAY,
  dayOf,
  type Facts,
  group,
  iso,
  micros,
  monthOf,
  recorded,
  starts,
  weekOf,
} from './facts.js';

type Test = (member: string) => boolean;
type Filter = Record<string, unknown>;
type Leaf = [Filter, Test];

const NUMBERS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between'];
const DATES = [
  'before',
  'after',
  'within_last',
  'not_within_last',
  'within_next',
  'is_empty',
  'is_not_empty',
];

function compareNumber(value: number, op: string, wanted: number | number[]): boolean {
  if (Array.isArray(wanted)) return value >= Math.min(...wanted) && value <= Math.max(...wanted);
  if (op === 'eq') return value === wanted;
  if (op === 'ne') return value !== wanted;
  if (op === 'gt') return value > wanted;
  if (op === 'gte') return value >= wanted;
  if (op === 'lt') return value < wanted;
  return value <= wanted;
}

export async function checkSegments(
  c: Comparison,
  ask: Ask,
  facts: Facts,
  random: () => number,
  samples: number,
): Promise<void> {
  const { now } = facts;
  const below = (n: number) => Math.floor(random() * n);
  const pick = <T>(items: readonly T[]) => items[below(items.length)] as T;
  const some = <T>(items: readonly T[]) => [
    ...new Set(Array.from({ length: 1 + below(3) }, () => pick(items))),
  ];
  const activityOf = group(facts.activity, (a) => a.member);
  const employersOf = group(facts.employers, (employer) => employer.member);
  const headcount = new Map<string, number>();
  for (const { id, member } of facts.employers)
    if (facts.community.has(member)) headcount.set(id, (headcount.get(id) ?? 0) + 1);
  const tagsOf = group(facts.tags, (tag) => tag.member);
  const tagNames = [...new Set(facts.tags.map((tag) => tag.name))];
  const sources = [...new Set(facts.accounts.map((account) => account.source))];
  const types = [...new Set(facts.activity.map((a) => a.type))];

  const numbers = (max: number) => {
    const op = pick(NUMBERS);
    const value = op === 'between' ? [below(max), below(max)] : below(max);
    return { op, value, test: (actual: number) => compareNumber(actual, op, value) };
  };
  const dates = (ops = DATES) => {
    const op = pick(ops);
    if (op.startsWith('is_'))
      return { op, test: (at: number | undefined) => (at === undefined) === (op === 'is_empty') };
    if (op.startsWith('within') || op.startsWith('not')) {
      const days = pick([1, 7, 28, 30, 84, 90, 365]);
      const near = (at: number) =>
        op === 'within_next'
          ? at >= now && at <= now + days * DAY
          : at >= now - days * DAY && at <= now;
      return {
        op,
        value: { days },
        test: (at: number | undefined) =>
          at !== undefined && near(at) === (op !== 'not_within_last'),
      };
    }
    const start = pick([dayOf(now), weekOf(now), monthOf(now), pick(facts.activity).at]);
    const value = iso(start - pick([0, 0, 1, 7, 28, 90]) * DAY);
    const limit = micros(value);
    return {
      op,
      value,
      test: (at: number | undefined) =>
        at !== undefined && (op === 'before' ? at < limit : at >= limit),
    };
  };
  /** The `where` of an activity condition, and the rows it selects. */
  const where = (): [Filter, (a: Activity) => boolean] => {
    const filter: Filter = {};
    const tests: ((a: Activity) => boolean)[] = [];
    if (random() < 0.3) {
      const source = pick(sources);
      filter.source = source;
      tests.push((a) => a.source === source);
    }
    if (random() < 0.35) {
      const chosen = some(types);
      filter.types = chosen.map((type) => (random() < 0.3 ? type.toUpperCase() : type));
      const wanted = new Set(chosen.map((type) => type.toLowerCase()));
      tests.push((a) => wanted.has(a.type.toLowerCase()));
    }
    if (random() < 0.25) {
      const wanted = random() < 0.7;
      filter.is_contribution = wanted;
      tests.push((a) => contributes(a.type) === wanted);
    }
    if (random() < 0.25) {
      const wanted = random() < 0.7;
      filter.initiated_by_member = wanted;
      tests.push((a) => starts(a.type) === wanted);
    }
    // A milestone counts only when the filter asks for it by one of these.
    if (!['types', 'is_contribution', 'initiated_by_member'].some((key) => key in filter))
      tests.push((a) => !recorded(a.type));
    if (random() < 0.4 || Object.keys(filter).length === 0) {
      const days = pick([1, 7, 28, 30, 84, 90, 400]);
      filter.within_last_days = days;
      tests.push((a) => a.at >= now - days * DAY && a.at <= now);
    }
    return [filter, (a) => tests.every((test) => test(a))];
  };
  const chosen = (member: string, test: (a: Activity) => boolean) =>
    (activityOf.get(member) ?? []).filter(test);

  const leaves: (() => Leaf)[] = [
    () => {
      const value = some(sources);
      const op = pick(['any_of', 'none_of']);
      return [
        { field: 'contact.sources', op, value },
        (m) => facts.held(m).some((a) => value.includes(a.source)) === (op === 'any_of'),
      ];
    },
    () => {
      const { test, ...rest } = numbers(6);
      return [{ field: 'contact.identity_count', ...rest }, (m) => test(facts.held(m).length)];
    },
    () => {
      const { test, ...rest } = dates();
      return [{ field: 'contact.first_seen', ...rest }, (m) => test(facts.firstSeen(m))];
    },
    () => {
      const { test, ...rest } = dates();
      return [{ field: 'contact.last_seen', ...rest }, (m) => test(facts.lastSeen(m))];
    },
    () => {
      const value = random() < 0.5;
      return [
        { field: 'contact.is_team', op: 'is', value },
        (m) => (value ? facts.team : facts.community).has(m),
      ];
    },
    () => {
      const value = some(tagNames);
      const op = pick(['any_of', 'none_of']);
      return [
        { field: 'contact.tags', op, value },
        (m) => (tagsOf.get(m) ?? []).some((t) => value.includes(t.name)) === (op === 'any_of'),
      ];
    },
    () => {
      const value = random() < 0.5;
      return [
        { field: 'contact.has_organisation', op: 'is', value },
        (m) => employersOf.has(m) === value,
      ];
    },
    () => {
      const { test, ...rest } = numbers(12);
      const [filter, matches] = where();
      return [
        { field: 'activity.count', ...rest, where: filter },
        (m) => test(chosen(m, matches).length),
      ];
    },
    () => {
      const { test, ...rest } = dates();
      const [filter, matches] = where();
      const first = random() < 0.5;
      return [
        { field: first ? 'activity.first_at' : 'activity.last_at', ...rest, where: filter },
        (m) => test(chosen(m, matches).at(first ? 0 : -1)?.at),
      ];
    },
    () => {
      const { test, op, value } = numbers(30);
      const size = (id: string) => headcount.get(id) ?? 0;
      return [
        { field: 'organisation.member_count', op, value },
        // "Is not 5" means that no company of theirs has 5, not that some other one exists.
        (m) =>
          op === 'ne'
            ? !(employersOf.get(m) ?? []).some((e) => size(e.id) === value)
            : (employersOf.get(m) ?? []).some((e) => test(size(e.id))),
      ];
    },
    () => {
      const { test, ...rest } = dates(['before', 'after']);
      return [
        { field: 'organisation.first_seen', ...rest },
        (m) => (employersOf.get(m) ?? []).some((e) => test(e.first)),
      ];
    },
  ];
  const tree = (depth: number): Leaf => {
    const shape = random();
    if (depth >= 3 || shape < 0.4) return pick(leaves)();
    if (shape < 0.55) {
      const [filter, test] = tree(depth + 1);
      return [{ not: filter }, (m) => !test(m)];
    }
    const branches = Array.from({ length: 1 + below(3) }, () => tree(depth + 1));
    const filters = branches.map(([filter]) => filter);
    return shape < 0.8
      ? [{ all: filters }, (m) => branches.every(([, test]) => test(m))]
      : [{ any: filters }, (m) => branches.some(([, test]) => test(m))];
  };

  for (let n = 0; n < samples; n++) {
    const [filter, test] = tree(1);
    const expected = [...facts.active].filter(test).sort();
    const what = JSON.stringify(filter);
    const community = await ask('preview_segment', { filter });
    const everybody = await ask('preview_segment', { filter, team: true });
    c.same(
      `segment ${what}`,
      [expected.filter((m) => facts.community.has(m)).length, expected.length],
      [community.count, everybody.count],
    );
    if (n % 3 !== 0) continue;
    const exported = await askExport(ask, 'export_members', { filter: { filter, team: 'all' } });
    c.same(
      `segment export ${what}`,
      expected,
      exported.members.map((m: { memberId: string }) => m.memberId).sort(),
    );
  }
}
