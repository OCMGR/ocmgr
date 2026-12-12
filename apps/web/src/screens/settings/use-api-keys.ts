import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type MintedApiKey, unwrap } from '../../api/client.js';
import { useWorkspaceSettings } from '../../api/queries.js';
import type { operations } from '../../api/schema.js';
import { API_KEYS_KEY, useApiKeys, useRevokeApiKey } from '../../api/session.js';
import { sessionGeneration } from '../../api/session-cache.js';
import { useToast } from '../../ui/Toast.js';
import { message } from './shared.js';

export function useApiKeySettings({ isOwner }: { isOwner: boolean }) {
  const keys = useApiKeys(isOwner);
  const client = useQueryClient();
  const revoke = useRevokeApiKey();
  const toast = useToast();
  const [name, setName] = useState('');
  const [scopeSet, setScopeSet] = useState(1);
  const settings = useWorkspaceSettings();
  const mode = settings.data ? (settings.data.agent_privacy ?? 'standard') : undefined;
  // Outside standard a new key is an agent's unless somebody says otherwise,
  // the same default the API applies when no purpose is sent. Until the mode is
  // known there is no default, and the form waits rather than guessing.
  const [chosenPurpose, setPurpose] = useState<'agent' | 'integration' | null>(null);
  const purpose =
    chosenPurpose ??
    (mode === undefined ? undefined : mode === 'standard' ? 'integration' : 'agent');
  const [minted, setMinted] = useState<MintedApiKey | null>(null);
  const [creating, setCreating] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [issueError, setIssueError] = useState('');
  const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);
  // Only the mounted reveal owns the bearer. The shared cache holds key metadata.
  async function issueKey(
    body: operations['create_api_key']['requestBody']['content']['application/json'],
  ) {
    const generation = sessionGeneration(client);
    setIssuing(true);
    setIssueError('');
    try {
      const key = unwrap(await api.POST('/v1/api-keys', { body }));
      if (generation !== sessionGeneration(client)) return;
      setMinted(key);
      setCreating(false);
      setName('');
      setPurpose(null);
      void client.invalidateQueries({ queryKey: API_KEYS_KEY });
    } catch (err) {
      if (generation === sessionGeneration(client)) setIssueError(message(err));
    } finally {
      setIssuing(false);
    }
  }
  return {
    keys,
    issueKey,
    issuing,
    issueError,
    revoke,
    toast,
    name,
    setName,
    scopeSet,
    setScopeSet,
    mode,
    purpose,
    // Settings that failed to load leave the choice to the server's own default.
    purposeReady: purpose !== undefined || settings.isError,
    setPurpose,
    minted,
    setMinted,
    creating,
    setCreating,
    revoking,
    setRevoking,
  };
}
