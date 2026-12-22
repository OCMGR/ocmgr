import { describe, expect, it, vi } from 'vitest';
import { scopeRefreshFamilies, withRefreshFamily } from '../src/refresh-family.js';

type Data = { model: string; where: { field: string; value: unknown; operator?: string }[] };
const eq = (field: string, value: unknown) => ({ field, value });
/** The exact deletes `@better-auth/oauth-provider` makes to end a refresh family. */
const accessTokens: Data = {
  model: 'oauthAccessToken',
  where: [
    eq('clientId', 'client'),
    eq('userId', 'user'),
    { field: 'refreshId', operator: 'ne', value: null },
  ],
};
const refreshTokens: Data = {
  model: 'oauthRefreshToken',
  where: [eq('clientId', 'client'), eq('userId', 'user')],
};

function fixture(referenceId: string | null) {
  const deleted: Data[] = [];
  const endGrant = vi.fn(async () => undefined);
  const adapter = scopeRefreshFamilies(
    {
      findOne: async <T>(_data: { model: string; where: never[] }) =>
        ({ id: 'refresh', clientId: 'client', userId: 'user', referenceId }) as T,
      findMany: async <T>() => [] as T[],
      deleteMany: async (data: { model: string; where: never[] }) => {
        deleted.push(data);
        return 0;
      },
    },
    endGrant,
  );
  const read = () =>
    adapter.findOne({ model: 'oauthRefreshToken', where: [eq('token', 'hash')] as never[] });
  const remove = (data: Data) => adapter.deleteMany(data as never);
  return { deleted, endGrant, read, remove };
}

describe('refresh family scope', () => {
  it("ends only the replayed grant's access and refresh tokens", async () => {
    const { deleted, endGrant, read, remove } = fixture('grant');
    await withRefreshFamily(async () => {
      await read();
      await remove(accessTokens);
      await remove(refreshTokens);
    });
    expect(deleted).toHaveLength(2);
    for (const data of deleted) expect(data.where).toContainEqual(eq('referenceId', 'grant'));
    expect(endGrant).toHaveBeenCalledOnce();
  });
  it('limits a token without a grant to its own rows', async () => {
    const { deleted, endGrant, read, remove } = fixture(null);
    await withRefreshFamily(async () => {
      await read();
      await remove(accessTokens);
      await remove(refreshTokens);
    });
    expect(deleted[0]?.where).toContainEqual(eq('refreshId', 'refresh'));
    expect(deleted[1]?.where).toContainEqual(eq('id', 'refresh'));
    expect(endGrant).not.toHaveBeenCalled();
  });
  it('leaves every other access token delete alone', async () => {
    const { deleted, read, remove } = fixture('grant');
    const one = { model: 'oauthAccessToken', where: [eq('refreshId', 'refresh')] };
    await withRefreshFamily(async () => {
      await remove(accessTokens);
      await read();
      await remove(one);
    });
    expect(deleted).toEqual([accessTokens, one]);
  });
});
