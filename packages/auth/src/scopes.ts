import type { ApiScope, OrganisationRole } from '@ocmgr/db';

/** Session scope ceiling. API grants() expands admin/write implications. */
export function scopesForRole(role: OrganisationRole): ApiScope[] {
  return role === 'owner' ? ['admin'] : role === 'member' ? ['read', 'write'] : ['read'];
}
