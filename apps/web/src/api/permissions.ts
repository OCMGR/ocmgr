import { activeWorkspace, useSession } from './session.js';

/** Fail closed while the session loads or the active membership is unavailable. */
export function useCanWrite(): boolean {
  const role = activeWorkspace(useSession().data)?.role;
  return role === 'owner' || role === 'member';
}
