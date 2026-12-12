import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { BettermodeConfig } from '../src/config.js';
import { postThread } from '../src/thread-ref.js';

const ctx: ConnectorContext<BettermodeConfig> = {
  config: BettermodeConfig.parse({ networkId: 'n', spaceIds: ['s'] }),
  connectionId: 'c',
  ingestRunId: 'r',
  credentials: {},
  now: () => '2026-10-30T00:00:00Z',
};
const post = (id: string, repliedToId?: string) => ({
  id,
  networkId: 'n',
  spaceId: 's',
  repliedToId,
});
describe('Bettermode conversation roots', () => {
  it('joins posts, nested replies, and reactions to the original post', async () => {
    const read = vi.fn(async (id: string) =>
      id === 'reply' ? post('reply', 'root') : post('root'),
    );
    expect(await postThread(ctx, 'root', read, [post('root')])).toBe('bettermode:post:root');
    expect(await postThread(ctx, 'nested', read, [post('nested', 'reply')])).toBe(
      'bettermode:post:root',
    );
    expect(await postThread(ctx, 'reply', read)).toBe('bettermode:post:root');
  });
  it('does not follow an excluded space or invent a root for a removed post', async () => {
    const read = vi.fn(async () => null);
    expect(
      await postThread(ctx, 'reply', read, [{ ...post('reply'), spaceId: 'private' }]),
    ).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(await postThread(ctx, 'gone', read)).toBeUndefined();
  });
  it('rejects cycles and mismatched parent/network responses', async () => {
    await expect(
      postThread(ctx, 'one', async () => post('two', 'one'), [post('one', 'two')]),
    ).rejects.toThrow('cycle');
    await expect(postThread(ctx, 'one', async () => post('wrong'))).rejects.toThrow('mismatch');
    await expect(
      postThread(ctx, 'one', async () => ({ ...post('one'), networkId: 'other' })),
    ).rejects.toThrow('network');
  });
});
