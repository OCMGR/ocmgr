import { z } from 'zod';

/** Shared by doctor and execution; invalid overrides fail closed. */
export const ExploreEnvironment = z.object({
  OCMGR_EXPLORE: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(['on', 'off', '1', '0', 'true', 'false', 'yes', 'no']))
    .optional(),
  OCMGR_EXPLORE_PROCESSES: z.coerce.number().int().min(1).max(8).default(2),
  OCMGR_EXPLORE_WORKSPACE_PROCESSES: z.coerce.number().int().min(1).max(2).default(1),
  OCMGR_EXPLORE_IN_FLIGHT: z.coerce.number().int().min(1).max(4).default(2),
  OCMGR_EXPLORE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(10).max(5000).default(2000),
});
export function exploreEnabled(): boolean {
  return ['on', '1', 'true', 'yes'].includes(
    (process.env.OCMGR_EXPLORE ?? 'on').trim().toLowerCase(),
  );
}
export const WORKSPACE_PROCESS_SHARE = 4;

export function exploreLimits() {
  const env = ExploreEnvironment.parse(process.env);
  return {
    processes: env.OCMGR_EXPLORE_PROCESSES,
    workspaceProcesses: Math.min(
      env.OCMGR_EXPLORE_WORKSPACE_PROCESSES,
      Math.max(1, Math.ceil(env.OCMGR_EXPLORE_PROCESSES / WORKSPACE_PROCESS_SHARE)),
    ),
    inFlight: env.OCMGR_EXPLORE_IN_FLIGHT,
    statementMs: env.OCMGR_EXPLORE_STATEMENT_TIMEOUT_MS,
  };
}
