import { z } from 'zod';

/** Operator configuration only; never populated from a request or tenant row. */
export const JudgmentModel = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9.-]*$/);
export const JudgmentCapCalls = z.coerce.number().int().min(0).max(2_147_483_647);

/**
 * The instance's judgment configuration is wrong: an operator's mistake, not a
 * bug, so the CLI exits CONFIG (2) rather than INTERNAL (1). It names the
 * variable to fix and never the value it holds.
 */
export class JudgmentConfigError extends TypeError {
  constructor(
    message: string,
    readonly variable: 'TYPESAFE_API_KEY' | 'TYPESAFE_JUDGMENT_MODEL' | 'OCMGR_JUDGMENT_CAP_CALLS',
    readonly hint: string,
  ) {
    super(message);
    this.name = 'JudgmentConfigError';
  }
}

export function instanceJudgment(env: NodeJS.ProcessEnv = process.env): {
  apiKey: string | undefined;
  model: string;
  capCalls: number;
} {
  const apiKey = env.TYPESAFE_API_KEY || undefined;
  if (apiKey && env.OCMGR_JUDGMENT_FAKE === '1') {
    throw new JudgmentConfigError(
      'TYPESAFE_API_KEY and OCMGR_JUDGMENT_FAKE=1 cannot be combined.',
      'TYPESAFE_API_KEY',
      'Unset OCMGR_JUDGMENT_FAKE to use the instance key, or unset TYPESAFE_API_KEY to use the fake.',
    );
  }
  const model = JudgmentModel.safeParse(env.TYPESAFE_JUDGMENT_MODEL || 'jev-latest');
  // A blank value is unset, as an empty one is: `z.coerce.number` reads `' '`
  // as 0, which would switch judgment off with no error for a trailing space.
  const cap = JudgmentCapCalls.safeParse(env.OCMGR_JUDGMENT_CAP_CALLS?.trim() || '20000');
  // Never include supplied values (or Zod's input) in an error.
  if (!model.success)
    throw new JudgmentConfigError(
      'Invalid TYPESAFE_JUDGMENT_MODEL.',
      'TYPESAFE_JUDGMENT_MODEL',
      'Set TYPESAFE_JUDGMENT_MODEL to a model name such as jev-latest (lowercase letters, digits, dots and dashes), or unset it.',
    );
  if (!cap.success)
    throw new JudgmentConfigError(
      'Invalid OCMGR_JUDGMENT_CAP_CALLS.',
      'OCMGR_JUDGMENT_CAP_CALLS',
      'Set OCMGR_JUDGMENT_CAP_CALLS to a whole number of calls (0 sends nothing), or unset it for the default 20000.',
    );
  return { apiKey, model: model.data, capCalls: cap.data };
}
