import { ConnectorBaseUrl } from '@ocmgr/core';
import { parseEgressHosts } from '@ocmgr/engine';
import { z } from 'zod';

// Migration commands hold an advisory-lock connection while running SQL on another.
export const DbPoolSize = z.coerce.number().int().min(2);

/** An instance the OCMGR control plane runs for one customer. Self-hosted instances leave it unset. */
export function isHosted(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OCMGR_HOSTED === '1';
}

export const PrivateEgressPolicy = z.enum(['allow', 'deny']).optional();

/**
 * Resolve the operator policy once when a CLI/served/worker runtime starts.
 * Unset or blank fails closed everywhere; private integrations require the
 * operator to opt into `allow` explicitly.
 */
export function resolveEgressPolicy(env: NodeJS.ProcessEnv = process.env): 'allow' | 'deny' {
  return PrivateEgressPolicy.parse(env.OCMGR_EGRESS_PRIVATE || undefined) ?? 'deny';
}

/**
 * `OCMGR_EGRESS_HOSTS`, the load-test cells' host map (see `parseEgressHosts`).
 *
 * Fly load-test cells use the production image. Recognise their reserved
 * app names (the load-test harness lives in ocmgr-internal).
 */
export function resolveEgressHosts(env: NodeJS.ProcessEnv = process.env): Record<string, string[]> {
  const hosts = parseEgressHosts(env.OCMGR_EGRESS_HOSTS);
  if (Object.keys(hosts).length === 0) return hosts;
  if (
    env.NODE_ENV === 'production' &&
    !/^ocmgr-loadtest(?:-[a-z0-9]+)*$/.test(env.FLY_APP_NAME ?? '')
  )
    throw new Error(
      'OCMGR_EGRESS_HOSTS is refused in production outside a Fly load-test cell; unset it',
    );
  return hosts;
}

/**
 * The whole egress configuration a runtime applies at startup: the policy, the
 * one private origin admitted for the events client — the origin
 * `OUTPOST_URL` names, which is operator configuration and never tenant input —
 * and the operator's host map. A value that is not an HTTP(S) URL admits
 * nothing; `doctor`'s `outpost` check is where that is reported. A malformed
 * or refused host map throws, so serve and the worker do not start with it.
 */
export function resolveEgressConfig(env: NodeJS.ProcessEnv = process.env): {
  policy: 'allow' | 'deny';
  admit: { events?: string };
  hosts: Record<string, string[]>;
} {
  const policy = resolveEgressPolicy(env);
  const hosts = resolveEgressHosts(env);
  const url = env.OUTPOST_URL;
  if (url && ConnectorBaseUrl.safeParse(url).success)
    return { policy, admit: { events: new URL(url).origin }, hosts };
  return { policy, admit: {}, hosts };
}

/**
 * One stderr line when a host map is in force, naming only the hosts, so an
 * operator reading a cell's log can see at once that vendor traffic is going
 * to a mock rather than to the vendor.
 */
export function warnEgressHosts(
  hosts: Record<string, string[]>,
  write: (line: string) => void = (line) => process.stderr.write(line),
): void {
  const names = Object.keys(hosts);
  if (names.length === 0) return;
  write(
    `warning: OCMGR_EGRESS_HOSTS connects ${names.join(', ')} to operator-chosen addresses instead of DNS (load testing only; TLS still verifies)\n`,
  );
}
