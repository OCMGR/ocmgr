import { z } from 'zod';
import { expectedFields } from './expected.js';
import { TrustedIssuerGrant } from './trusted-issuer.js';

export const EnterpriseClientAuthMethod = z.enum([
  'client_secret_basic',
  'client_secret_post',
  'private_key_jwt',
]);
const jwksUri = z
  .string()
  .max(2048)
  .refine((value) => {
    const url = URL.parse(value);
    return !!url && url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  }, 'Use an HTTPS JWKS URL without credentials or a fragment.');
const fields = {
  name: z.string().trim().min(1).max(200),
  allowedGrants: z.array(TrustedIssuerGrant).min(1).max(2),
  enabled: z.boolean(),
};
export const AddEnterpriseClientInput = z
  .strictObject({
    ...fields,
    enabled: fields.enabled.default(false),
    authMethod: EnterpriseClientAuthMethod,
    jwksUri: jwksUri.optional(),
  })
  .refine((value) => value.authMethod !== 'private_key_jwt' || value.jwksUri !== undefined, {
    path: ['jwksUri'],
    message: 'private_key_jwt needs the HTTPS URL of the client’s public keys (JWKS).',
  })
  .refine((value) => value.authMethod === 'private_key_jwt' || value.jwksUri === undefined, {
    path: ['jwksUri'],
    message: 'Only private_key_jwt uses a JWKS URL. Leave it out for a client secret.',
  });
const UpdateEnterpriseClientInputFields = z.strictObject({
  name: fields.name.optional(),
  allowedGrants: fields.allowedGrants.optional(),
  enabled: fields.enabled.optional(),
  jwksUri: jwksUri.optional(),
});
export const UpdateEnterpriseClientInput = UpdateEnterpriseClientInputFields.extend({
  expected: expectedFields(
    UpdateEnterpriseClientInputFields.shape,
    'name',
    'allowedGrants',
    'enabled',
    'jwksUri',
  ),
}).refine(
  ({ name, allowedGrants, enabled, jwksUri }) =>
    [name, allowedGrants, enabled, jwksUri].some((v) => v !== undefined),
  'Supply a client setting.',
);
export const EnterpriseClientView = z.strictObject({
  id: z.string(),
  workspaceId: z.uuid(),
  clientId: z.string(),
  ...fields,
  authMethod: EnterpriseClientAuthMethod,
  jwksUri: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  secretRotatedAt: z.iso.datetime().nullable(),
  disabledAt: z.iso.datetime().nullable(),
});
export type EnterpriseClient = z.infer<typeof EnterpriseClientView>;
/** Only add/rotate may populate clientSecret; previews never do. */
export const EnterpriseClientIssuance = z.strictObject({
  client: EnterpriseClientView,
  clientSecret: z
    .string()
    .describe(
      'Shown once on creation or rotation. Save securely; never returned by reads or previews.',
    )
    .optional(),
});
