import { SourceKind } from '@ocmgr/core';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type Stats,
  type UpdatedWorkspaceSettings,
  unwrap,
  type WorkspaceSettings,
} from '../client.js';
import { unwrapEdit } from '../edit.js';
import { useSessionScope } from '../screen-request.js';
import { SESSION_KEY } from '../session-cache.js';
import { SEGMENT_PREDICATE_TOUCHES, TEAM_DERIVED_TOUCHES } from './keys.js';
import { invalidate } from './shared.js';

// ---------------------------------------------------------------------------
// The workspace: counts, sources, the audit trail
// ---------------------------------------------------------------------------

/**
 * The counts in the sidebar and on Home.
 *
 * One call, cached for a minute. It is read on every page because the nav
 * carries "Members 18,402" and "Review & merge 143", and a number that only
 * refreshes on a hard reload is worse than no number — a reviewer who has just
 * cleared thirty items should see thirty fewer.
 */
export function useStats() {
  return useQuery<Stats, Error>({
    queryKey: ['stats'],
    staleTime: 60_000,
    queryFn: async () => unwrap(await api.GET('/v1/stats', {})),
  });
}

/**
 * Home's opt-in snapshot. Hidden tabs stop polling; pausing freezes the view.
 *
 * `keepPreviousData` because the source select and the Sources table both
 * change this key, and without it every figure, the histogram, the map and the
 * activity list fall to "—" together until the next snapshot lands — which on
 * an instance where `/v1/stats?pulse=true` takes a second reads as the
 * dashboard breaking rather than as a filter being applied. Home
 * greys the placeholder and marks it `aria-busy` instead.
 */
export function usePulse(source: string | undefined, paused: boolean) {
  return useQuery<Stats, Error>({
    queryKey: ['stats', 'pulse', source ?? null],
    enabled: !paused,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    refetchInterval: (query) =>
      paused ? false : (query.state.data?.pulse?.windowMinutes ?? 30) <= 120 ? 15_000 : 60_000,
    refetchIntervalInBackground: false,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/stats', {
          signal,
          params: {
            query: {
              pulse: true,
              ...(source === undefined ? {} : { source: SourceKind.parse(source) }),
            },
          },
        }),
      ),
  });
}

export function useWorkspaceSettings() {
  return useQuery<WorkspaceSettings, Error>({
    queryKey: ['workspace-settings'],
    staleTime: 60_000,
    queryFn: async () => unwrap(await api.GET('/v1/settings', {})),
  });
}

/**
 * Changing the team domains changes what every count on every screen means, so
 * everything that carries one is invalidated — not just the settings form.
 */
export function useSetWorkspaceSettings() {
  const client = useQueryClient();
  return useMutation<
    UpdatedWorkspaceSettings,
    Error,
    {
      expected?: {
        team_domains?: string[];
        reply_sla_hours?: number;
        enrichment_caps?: WorkspaceSettings['enrichmentCaps'];
      };
      requireTwoFactor?: boolean;
      ssoDefaultRole?: WorkspaceSettings['ssoDefaultRole'];
      teamDomains?: string[];
      replySlaHours?: number;
      eventsIncludePersonalData?: boolean;
      agentPrivacy?: WorkspaceSettings['agent_privacy'];
      enrichmentCaps?: { pdl: number; apollo: number; mcp?: number };
    }
  >({
    mutationFn: async (input) =>
      await unwrapEdit(
        client,
        ['workspace-settings'],
        await api.PATCH('/v1/settings', {
          body: {
            ...(input.expected ? { expected: input.expected } : {}),
            ...(input.requireTwoFactor !== undefined
              ? { requireTwoFactor: input.requireTwoFactor }
              : {}),
            ...(input.ssoDefaultRole !== undefined ? { ssoDefaultRole: input.ssoDefaultRole } : {}),
            ...(input.enrichmentCaps !== undefined
              ? { enrichment_caps: input.enrichmentCaps }
              : {}),
            ...(input.teamDomains !== undefined ? { team_domains: input.teamDomains } : {}),
            ...(input.replySlaHours !== undefined ? { reply_sla_hours: input.replySlaHours } : {}),
            ...(input.eventsIncludePersonalData !== undefined
              ? { events_include_personal_data: input.eventsIncludePersonalData }
              : {}),
            ...(input.agentPrivacy !== undefined ? { agent_privacy: input.agentPrivacy } : {}),
          },
        }),
      ),
    onSettled: (_result, _error, input) => {
      invalidate(client, [
        ['workspace-settings'],
        ['digest'],
        ['members-table'],
        ['organisations'],
        ['activity-feed'],
        ['stats'],
        // The topics read carries `includePersonalData`, derived from the same
        // setting: an open destination form went on saying "held back".
        ['event-topics'],
      ]);
      if (input.teamDomains !== undefined) invalidate(client, TEAM_DERIVED_TOUCHES);
      // Analytics names and retained inbound payloads use this setting at read
      // time. Recorded outbound events keep their original snapshot instead.
      if (input.eventsIncludePersonalData !== undefined)
        invalidate(client, [['report-run'], ['inbound-event']]);
      if (input.teamDomains !== undefined || input.replySlaHours !== undefined)
        invalidate(client, [['busy-threads'], ...SEGMENT_PREDICATE_TOUCHES]);
    },
  });
}

/** The largest logo the server reads, before it makes its own small copy. */
const MAX_LOGO_BYTES = 8 * 1024 * 1024;

const base64Of = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^[^,]*,/, ''));
    reader.onerror = () => reject(new Error('That file could not be read. Choose it again.'));
    reader.readAsDataURL(file);
  });

/**
 * Upload a logo, or remove the uploaded one with null. Nothing but the logo
 * depends on it, so no count is read again. The session carries the logo's
 * address, and the sidebar, the picker and the settings page all draw from it.
 */
export function useSetWorkspaceLogo() {
  const client = useQueryClient();
  const currentSession = useSessionScope();
  return useMutation<void, Error, File | null>({
    mutationFn: async (file) => {
      if (file !== null && file.size > MAX_LOGO_BYTES)
        throw new Error('That image is over 8 MB. Choose a smaller one.');
      const logo = file === null ? null : await base64Of(file);
      // The workspace can change while the file is read.
      if (!currentSession()) return;
      unwrap(await api.PATCH('/v1/settings', { body: { logo } }));
      await Promise.all([
        client.invalidateQueries({ queryKey: ['workspace-settings'] }),
        client.refetchQueries({ queryKey: SESSION_KEY }),
      ]);
    },
  });
}

export function useCreateWorkspace() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (body: { name: string }) =>
      unwrap(await api.POST('/v1/workspaces', { body })),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: SESSION_KEY }),
        client.invalidateQueries({ queryKey: ['workspace-settings'] }),
      ]);
    },
  });
}

export function useUsage() {
  return useQuery({
    queryKey: ['usage'],
    queryFn: async () => unwrap(await api.GET('/v1/usage')),
  });
}
