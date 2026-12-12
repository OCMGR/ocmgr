import {
  AddTrustedIssuerInput,
  CopyTrustedIssuerInput,
  TrustedIssuerView,
  UpdateTrustedIssuerInput,
} from '@ocmgr/core';
import { z } from 'zod';
export const TrustedIssuerAdd = CopyTrustedIssuerInput.extend({
  issuer: AddTrustedIssuerInput.shape.issuer.optional(),
  fromSso: z.boolean().optional(),
  dry_run: z.boolean().optional(),
}).refine(
  (value) => (value.fromSso === true ? value.issuer === undefined : value.issuer !== undefined),
  'Supply issuer or fromSso:true, exclusively.',
);
export const TrustedIssuerUpdate = UpdateTrustedIssuerInput.safeExtend({
  id: z.string().min(1),
  dry_run: z.boolean().optional(),
});
export const TrustedIssuerRemove = z.strictObject({
  id: z.string().min(1),
  dry_run: z.boolean().optional(),
});
export const TrustedIssuerList = z.object({ issuers: z.array(TrustedIssuerView) });
export const TrustedIssuerResult = z.object({
  issuer: TrustedIssuerView,
  dryRun: z.boolean().optional(),
});
export interface TrustedIssuerAccess {
  assertOwner(): Promise<void>;
  list(): Promise<z.infer<typeof TrustedIssuerView>[]>;
  add(input: z.input<typeof AddTrustedIssuerInput>): Promise<z.infer<typeof TrustedIssuerView>>;
  copyFromSsoProvider(
    input: z.input<typeof CopyTrustedIssuerInput>,
  ): Promise<z.infer<typeof TrustedIssuerView>>;
  update(
    id: string,
    input: z.input<typeof UpdateTrustedIssuerInput>,
  ): Promise<z.infer<typeof TrustedIssuerView>>;
  remove(id: string): Promise<z.infer<typeof TrustedIssuerView>>;
}
