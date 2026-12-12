import { ApiError } from './client.js';

export interface ThreadMessage {
  id: string;
  type?: number;
  channel_id?: string;
  guild_id?: string;
  thread?: { id: string; type: number; parent_id?: string };
  message_reference?: {
    type?: number;
    message_id?: string;
    channel_id?: string;
    guild_id?: string;
  };
}

/** Resolve reply chains within a public channel, never following cross-channel references. */
export function messageThreads(
  guild: string,
  channel: string,
  rows: readonly ThreadMessage[],
  read: (id: string) => Promise<ThreadMessage>,
) {
  const known = new Map(rows.map((row) => [row.id, row]));
  let remaining = 100;
  return async (message: ThreadMessage): Promise<string | undefined> => {
    const seen = new Set<string>();
    let row = message;
    for (let depth = 0; depth < 100; depth++) {
      if (seen.has(row.id)) return undefined;
      seen.add(row.id);
      if (
        (row.channel_id && row.channel_id !== channel) ||
        (row.guild_id && row.guild_id !== guild)
      )
        return undefined;
      // Message and thread snowflakes are globally unique. A native thread
      // started from a message has that message's ID, so retain the same key
      // before and after creation (replays do not rewrite populated refs).
      if ((row.type ?? 0) === 0) return `discord:thread:${row.id}`;
      const ref = row.message_reference;
      if (
        row.type !== 19 ||
        !ref?.message_id ||
        (ref.type ?? 0) !== 0 ||
        ref.channel_id !== channel ||
        (ref.guild_id && ref.guild_id !== guild)
      )
        return undefined;
      const cached = known.get(ref.message_id);
      if (cached) {
        row = cached;
        continue;
      }
      if (remaining-- <= 0) return undefined;
      try {
        row = await read(ref.message_id);
      } catch (error) {
        if (error instanceof ApiError && [403, 404].includes(error.status)) return undefined;
        throw error;
      }
      if (row.id !== ref.message_id) throw new Error('Discord returned a mismatched reply parent.');
      known.set(row.id, row);
    }
    return undefined;
  };
}
