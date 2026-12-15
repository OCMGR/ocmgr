import { setupVerificationMessage } from '@ocmgr/core';
import { ApiError, api, unwrap } from './client.js';
import type { Verification } from './sources.js';

export function hasFileDiagnostics(kind: string) {
  return kind === 'csv' || kind === 'slack-export';
}

// Older servers can return provider diagnostics on both a fresh check and
// the next read of its saved result. Filter before React Query caches either.
export function safeVerification(kind: string, result: Verification): Verification {
  if (result.ok === true || hasFileDiagnostics(kind)) return result;
  const details = result.details ?? {};
  const flags: Record<string, unknown> = {};
  if (details.retryable === true) flags.retryable = true;
  if (kind === 'slack') {
    // The repair and routing panels need these facts even on a failed check.
    for (const key of ['teamIdMatches', 'manifestStale', 'emailScope', 'chatWrite', 'imWrite']) {
      if (typeof details[key] === 'boolean') flags[key] = details[key];
    }
    for (const key of ['teamId', 'configuredTeamId']) {
      const id = details[key];
      if (typeof id === 'string' && /^T[A-Z0-9]{1,31}$/.test(id)) flags[key] = id;
    }
    if (details.auth === 'manifest' || details.auth === 'token') flags.auth = details.auth;
  }
  return {
    ok: false,
    message: setupVerificationMessage(kind, result.message, details),
    details: flags,
  };
}

export async function verifyConnection(id: string, kind: string): Promise<Verification> {
  try {
    const result = unwrap(
      await api.POST('/v1/connections/{id}/verify', { params: { path: { id } }, body: {} }),
    );
    return safeVerification(kind, result);
  } catch (error) {
    if (error instanceof ApiError && error.status === 403 && error.code === 'FORBIDDEN')
      throw new Error('Verification requires admin scope.');
    // Never carry an ApiError's response, hint or arbitrary text into state.
    throw new Error(
      setupVerificationMessage(kind, error instanceof ApiError ? error.message : undefined, {}),
    );
  }
}
