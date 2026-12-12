import { useState } from 'react';
import type { Workspace } from '../../api/auth.js';
import {
  useCancelInvitation,
  useInvitations,
  useInvite,
  useRemoveMember,
  useSession,
  useUpdateMemberRole,
  useWorkspaceMembers,
} from '../../api/session.js';
import { useToast } from '../../ui/Toast.js';

export function useMembershipSettings({
  workspaceId,
  isOwner,
}: {
  workspaceId: string | undefined;
  isOwner: boolean;
}) {
  const updateRole = useUpdateMemberRole(workspaceId);
  const session = useSession();
  const members = useWorkspaceMembers(isOwner ? workspaceId : undefined);
  const invitations = useInvitations(isOwner ? workspaceId : undefined);
  const invite = useInvite(workspaceId);
  const cancel = useCancelInvitation();
  const remove = useRemoveMember(workspaceId);
  const toast = useToast();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Workspace['role']>('member');
  const [removing, setRemoving] = useState<string | null>(null);
  return {
    updateRole,
    session,
    members,
    invitations,
    invite,
    cancel,
    remove,
    toast,
    email,
    setEmail,
    role,
    setRole,
    removing,
    setRemoving,
  };
}
