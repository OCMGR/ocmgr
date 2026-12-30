import { expect, it } from 'vitest';
import { forecastGroups, outcomeClashes } from '../src/outcome-groups.js';
import { outcomeDefinition } from '../src/outcomes.js';

it('uses a conservative sample when there is too little history', () => {
  const q = { eligible: 120, measured: 0, met: 0, days: 60 };
  const forecast = forecastGroups(q, 2, 720);
  expect(forecast.sizes.find((s) => s.change === 40)).toEqual({
    change: 40,
    people: 48,
    joinDays: 24,
    days: 54,
  });
  for (const met of [0, 30, 50, 70, 100]) {
    const known = forecastGroups({ ...q, measured: 100, met }, 2, 720);
    for (const size of known.sizes)
      expect(forecast.sizes.find((s) => s.change === size.change)?.people).toBeGreaterThanOrEqual(
        size.people,
      );
  }
});

it('rounds forecasts only after scaling the counts to the target period', () => {
  const history = { measured: 16, met: 9, days: 60 };
  expect(forecastGroups({ ...history, eligible: 3965 }, 2, 24).monthly).toBe(1983);
  const forecast = forecastGroups({ ...history, eligible: 42 }, 2, 24);
  expect(forecast.sizes.find((s) => s.change === 15)).toEqual({
    change: 15,
    people: 322,
    joinDays: 460,
    days: 461,
  });
});

it('includes a requested custom change once and keeps large changes finite', () => {
  const q = { eligible: 120, measured: 100, met: 50, days: 60 };
  for (let change = 1; change <= 90; change++) {
    const forecast = forecastGroups(q, 3, 720, change);
    const selected = forecast.sizes.filter((s) => s.change === change);
    expect(selected).toHaveLength(1);
    const people = selected[0]?.people ?? 0;
    expect(people).toBeGreaterThanOrEqual(30);
    expect(people % 3).toBe(0);
  }
});

const old = {
  start: 'first',
  goal: 'contribution',
  manual: false,
  hours: 24,
  audience: [],
  match: 'all',
  action: 'welcome',
  once: true,
};
const start = {
  start: 'milestone',
  startMilestone: 'milestone_completed',
  startJourney: 'one',
  startStep: 'a',
};
const goal = {
  goal: 'milestone',
  goalMilestone: 'milestone_completed',
  goalJourney: 'one',
  goalStep: 'a',
};
it('accepts distinct milestones and leaves old definitions unchanged', () => {
  expect(JSON.stringify(outcomeDefinition.parse(old))).toBe(JSON.stringify(old));
  for (const change of [
    { source: 'generic' },
    { goalJourney: 'two' },
    { goalStep: 'b' },
    { goalMilestone: 'journey_completed', goalStep: undefined },
  ]) {
    expect(
      outcomeDefinition.safeParse({
        ...old,
        ...start,
        ...goal,
        ...change,
        groups: [{}, { workflow: 'cr_hi' }],
      }).success,
    ).toBe(true);
  }
});
it.each([
  { start: 'milestone' },
  { goal: 'milestone' },
  { startMilestone: 'award_given' },
  { goalMilestone: 'award_given' },
  { startJourney: 'one' },
  { goalStep: 'a' },
  { ...start, startJourney: undefined },
  { ...goal, goalJourney: undefined },
  { ...start, startMilestone: 'journey_completed' },
  { ...goal, goalMilestone: 'journey_completed' },
  { ...start, startMilestone: 'event_registered', startStep: undefined },
  { ...goal, goalMilestone: 'quiz_passed', goalStep: undefined },
  { ...start, ...goal },
])('refuses an invalid milestone definition %j', (change) => {
  expect(outcomeDefinition.safeParse({ ...old, ...change }).success).toBe(false);
});
it('warns only about routines that could match the milestone', () => {
  const d = {
    start: 'milestone',
    startMilestone: 'quiz_taken' as const,
    groups: [{ workflow: 'cr_hi' }],
  };
  const clashes = (activity_type: string) =>
    outcomeClashes(d, [
      {
        id: 'cr_hi',
        provider: 'claude',
        name: 'Hello',
        topics: ['activity.created'],
        filters: { 'activity.created': { activity_type } },
      },
    ]);
  expect(clashes('post')).toEqual([]);
  expect(clashes('circle.quiz_failed')).toHaveLength(1);
});
