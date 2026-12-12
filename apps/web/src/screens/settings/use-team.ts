import { useState } from 'react';
import { useSetWorkspaceSettings, useWorkspaceSettings } from '../../api/queries.js';
import { useToast } from '../../ui/Toast.js';

/**
 * The longest reply window, a year, matches the engine's MAX_REPLY_SLA_HOURS.
 * Check it here to explain the limit before a round trip;
 * `test/reply-sla-maximum.test.ts` keeps the two numbers equal.
 */
export const MAX_REPLY_SLA_HOURS = 8760;

export function useTeamSettings() {
  const settings = useWorkspaceSettings();
  const save = useSetWorkspaceSettings();
  const toast = useToast();
  const [draft, setDraft] = useState<string | null>(null);
  const [hours, setHours] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const current = settings.data;
  const domains = current?.teamDomains ?? [];
  const text = draft ?? domains.join('\n');
  const slaText = hours ?? String(current?.replySlaHours ?? 4);
  const dirty = text !== domains.join('\n') || slaText !== String(current?.replySlaHours ?? 4);
  return {
    settings,
    save,
    toast,
    draft,
    setDraft,
    setHours,
    failure,
    setFailure,
    current,
    domains,
    text,
    slaText,
    dirty,
  };
}
