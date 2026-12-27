import { expect, it } from 'vitest';
import { outcomeClashes } from '../src/outcome-groups.js';
import { outcomeDefinition } from '../src/outcomes.js';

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
