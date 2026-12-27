import { expect, it } from 'vitest';
import { MILESTONE_ACTIVITY, OUTCOME_MILESTONES, outcomeMilestone } from '../src/index.js';

it('maps milestone kinds to unique stored types, including every quiz attempt', () => {
  expect(OUTCOME_MILESTONES).toBeDefined();
  for (const [type, kind] of Object.entries(MILESTONE_ACTIVITY))
    if (!type.startsWith('circle.quiz_'))
      expect(OUTCOME_MILESTONES[outcomeMilestone.parse(kind)]).toContain(type);
  for (const kind of outcomeMilestone.options) {
    const types = OUTCOME_MILESTONES[kind];
    expect([...new Set(types)]).toEqual(types);
  }
  expect([...OUTCOME_MILESTONES.quiz_taken].sort()).toEqual([
    'circle.quiz_failed',
    'circle.quiz_passed',
    'circle.quiz_taken',
  ]);
  expect(OUTCOME_MILESTONES.quiz_passed).toEqual(['circle.quiz_passed']);
  expect(outcomeMilestone.safeParse('quiz_failed').success).toBe(false);
  for (const kind of [
    'award_given',
    'event_registered',
    'event_unregistered',
    'milestone_completed',
    'journey_completed',
  ] as const)
    expect(OUTCOME_MILESTONES[kind]).toContain(`tightknit.${kind}`);
  expect(OUTCOME_MILESTONES.event_attended).toContain('circle.event_attended');
});
