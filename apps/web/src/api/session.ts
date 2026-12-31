/**
 * The session, as the rest of the app sees it.
 *
 * One query — `/auth/context` — answers everything the shell needs before it
 * knows anything: is this browser signed in, who is it, which workspaces can it
 * reach, and which sign-in buttons exist on this instance. It is deliberately
 * not `staleTime: 0`: the answer changes when somebody switches workspace or
 * signs out, and both of those invalidate it by hand, so refetching it on every
 * screen would be a request per navigation for a value that did not move.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type AuthContext,
  authContext,
  type Connector,
  type ConnectorsResponse,
  cancelInvitation,
  chooseInitials,
  type Invitation,
  inviteMember,
  listConnectors,
  listInvitations,
  listWorkspaceMembers,
  removeMember,
  removePhoto,
  revokeConnector,
  setActiveWorkspace,
  signOut,
  updateMemberRole,
  updateName,
  uploadPhoto,
  type Workspace,
  type WorkspaceMember,
} from './auth.js';
import { browserSessionChanged, notifySessionChange } from './browser-session.js';
import { api, unwrap } from './client.js';
import { useSessionScope } from './screen-request.js';
import { useSecretRequest } from './secret-request.js';
import { clearSessionData, SESSION_KEY } from './session-cache.js';

export { SESSION_KEY } from './session-cache.js';

export function useSession() {
  return useQuery<AuthContext>({
    queryKey: SESSION_KEY,
    queryFn: authContext,
    staleTime: 60_000,
    refetchOnWindowFocus: 'always',
    // A failure here is "the server is unreachable", not "you are signed out":
    // `/auth/context` answers 200 to a browser with no credential at all.
    retry: 1,
  });
}

/** The workspace the session is looking at, resolved against the list. */
export function activeWorkspace(context: AuthContext | undefined): Workspace | undefined {
  if (context === undefined || context.activeWorkspaceId == null) return undefined;
  return context.workspaces?.find((w) => w.id === context.activeWorkspaceId);
}

export function useSignOut() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: signOut,
    async onSuccess() {
      // The server already revoked the cookie. Erase private context even if
      // the next request fails, and cancel any older response still in flight.
      await client.cancelQueries({ queryKey: SESSION_KEY, exact: true });
      notifySessionChange(client);
      client.setQueryData<AuthContext>(SESSION_KEY, (context) =>
        context ? { signedIn: false, methods: context.methods } : undefined,
      );
      // The installed browser session clears the cache on identity changes.
      if (!browserSessionChanged(client)) clearSessionData(client);
    },
  });
}

/**
 * Switch workspace.
 *
 * Every cached query is about the workspace that was active when it ran, so it
 * is removed rather than invalidated — an invalidated query renders its old
 * data while it refetches, which here means one community's members under
 * another community's name.
 */
export function useSwitchWorkspace() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (workspaceId: string) => setActiveWorkspace(workspaceId),
    async onSuccess() {
      clearSessionData(client);
      notifySessionChange(client);
      // The cookie has already switched. Drop the previous context and its
      // mounted editors even if the next context read is slow or fails.
      await client.resetQueries({ queryKey: SESSION_KEY, exact: true });
    },
  });
}

/**
 * Change the signed-in person's photo or name. Each refetches the session so
 * the header avatar and the Account page redraw from the same answer.
 */
export function useProfile() {
  const current = useSessionScope();
  const client = useQueryClient();
  const refresh = () => client.refetchQueries({ queryKey: SESSION_KEY });
  return {
    upload: useMutation({ mutationFn: uploadPhoto, onSuccess: refresh }),
    initials: useMutation({ mutationFn: chooseInitials, onSuccess: refresh }),
    remove: useMutation({ mutationFn: removePhoto, onSuccess: refresh }),
    rename: useMutation({
      mutationFn: updateName,
      onSuccess: (_, name) => {
        if (!current()) return;
        client.setQueryData<AuthContext>(SESSION_KEY, (context) =>
          context?.user ? { ...context, user: { ...context.user, name } } : context,
        );
        void refresh();
      },
    }),
  };
}

