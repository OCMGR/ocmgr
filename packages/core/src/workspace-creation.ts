import { z } from 'zod';

/** Unset (including an empty environment value) means unlimited. */
export const MaxWorkspaces = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.coerce.number().int().positive().optional(),
);

export function workspaceSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'workspace';
}

/** Shared by terminal, REST and MCP workspace creation. */
export const CreateWorkspaceInput = z.strictObject({
  name: z.string().trim().min(1).max(80),
  slug: z.string().trim().min(1).max(80).optional(),
});
export const CreateWorkspaceOutput = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  billingWorkspaceId: z.uuid().nullable(),
});
export type WorkspaceCreation = z.infer<typeof CreateWorkspaceInput>;
export type CreatedWorkspace = z.infer<typeof CreateWorkspaceOutput>;
/** Only the serving process can bind this to the system handle. */
export type ServedWorkspaceCreator = (
  input: WorkspaceCreation & {
    fromWorkspaceId: string;
    creatorUserId: string;
    addOwnerMember: true;
  },
) => Promise<CreatedWorkspace>;
export const WORKSPACE_PERSON_HINT =
  'A workspace needs a person as its owner. Sign in and use Settings, or run `ocmgr workspace create --from <workspace> --owner-email <you>` at a terminal.';
