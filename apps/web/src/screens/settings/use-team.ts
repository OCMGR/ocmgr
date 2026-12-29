import { useState } from 'react';
import { useSetWorkspaceSettings, useWorkspaceSettings } from '../../api/queries.js';
import { useDraftField } from '../../lib/use-draft-field.js';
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
  const [failure, setFailure] = useState<string | null>(null);

  const current = settings.data;
  const domains = current?.teamDomains ?? [];
  const domainField = useDraftField(domains.join('\n'));
  const hoursField = useDraftField(String(current?.replySlaHours ?? 4));
  return {
    settings,
    save,
    toast,
    failure,
    setFailure,
    current,
    domains,
    domainField,
    hoursField,
    dirty: domainField.dirty || hoursField.dirty,
    reset: () => {
      domainField.reset();
      hoursField.reset();
      setFailure(null);
    },
  };
}