export function useWorkspaceMembers(workspaceId: string | undefined) {
  return useQuery<WorkspaceMember[]>({
    queryKey: ['auth', 'members', workspaceId ?? null],
    queryFn: () => listWorkspaceMembers(workspaceId as string),
    enabled: workspaceId !== undefined,
  });
}

export function useInvitations(workspaceId: string | undefined) {
  return useQuery<Invitation[]>({
    queryKey: ['auth', 'invitations', workspaceId ?? null],
    queryFn: () => listInvitations(workspaceId as string),
    enabled: workspaceId !== undefined,
    // Pending ones only: a list that grows a row every time somebody's
    // invitation is accepted or cancelled is a list nobody reads twice.
    select: (all) => all.filter((i) => i.status === 'pending'),
  });
}

/** The answer can hold a one-time invitation link. */
export function useInvite(workspaceId: string | undefined) {
  const client = useQueryClient();
  return useSecretRequest(
    (input: { email: string; role: Workspace['role'] }) =>
      inviteMember({ organizationId: workspaceId as string, ...input }),
    { onSuccess: () => client.invalidateQueries({ queryKey: ['auth', 'invitations'] }) },
  );
}

export function useCancelInvitation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (invitationId: string) => cancelInvitation(invitationId),
    onSuccess: () => client.invalidateQueries({ queryKey: ['auth', 'invitations'] }),
  });
}

export function useRemoveMember(workspaceId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (memberIdOrEmail: string) =>
      removeMember({ organizationId: workspaceId as string, memberIdOrEmail }),
    onSuccess: async () => {
      // Their open invitations to the workspace are cancelled with it. A first
      // read that is still on its way may be from before that: start again.
      const invitations = { queryKey: ['auth', 'invitations'] };
      await client.cancelQueries(invitations);
      await Promise.all([
        client.invalidateQueries({ queryKey: ['auth', 'members'] }),
        client.invalidateQueries(invitations),
      ]);
    },
  });
}

// ---------------------------------------------------------------------------
// Agents and connectors (ADR 0009)
// ---------------------------------------------------------------------------

export const CONNECTORS_KEY = ['auth', 'connectors'] as const;

export type { Connector };

export function useConnectors() {
  return useQuery<ConnectorsResponse>({ queryKey: CONNECTORS_KEY, queryFn: listConnectors });
}

export function useRevokeConnector() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof revokeConnector>[0]) => revokeConnector(input),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: CONNECTORS_KEY }),
        client.invalidateQueries({ queryKey: ['event-subscriptions'] }),
      ]);
    },
  });
}

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

export const API_KEYS_KEY = ['api-keys'] as const;

export function useApiKeys(enabled: boolean) {
  return useQuery({
    queryKey: API_KEYS_KEY,
    queryFn: async () => unwrap(await api.GET('/v1/api-keys', {})),
    // Owner-only. Asking as a member is a 403 the screen already knows about,
    // so it is not asked.
    enabled,
  });
}

export function useRevokeApiKey() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) =>
      unwrap(await api.DELETE('/v1/api-keys/{id}', { params: { path: { id } } })),
    // Revoking a key also ends the subscriptions made with it.
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: API_KEYS_KEY }),
        client.invalidateQueries({ queryKey: ['event-subscriptions'] }),
      ]),
  });
}

export function useUpdateMemberRole(workspaceId: string | undefined) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { memberId: string; role: Workspace['role'] }) =>
      updateMemberRole({ organizationId: workspaceId as string, ...input }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['auth', 'members'] });
      await client.invalidateQueries({ queryKey: SESSION_KEY });
    },
  });
}

export function useReconnectConnector() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: { client_id: string; grant_id: string }) =>
      unwrap(await api.POST('/v1/agent-connections/reconnect', { body: input })),
    onSuccess: () => client.invalidateQueries({ queryKey: CONNECTORS_KEY }),
  });
}
