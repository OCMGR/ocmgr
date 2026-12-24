import { AsyncLocalStorage } from 'node:async_hooks';

interface RefreshFamily {
  id: string;
  clientId: string;
  userId: string;
  referenceId: string | null;
}

const requests = new AsyncLocalStorage<{ family?: RefreshFamily }>();

/** A token lookup belongs to this request, never the next concurrent client. */
export function withRefreshFamily<T>(fn: () => T): T {
  return requests.run({}, fn);
}

type Adapter = {
  findOne: <T>(data: { model: string; where: never[] }) => Promise<T | null>;
  findMany: <T>(data: { model: string; where?: never[] }) => Promise<T[]>;
  deleteMany: (data: { model: string; where: never[] }) => Promise<number>;
};

/**
 * The provider invalidates refresh families by (client, user). OCMGR has an
 * independent consent lifetime per workspace, named by referenceId, so that
 * pair is too broad. Scope both the refresh-id read (whose IDs select opaque
 * access tokens) and the refresh delete to the token the provider just read.
 *
 * Keep its original predicates too: the RFC7009 revoked-token branch can reach
 * cleanup before comparing the requesting client to the token's client. The
 * intersection then matches nothing instead of deleting either client's grant.
 * A legacy token without a grant identity can only invalidate its own row;
 * such tokens already fail the access-token claim hook and require reconnecting.
 */
export function scopeRefreshFamilies<A extends Adapter>(
  adapter: A,
  endGrant: (family: RefreshFamily) => Promise<void>,
): A {
  const findOne = adapter.findOne;
  const findMany = adapter.findMany;
  const deleteMany = adapter.deleteMany;
  adapter.findOne = (async (data: Parameters<A['findOne']>[0]) => {
    const result = await findOne<RefreshFamily>(data);
    const request = requests.getStore();
    if (
      data.model === 'oauthRefreshToken' &&
      request !== undefined &&
      request.family === undefined &&
      data.where.some((condition: { field: string }) => condition.field === 'token') &&
      result !== null
    ) {
      request.family = {
        id: result.id,
        clientId: result.clientId,
        userId: result.userId,
        referenceId: result.referenceId,
      };
    }
    return result;
  }) as A['findOne'];
  const scoped = <T extends { model: string; where?: never[] }>(data: T): T => {
    const family = requests.getStore()?.family;
    if (data.model !== 'oauthRefreshToken' || family === undefined) return data;
    return {
      ...data,
      where: [
        ...(data.where ?? []),
        { field: 'clientId', value: family.clientId },
        { field: 'userId', value: family.userId },
        family.referenceId
          ? { field: 'referenceId', value: family.referenceId }
          : { field: 'id', value: family.id },
      ],
    };
  };
  adapter.findMany = ((data: Parameters<A['findMany']>[0]) =>
    findMany(scoped(data))) as A['findMany'];
  adapter.deleteMany = (async (data: Parameters<A['deleteMany']>[0]) => {
    const family = requests.getStore()?.family;
    // Only the provider's actual family invalidation has exactly these two
    // equality predicates. Ordinary token deletion, logout and wrong-client
    // revocation must not turn a token lookup into authority over a consent.
    const where = data.where as {
      field: string;
      value: unknown;
      operator?: string;
      connector?: string;
    }[];
    if (
      data.model === 'oauthRefreshToken' &&
      family?.referenceId &&
      where.length === 2 &&
      where.every(
        (condition) =>
          (condition.operator === undefined || condition.operator === 'eq') &&
          (condition.connector === undefined || condition.connector === 'AND'),
      ) &&
      where.some(
        (condition) => condition.field === 'clientId' && condition.value === family.clientId,
      ) &&
      where.some((condition) => condition.field === 'userId' && condition.value === family.userId)
    ) {
      // A rotation can have committed its CAS but not inserted its successor.
      // Ending the immutable consent lifetime fences that late row, its JWT,
      // and pending authorization codes through the existing live-grant checks.
      await endGrant(family);
    }
    return deleteMany(scoped(data));
  }) as A['deleteMany'];
  return adapter;
}
