import {
  AddEnterpriseClientInput,
  EnterpriseClientIssuance,
  EnterpriseClientView,
  UpdateEnterpriseClientInput,
} from '@ocmgr/core';
import { z } from 'zod';
export const EnterpriseClientAdd = AddEnterpriseClientInput.safeExtend({
  dry_run: z.boolean().optional(),
});
export const EnterpriseClientUpdate = UpdateEnterpriseClientInput.safeExtend({
  id: z.string().min(1),
  dry_run: z.boolean().optional(),
});
export const EnterpriseClientTarget = z.strictObject({
  id: z.string().min(1),
  dry_run: z.boolean().optional(),
});
export const EnterpriseClientListInput = z.strictObject({
  id: z
    .string()
    .min(1)
    .optional()
    .describe('Read one registration by ID; omitted lists all registrations in this workspace.'),
});
export const EnterpriseClientList = z.object({ clients: z.array(EnterpriseClientView) });
export const EnterpriseClientResult = z.object({
  client: EnterpriseClientView,
  dryRun: z.boolean().optional(),
});
export const EnterpriseClientIssued = EnterpriseClientIssuance.extend({
  dryRun: z.boolean().optional(),
});
export interface EnterpriseClientAccess {
  assertOwner(): Promise<void>;
  list(): Promise<z.infer<typeof EnterpriseClientView>[]>;
  get(id: string): Promise<z.infer<typeof EnterpriseClientView>>;
  add(
    input: z.input<typeof AddEnterpriseClientInput>,
  ): Promise<z.infer<typeof EnterpriseClientIssuance>>;
  update(
    id: string,
    input: z.input<typeof UpdateEnterpriseClientInput>,
  ): Promise<z.infer<typeof EnterpriseClientView>>;
  rotateSecret(id: string): Promise<z.infer<typeof EnterpriseClientIssuance>>;
  remove(id: string): Promise<z.infer<typeof EnterpriseClientView>>;
}
