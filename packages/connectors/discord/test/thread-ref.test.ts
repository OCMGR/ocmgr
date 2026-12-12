import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/client.js';
import { messageThreads, type ThreadMessage } from '../src/thread-ref.js';

const root = { id: '1', type: 0 };
const reply = (id: string, parent: string): ThreadMessage => ({
  id,
  type: 19,
  message_reference: { message_id: parent, channel_id: '10', guild_id: 'g' },
});
describe('Discord conversation roots', () => {
  it('resolves nested replies across pages and caches parent lookups', async () => {
    const read = vi.fn(async (id: string) => (id === '2' ? reply('2', '1') : root));
    const resolve = messageThreads('g', '10', [], read);
    expect(await resolve(reply('3', '2'))).toBe('discord:thread:1');
    expect(await resolve(reply('4', '2'))).toBe('discord:thread:1');
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('handles newest-first pages without network calls', async () => {
    const read = vi.fn();
    const resolve = messageThreads('g', '10', [reply('3', '2'), reply('2', '1'), root], read);
    for (const m of [root, reply('2', '1'), reply('3', '2')])
      expect(await resolve(m)).toBe('discord:thread:1');
    expect(read).not.toHaveBeenCalled();
  });
  it('does not invent roots for cycles, cross-channel replies, or missing parents', async () => {
    const read = vi.fn(async () => {
      throw new ApiError(404);
    });
    const resolve = messageThreads('g', '10', [reply('1', '2'), reply('2', '1')], read);
    expect(await resolve(reply('1', '2'))).toBeUndefined();
    expect(
      await resolve({
        ...reply('3', '4'),
        message_reference: { message_id: '4', channel_id: 'private' },
      }),
    ).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(await resolve(reply('3', '4'))).toBeUndefined();
  });
  it('keeps a message and its replies grouped when a native thread starts later', async () => {
    const before = messageThreads('g', '10', [root], vi.fn());
    const started = { ...root, thread: { id: '1', type: 11, parent_id: '10' } };
    const after = messageThreads('g', '10', [started], vi.fn());
    const initial = await before(root);
    expect(initial).toBe('discord:thread:1');
    expect(await before(reply('2', '1'))).toBe(initial);
    expect(await after(started)).toBe(initial);
    expect(await after(reply('3', '1'))).toBe(initial);
  });
  it('joins a thread starter to its native thread', async () => {
    expect(
      await messageThreads(
        'g',
        '10',
        [],
        vi.fn(),
      )({ ...root, thread: { id: '1', type: 11, parent_id: '10' } }),
    ).toBe('discord:thread:1');
  });
});
