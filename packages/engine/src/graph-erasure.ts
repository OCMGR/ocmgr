import type { TenantTx } from '@ocmgr/db';
import { erasedGuard } from './erasedGuard.js';

export const erasedGraphMembers = (tx: TenantTx, memberIds: Iterable<string>) =>
  erasedGuard(tx, memberIds, 'drop');

export const assertGraphMembersNotErased = (tx: TenantTx, memberIds: Iterable<string>) =>
  erasedGuard(tx, memberIds);
