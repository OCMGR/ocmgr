import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { UpdatedWorkspaceSettings, WorkspaceSettings } from '../../api/client.js';
import { useSetWorkspaceSettings, useWorkspaceSettings } from '../../api/queries.js';
import { useSessionScope } from '../../api/screen-request.js';
import { useSession } from '../../api/session.js';
import { useEditForm } from '../../lib/use-edit-form.js';
import { useToast } from '../../ui/Toast.js';

/**
 * The longest reply window, a year, matches the engine's MAX_REPLY_SLA_HOURS.
 * Check it here to explain the limit before a round trip;
 * `test/reply-sla-maximum.test.ts` keeps the two numbers equal.
 */
export const MAX_REPLY_SLA_HOURS = 8760;

export function useTeamSettings() {
  const settings = useWorkspaceSettings();
  const client = useQueryClient();
  const currentSession = useSessionScope();
  const save = useSetWorkspaceSettings();
  const toast = useToast();
  const [failure, setFailure] = useState<string | null>(null);

  const current = settings.data;
  const domains = current?.teamDomains ?? [];
  const form = useEditForm(
    useSession().data?.activeWorkspaceId ?? '',
    {
      domains: domains.join('\n'),
      hours: String(current?.replySlaHours ?? 4),
    },
    { pending: save.isPending },
  );
  return {
    settings,
    save,
    toast,
    failure,
    setFailure,
    current,
    domains,
    form,
    domainField: form.field('domains'),
    hoursField: form.field('hours'),
    dirty: form.dirty,
    onStored: (updated: UpdatedWorkspaceSettings) => {
      if (!currentSession()) return;
      client.setQueryData<WorkspaceSettings>(
        ['workspace-settings'],
        (previous) =>
          previous && {
            ...previous,
            ...(form.patch.domains !== undefined ? { teamDomains: updated.teamDomains } : {}),
            ...(form.patch.hours !== undefined ? { replySlaHours: updated.replySlaHours } : {}),
          },
      );
      form.clearSubmitted();
    },
    reset: () => {
      form.reset();
      setFailure(null);
    },
  };
}
