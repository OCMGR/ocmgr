import { setupVerificationMessage } from '@ocmgr/core';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, api, type Json200, unwrap } from './client.js';
import { useSessionScope } from './screen-request.js';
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

/** A failed verification can follow a successful save. Only a successful PATCH releases edits. */
export function useSaveAndVerify({
  connectionId,
  kind,
  config,
  onStored,
}: {
  connectionId: string;
  kind: 'discord' | 'stackoverflow' | 'piece:typeform';
  config: Record<string, unknown>;
  onStored: () => void;
}) {
  const client = useQueryClient();
  const currentSession = useSessionScope();
  const [stored, setStored] = useState(false);
  const save = useMutation({
    mutationFn: async (patch: Record<string, unknown>) => {
      setStored(false);
      const queryKey = ['connection', connectionId];
      try {
        const result = unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: connectionId } },
            body: { config: patch, expectedConfig: config },
          }),
        );
        if (!currentSession()) return;
        client.setQueryData<Json200<'get_connection'>>(queryKey, (current) =>
          current?.config === config ? { ...current, config: result.config } : current,
        );
        onStored();
        setStored(true);
      } finally {
        // A rejected precondition needs a new baseline before the next attempt.
        if (currentSession()) await client.invalidateQueries({ queryKey });
      }
      if (currentSession()) return verifyConnection(connectionId, kind);
    },
    onSettled: () => {
      if (!currentSession()) return;
      // A verify that restores a lost authorization rewrites the stored config,
      // and the next save compares against the whole of it.
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
      void client.invalidateQueries({ queryKey: ['connections'] });
    },
  });
  return { save, stored };
}
