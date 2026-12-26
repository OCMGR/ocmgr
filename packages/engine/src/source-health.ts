import type { SourceHealth } from '@ocmgr/core';

/** No provider calls or filesystem probes: health describes committed source state. */
export function sourceHealth(input: {
  kind: string;
  direction: 'source' | 'sink';
  /** This connection has a usable OAuth flow, not just a connector that supports one. */
  oauthConfigured?: boolean;
  credentialFree?: boolean;
  status: string;
  missing: boolean;
  emailScopeMissing: boolean;
  verifyFailed: boolean;
  /** A failed provider check explicitly rejected authentication, not form access. */
  authenticationRejected?: boolean;
  runStatus?: string;
  /** The last poll of a piece source failed. Such a poll leaves no run to read. */
  pollFailed?: boolean;
  /** A delivery in the last seven days failed and has no successful replay. */
  unresolvedDeliveryFailed?: boolean;
  hasRun: boolean;
  lastEventAt?: Date | null;
  lastSuccessAt?: Date | null;
  importComplete: boolean;
  newerImportStaged: boolean;
  /** When this connection's scheduled presence polls started failing, if they still are. */
  presenceFailingSince?: Date | null;
  /** A gateway delivery credential rotation that has not finished. */
  gatewayRotation?: { since?: string; overdue: boolean } | undefined;
  now: Date;
}): SourceHealth {
  const attention = (
    reason: NonNullable<SourceHealth['reason']>,
    action: NonNullable<SourceHealth['fix']>['action'],
  ): SourceHealth => ({
    state: 'attention',
    reason,
    fix: {
      action:
        (action === 'reconnect' || action === 'grant_scope') && !input.oauthConfigured
          ? 'replace_token'
          : action,
      ...(action === 'grant_scope' ? { scopes: ['users:read.email'] } : {}),
    },
  });
  if (
    input.direction === 'sink' &&
    input.status !== 'needs_reauth' &&
    input.status !== 'disconnected'
  )
    return { state: 'sink' };
  // Ahead of `paused`: a paused source's webhooks still arrive and are still trusted.
  if (input.gatewayRotation && !['needs_reauth', 'disconnected'].includes(input.status))
    return {
      ...attention(
        input.gatewayRotation.overdue ? 'gateway_rotation_overdue' : 'gateway_rotation_pending',
        'finish_rotation',
      ),
      ...(input.gatewayRotation.since ? { since: input.gatewayRotation.since } : {}),
    };
  if (input.status === 'paused') return { state: 'paused' };
  if (input.status === 'needs_reauth')
    return attention('reconnect_required', input.credentialFree ? 'verify' : 'reconnect');
  const neverRan = !input.hasRun && !input.lastSuccessAt && !input.lastEventAt;
  if (input.status === 'disconnected' || input.missing) {
    const repair =
      input.status === 'disconnected'
        ? attention('disconnected', 'reconnect')
        : attention('setup_incomplete', 'open_setup');
    // Sinks never ingest. An unused source can still have an independent
    // failure, but verification itself fails when required inputs are missing.
    const failedCheck = input.verifyFailed && (!input.missing || input.authenticationRejected);
    const unfinished =
      input.direction === 'source' &&
      neverRan &&
      input.status !== 'error' &&
      !input.emailScopeMissing &&
      !failedCheck &&
      !input.pollFailed &&
      !input.unresolvedDeliveryFailed &&
      !input.presenceFailingSince;
    return unfinished ? { ...repair, state: 'never' } : repair;
  }
  if (input.emailScopeMissing) return attention('email_scope_missing', 'grant_scope');
  if (input.verifyFailed && input.authenticationRejected)
    return attention('reconnect_required', 'reconnect');
  if (input.verifyFailed) return attention('verify_failed', 'verify');
  if (input.runStatus === 'failed' || input.pollFailed) return attention('run_failed', 'verify');
  if (input.unresolvedDeliveryFailed) return attention('delivery_failed', 'open_log');
  if (input.presenceFailingSince)
    return {
      ...attention('presence_failed', 'verify'),
      since: input.presenceFailingSince.toISOString(),
    };
  if (input.status === 'error') return attention('verify_failed', 'verify');
  if (input.runStatus === 'running' || input.runStatus === 'deferred')
    return { state: 'ingesting' };
  if (neverRan) return { state: 'never' };
  if (input.kind === 'csv' || input.kind === 'slack-export')
    return {
      state: input.importComplete && !input.newerImportStaged ? 'no_recent_data' : 'healthy',
    };
  // Enrichment is on demand; an old successful enrichment is not a stalled poll.
  if (input.kind === 'enrichment') return { state: 'healthy' };
  const since = input.now.getTime() - 7 * 24 * 60 * 60 * 1000;
  return {
    state:
      (input.lastEventAt?.getTime() ?? -Infinity) >= since ||
      (input.lastSuccessAt?.getTime() ?? -Infinity) >= since
        ? 'healthy'
        : 'no_recent_data',
  };
}
