import { z } from 'zod';
import { ApiError } from './errors.js';

const ExpectedWorkspace = z
  .string()
  .optional()
  .describe(
    'Cookie-session precondition: the workspace displayed when this request was prepared. A mismatch returns 409; this never selects a tenant and is ignored for API keys.',
  );

const ExpectedUser = z
  .string()
  .optional()
  .describe(
    'Cookie-session precondition: the user ID displayed when this request was prepared. A mismatch returns 409; this never selects a user and is ignored for API keys.',
  );

export const sessionQueryFields = {
  expected_workspace: ExpectedWorkspace,
  expected_user: ExpectedUser,
};

/** A precondition on ambient cookies, never an alternative tenant selector. */
export function requireExpectedSession(
  headers: Headers,
  session: { workspaceId: string | null; userId: string },
  query?: Partial<Record<keyof typeof sessionQueryFields, readonly string[]>>,
): void {
  for (const value of [
    headers.get('x-ocmgr-workspace') ?? undefined,
    ...(query?.expected_workspace ?? []),
  ]) {
    const expected = ExpectedWorkspace.parse(value);
    if (expected !== undefined && expected.toLowerCase() !== session.workspaceId?.toLowerCase()) {
      throw new ApiError(
        'CONFLICT',
        'The active workspace changed in another tab.',
        'Reload this page before continuing; nothing from this request was applied.',
        { reason: 'workspace_changed' },
      );
    }
  }
  for (const value of [headers.get('x-ocmgr-user') ?? undefined, ...(query?.expected_user ?? [])]) {
    const expected = ExpectedUser.parse(value);
    if (expected !== undefined && expected !== session.userId)
      throw new ApiError(
        'CONFLICT',
        'The signed-in account changed in another tab.',
        'Reload this page before continuing.',
        { reason: 'user_changed' },
      );
  }
}
