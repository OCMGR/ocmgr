import { describe, expect, it, vi } from 'vitest';
import { scopeRefreshFamilies, withRefreshFamily } from '../src/refresh-family.js';

type Data = {
  model: string;
  where: { field: string; value: unknown; operator?: string; connector?: string }[];
};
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
  it('leaves deletes that name one refresh token or authorization code alone', async () => {
    const { deleted, endGrant, read, remove } = fixture('grant');
    const narrow = [
      { model: 'oauthAccessToken', where: [eq('refreshId', 'refresh')] },
      { model: 'oauthAccessToken', where: [eq('authorizationCodeId', 'code')] },
      { model: 'oauthRefreshToken', where: [eq('authorizationCodeId', 'code')] },
      { model: 'session', where: [eq('userId', 'user')] },
    ];
    for (const data of narrow) await remove(data);
    await withRefreshFamily(async () => {
      await read();
      for (const data of narrow) await remove(data);
    });
    expect(deleted).toEqual([...narrow, ...narrow]);
    expect(endGrant).not.toHaveBeenCalled();
  });
  it('refuses a family delete when no token was read for it', async () => {
    const { deleted, endGrant, remove } = fixture('grant');
    for (const data of [accessTokens, refreshTokens]) {
      await expect(remove(data)).rejects.toThrow('refused an unrecognised bulk delete');
      await expect(withRefreshFamily(() => remove(data))).rejects.toThrow('refused');
    }
    expect(deleted).toEqual([]);
    expect(endGrant).not.toHaveBeenCalled();
  });
  const [client, user, linked] = accessTokens.where as [
    Data['where'][number],
    Data['where'][number],
    Data['where'][number],
  ];
  it.each<[string, Data]>([
    ['no conditions', { model: 'oauthAccessToken', where: [] }],
    ['only the person', { model: 'oauthRefreshToken', where: [user] }],
    ['access tokens without the refresh condition', { ...accessTokens, where: [client, user] }],
    ['an extra condition', { ...refreshTokens, where: [client, user, eq('revoked', null)] }],
    ['a repeated condition', { ...refreshTokens, where: [client, client] }],
    ['another client', { ...refreshTokens, where: [eq('clientId', 'other'), user] }],
    ['another person', { ...accessTokens, where: [client, eq('userId', 'other'), linked] }],
    ['another operator', { ...refreshTokens, where: [client, { ...user, operator: 'ne' }] }],
    ['an OR', { ...refreshTokens, where: [client, { ...user, connector: 'OR' }] }],
    [
      'a different refresh value',
      { ...accessTokens, where: [client, user, { ...linked, value: 'x' }] },
    ],
    ['a null refresh token', { model: 'oauthAccessToken', where: [eq('refreshId', null)] }],
    ['any linked token', { model: 'oauthAccessToken', where: [linked] }],
    [
      'a list of codes',
      {
        model: 'oauthRefreshToken',
        where: [{ field: 'authorizationCodeId', operator: 'in', value: ['a'] }],
      },
    ],
    [
      'a pattern of codes',
      {
        model: 'oauthRefreshToken',
        where: [{ field: 'authorizationCodeId', operator: 'contains', value: 'a' }],
      },
    ],
  ])('refuses %s', async (_label, data) => {
    const { deleted, endGrant, read, remove } = fixture('grant');
    await withRefreshFamily(async () => {
      await read();
      await expect(remove(data)).rejects.toThrow('refused an unrecognised bulk delete');
    });
    expect(deleted).toEqual([]);
    expect(endGrant).not.toHaveBeenCalled();
  });
});
