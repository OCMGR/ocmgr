import { z } from 'zod';

/** A provider's latest observed quiz result, never a completion event or full history. */
export const QuizResultSnapshot = z.strictObject({
  externalId: z.string().min(1).max(512),
  courseId: z.string().min(1).max(128),
  quizId: z.string().min(1).max(128),
  attemptId: z.string().min(1).max(128),
  /** When the provider created this attempt; not a submitted/completed timestamp. */
  attemptCreatedAt: z.iso.datetime({ offset: true }),
  /** Null means the provider did not supply a recognised current result. */
  result: z.enum(['passed', 'failed']).nullable(),
  observedAt: z.iso.datetime({ offset: true }),
});
export type QuizResultSnapshot = z.infer<typeof QuizResultSnapshot>;

export const QuizResultView = QuizResultSnapshot.omit({ externalId: true });
export type QuizResultView = z.infer<typeof QuizResultView>;

export const QuizResultsView = z.strictObject({
  records: z.array(QuizResultView).max(100),
  hasMore: z.boolean(),
});
export type QuizResultsView = z.infer<typeof QuizResultsView>;
