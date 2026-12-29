import { activeWorkspace, useSession } from './session.js';

/** Fail closed while the session loads or the active membership is unavailable. */
export function useCanWrite(): boolean {
  const role = activeWorkspace(useSession().data)?.role;
  return role === 'owner' || role === 'member';
}

/** Whether this person may put a tag on somebody or take it off: `team` is an owner's to give. */
export function useCanTag(): (tag: string) => boolean {
  const role = activeWorkspace(useSession().data)?.role;
  return (tag) => role === 'owner' || (role === 'member' && tag.trim().toLowerCase() !== 'team');
}
