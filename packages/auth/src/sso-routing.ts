/**
 * The hosted directory's SSO discovery wire contract (ADR 0050).
 * Zod only: the hosted control plane imports this subpath without loading the database,
 * Better Auth or @ocmgr/core.
 */
import { z } from 'zod';

export const CONTROL_SSO_DOMAINS_PREFIX = 'sso-domains:';
export const MAX_SSO_ROUTING_DOMAINS = 500;
export const MAX_SSO_ROUTING_BYTES = 64 * 1024;
export const SsoDomainsRequest = z.strictObject({});
export const SsoRoutingDomain = z.strictObject({
  domain: z
    .string()
    .max(253)
    .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
  providerId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9_-]+$/),
  label: z.string().min(1).max(100),
  required: z.boolean().default(false),
});
export const SsoDomainsResponse = z.strictObject({
  domains: z.array(SsoRoutingDomain).max(MAX_SSO_ROUTING_DOMAINS),
});
export type SsoRoutingDomain = z.infer<typeof SsoRoutingDomain>;
