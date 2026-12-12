import { z } from 'zod';

/** Workspace membership, shared by every access surface. */
export const WorkspaceRole = z.enum(['owner', 'member', 'viewer']);
export type WorkspaceRole = z.infer<typeof WorkspaceRole>;
