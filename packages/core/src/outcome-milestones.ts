import { z } from 'zod';
import { MILESTONE_ACTIVITY } from './milestones.js';

const byType = {
  ...MILESTONE_ACTIVITY,
  'tightknit.event_registered': 'event_registered',
  'tightknit.event_unregistered': 'event_unregistered',
  'tightknit.award_given': 'award_given',
  'tightknit.milestone_completed': 'milestone_completed',
  'tightknit.journey_completed': 'journey_completed',
  'circle.event_attended': 'event_attended',
  'circle.quiz_passed': 'quiz_passed',
  'circle.quiz_failed': 'quiz_taken',
  'circle.quiz_taken': 'quiz_taken',
} as const;

export type OutcomeMilestone = (typeof byType)[keyof typeof byType];
const kinds = [...new Set(Object.values(byType))];
export const outcomeMilestone = z.enum(kinds);

// A pass is also an attempt. A failed or ungraded attempt is only an attempt.
export const OUTCOME_MILESTONES = Object.fromEntries(
  kinds.map((kind) => [
    kind,
    Object.entries(byType)
      .filter(([, value]) => value === kind || (kind === 'quiz_taken' && value === 'quiz_passed'))
      .map(([type]) => type),
  ]),
) as Record<OutcomeMilestone, string[]>;
