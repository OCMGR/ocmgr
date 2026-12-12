import { VerifyResult } from '@ocmgr/core';
import { SetupStatus } from '@ocmgr/engine';
import { z } from 'zod';
export const GetSetupStatusInput = z.strictObject({});
export const GetSetupStatusOutput = SetupStatus;
export const VerifyConnectionInput = z.strictObject({
  id: z.uuid().describe('Connection in this workspace.'),
});
export const VerifyConnectionOutput = VerifyResult;
export const ApiKeyPurpose = z.enum(['agent', 'integration']);
export const CreateApiKeyInput = z.strictObject({
  purpose: ApiKeyPurpose.optional(),
  name: z.string().trim().min(1).max(120).describe('A label explaining who uses this key.'),
  scopes: z
    .array(z.enum(['read', 'write', 'admin']))
    .min(1)
    .max(3)
    .transform((values) => [...new Set(values)])
    .describe('admin implies write, which implies read.'),
});
export const ApiKeyView = z.strictObject({
  purpose: ApiKeyPurpose,
  id: z.uuid(),
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(z.string()),
  createdAt: z.iso.datetime(),
  createdBy: z.string().nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
export const CreateApiKeyOutput = ApiKeyView.omit({ lastUsedAt: true, revokedAt: true }).extend({
  token: z.string().describe('The credential, returned once. Store it now; never log it.'),
});
export const ListApiKeysInput = z.strictObject({});
export const ListApiKeysOutput = z.strictObject({ keys: z.array(ApiKeyView) });
export const RevokeApiKeyInput = z.strictObject({
  id: z.uuid().describe('API key to revoke within this workspace.'),
});
export const RevokeApiKeyOutput = z.strictObject({ id: z.uuid(), revoked: z.boolean() });
