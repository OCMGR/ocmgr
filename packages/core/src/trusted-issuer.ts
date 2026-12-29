import { z } from 'zod';
import { expectedFields } from './expected.js';

// Public routing and DNS checks belong to auth's pinned egress transport.
const issuerUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search
    );
  }, 'Use an HTTPS issuer URL without credentials, query or fragment.');
export const TrustedIssuerGrant = z.enum(['jwt_bearer', 'token_exchange']);
export const AddTrustedIssuerInput = z.strictObject({
  issuer: issuerUrl,
  acceptedAudiences: z.array(z.string().min(1).max(2048)).min(1).max(100).optional(),
  allowedGrants: z.array(TrustedIssuerGrant).min(1).max(2),
  enabled: z.boolean().default(false),
});
export const CopyTrustedIssuerInput = AddTrustedIssuerInput.omit({ issuer: true });
const UpdateTrustedIssuerInputFields = z.strictObject({
  acceptedAudiences: AddTrustedIssuerInput.shape.acceptedAudiences,
  allowedGrants: AddTrustedIssuerInput.shape.allowedGrants.optional(),
  enabled: z.boolean().optional(),
});
export const UpdateTrustedIssuerInput = UpdateTrustedIssuerInputFields.extend({
  expected: expectedFields(
    UpdateTrustedIssuerInputFields.shape,
    'acceptedAudiences',
    'allowedGrants',
    'enabled',
  ),
}).refine(
  (value) =>
    value.enabled !== undefined ||
    value.acceptedAudiences !== undefined ||
    value.allowedGrants !== undefined,
  'Supply enabled, acceptedAudiences or allowedGrants.',
);
export const TrustedIssuerView = z.strictObject({
  id: z.string(),
  workspaceId: z.uuid(),
  issuer: z.string(),
  jwksUri: z.string(),
  acceptedAudiences: z.array(z.string()),
  allowedGrants: z.array(TrustedIssuerGrant),
  enabled: z.boolean(),
  createdBy: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type TrustedIssuer = z.infer<typeof TrustedIssuerView>;
