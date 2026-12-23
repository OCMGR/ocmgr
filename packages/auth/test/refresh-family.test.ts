import type { DBAdapter } from 'better-auth';
import { describe, expect, it, vi } from 'vitest';
import { scopeRefreshFamilies, withRefreshFamily } from '../src/refresh-family.js';

type Data = Parameters<DBAdapter['deleteMany']>[0];
const eq = (field: string, value: string | null) => ({ field, value });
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
  const deleteLinkedAccess = vi.fn(async () => 1);
  const adapter = scopeRefreshFamilies(
    {
      findOne: async <T>(_data: Data) =>
        ({ id: 'refresh', clientId: 'client', userId: 'user', referenceId }) as T,
      findMany: async <T>() => [] as T[],
      deleteMany: async (data: Data) => {
        deleted.push(data);
        return 0;
      },
      delete: async (data: Data) => {
        deleted.push(data);
      },
    },
    endGrant,
    deleteLinkedAccess,
  );
  const read = () => adapter.findOne({ model: 'oauthRefreshToken', where: [eq('token', 'hash')] });
  const remove = (data: Data) => adapter.deleteMany(data);
  const removeOne = (data: Data) => adapter.delete(data);
  return { deleted, endGrant, deleteLinkedAccess, read, remove, removeOne };
}

describe('refresh family scope', () => {
  it("ends only the replayed grant's access and refresh tokens", async () => {
    const { deleted, endGrant, deleteLinkedAccess, read, remove } = fixture('grant');
    await withRefreshFamily(async () => {
      await read();
      await remove(accessTokens);
      await remove(refreshTokens);
      await remove(accessTokens);
    });
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.where).toContainEqual(eq('referenceId', 'grant'));
    expect(endGrant).toHaveBeenCalled();
    expect(deleteLinkedAccess).toHaveBeenCalledTimes(2);
    expect(deleteLinkedAccess).toHaveBeenCalledWith({
      id: 'refresh',
      clientId: 'client',
      userId: 'user',
      referenceId: 'grant',
    });
  });
  it('ends the grant before the first delete, so a failed one leaves nothing usable', async () => {
    const { deleted, endGrant, deleteLinkedAccess, read, remove } = fixture('grant');
    deleteLinkedAccess.mockImplementation(async () => {
      expect(endGrant).toHaveBeenCalledOnce();
      throw new Error('connection lost');
    });
    await withRefreshFamily(async () => {
      await read();
      await expect(remove(accessTokens)).rejects.toThrow('connection lost');
    });
    expect(endGrant).toHaveBeenCalledOnce();
    expect(deleted).toEqual([]);
  });
  it('limits a token without a grant to its own rows', async () => {
    const { deleted, endGrant, deleteLinkedAccess, read, remove } = fixture(null);
    await withRefreshFamily(async () => {
      await read();
      await remove(accessTokens);
      await remove(refreshTokens);
    });
    expect(deleted[0]?.where).toContainEqual(eq('refreshId', 'refresh'));
    expect(deleted[1]?.where).toContainEqual(eq('id', 'refresh'));
    expect(endGrant).not.toHaveBeenCalled();
    expect(deleteLinkedAccess).not.toHaveBeenCalled();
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
    [
      'case-insensitive token ID',
      {
        model: 'oauthAccessToken',
        where: [{ ...eq('refreshId', 'refresh'), mode: 'insensitive' }],
      },
    ],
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
  it('lets a single delete name only one token by ID or stored value', async () => {
    const { deleted, read, removeOne } = fixture('grant');
    const allowed = [
      { model: 'oauthAccessToken', where: [eq('id', 'access')] },
      { model: 'oauthAccessToken', where: [eq('token', 'hash')] },
      { model: 'oauthRefreshToken', where: [eq('id', 'refresh')] },
      { model: 'oauthConsent', where: [client, user] },
    ];
    const refused: Data[] = [
      accessTokens,
      refreshTokens,
      { model: 'oauthAccessToken', where: [] },
      { model: 'oauthAccessToken', where: [eq('refreshId', 'refresh')] },
      { model: 'oauthRefreshToken', where: [eq('id', null)] },
      { model: 'oauthRefreshToken', where: [{ ...eq('id', 'refresh'), operator: 'ne' }] },
      { model: 'oauthRefreshToken', where: [{ ...eq('token', 'hash'), mode: 'insensitive' }] },
    ];
    await withRefreshFamily(async () => {
      await read();
      for (const data of allowed) await removeOne(data);
      for (const data of refused)
        await expect(removeOne(data)).rejects.toThrow('refused an unrecognised delete');
    });
    expect(deleted).toEqual(allowed);
  });
});
