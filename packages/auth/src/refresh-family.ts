import { AsyncLocalStorage } from 'node:async_hooks';
import type { DBAdapter, Where } from 'better-auth';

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

type GrantFamily = RefreshFamily & { referenceId: string };

const TOKEN_MODELS = ['oauthAccessToken', 'oauthRefreshToken'];

/** Whether `where` is exactly these conditions, all joined with AND, in any order. */
function isExactly(where: Where[], expected: Where[]): boolean {
  return (
    where.length === expected.length &&
    where.every(
      (c) => (c.connector ?? 'AND') === 'AND' && (c.mode ?? 'sensitive') === 'sensitive',
    ) &&
    expected.every((wanted) =>
      where.some(
        (condition) =>
          condition.field === wanted.field &&
          condition.value === wanted.value &&
          (condition.operator ?? 'eq') === (wanted.operator ?? 'eq'),
      ),
    )
  );
}

/** Deletes that already name one authorization code's or one refresh token's rows. */
function namesOneGrantsTokens(model: string, where: Where[]): boolean {
  const value = where[0]?.value;
  if (typeof value !== 'string' || value === '') return false;
  return (
    isExactly(where, [{ field: 'authorizationCodeId', value }]) ||
    (model === 'oauthAccessToken' && isExactly(where, [{ field: 'refreshId', value }]))
  );
}

/** A delete of one row by its ID or stored token. */
function namesOneToken(where: Where[]): boolean {
  const value = where[0]?.value;
  if (typeof value !== 'string' || value === '') return false;
  return (
    isExactly(where, [{ field: 'id', value }]) || isExactly(where, [{ field: 'token', value }])
  );
}

/** The provider's own family delete, for the token this request presented. */
function isFamilyDelete(model: string, where: Where[], family: RefreshFamily): boolean {
  return isExactly(where, [
    { field: 'clientId', value: family.clientId },
    { field: 'userId', value: family.userId },
    ...(model === 'oauthAccessToken'
      ? [{ field: 'refreshId', operator: 'ne' as const, value: null }]
      : []),
  ]);
}

type Adapter = Pick<DBAdapter, 'findOne' | 'findMany' | 'delete' | 'deleteMany'>;

/**
 * The provider invalidates refresh families by (client, user). OCMGR has an
 * independent consent lifetime per workspace, named by referenceId, so that
 * pair is too broad. Scope the refresh reads, the refresh delete and the delete
 * of opaque access tokens that came from a refresh token to the token the
 * provider just read.
 *
 * Everything else fails closed: a bulk delete of tokens that is neither that
 * family delete for that token nor already limited to one authorization code or
 * one refresh token is refused, so a provider upgrade that changes the shape
 * breaks the replay tests instead of ending another workspace's grant.
 * A legacy token without a grant identity can only invalidate its own row;
 * such tokens already fail the access-token claim hook and require reconnecting.
 */
export function scopeRefreshFamilies<A extends Adapter>(
  adapter: A,
  endGrant: (family: GrantFamily) => Promise<void>,
  deleteLinkedAccess: (family: GrantFamily) => Promise<number>,
): A {
  const findOne = adapter.findOne;
  const findMany = adapter.findMany;
  const deleteOne = adapter.delete;
  const deleteMany = adapter.deleteMany;
  adapter.findOne = (async (data: Parameters<A['findOne']>[0]) => {
    const result = await findOne<RefreshFamily>(data);
    const request = requests.getStore();
    if (
      data.model === 'oauthRefreshToken' &&
      request !== undefined &&
      request.family === undefined &&
      data.where.some((condition) => condition.field === 'token') &&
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
  const scoped = <T extends { model: string; where?: Where[] | undefined }>(data: T): T => {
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
  // The Drizzle adapter's `delete` removes every matching row, not just one.
  adapter.delete = (async (data: Parameters<A['delete']>[0]) => {
    if (TOKEN_MODELS.includes(data.model) && !namesOneToken(data.where))
      throw new Error(`refused an unrecognised delete of ${data.model}`);
    return deleteOne(data);
  }) as A['delete'];
  adapter.deleteMany = (async (data: Parameters<A['deleteMany']>[0]) => {
    if (!TOKEN_MODELS.includes(data.model)) return deleteMany(data);
    const { where } = data;
    if (namesOneGrantsTokens(data.model, where)) return deleteMany(data);
    const family = requests.getStore()?.family;
    if (family === undefined || !isFamilyDelete(data.model, where, family))
      throw new Error(`refused an unrecognised bulk delete of ${data.model}`);
    if (family.referenceId) {
      const grant = { ...family, referenceId: family.referenceId };
      // A rotation can have committed its CAS but not inserted its successor.
      // Ending the immutable consent lifetime fences that late row, its JWT,
      // and pending authorization codes through the existing live-grant checks.
      // The provider's deletes share no transaction, so this comes before the
      // first of them: whichever one fails, the family can't refresh again.
      await endGrant(grant);
      if (data.model === 'oauthAccessToken') return deleteLinkedAccess(grant);
    }
    const scope: Where = family.referenceId
      ? { field: 'referenceId', value: family.referenceId }
      : { field: data.model === 'oauthRefreshToken' ? 'id' : 'refreshId', value: family.id };
    return deleteMany({ ...data, where: [...where, scope] });
  }) as A['deleteMany'];
  return adapter;
}
