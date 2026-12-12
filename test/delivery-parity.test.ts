import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { binding102 } from '../apps/api/src/v1/bindings/connections.js';
import { binding10, binding86 } from '../apps/api/src/v1/bindings/members.js';
import { previewTransaction } from '../packages/engine/src/preview.js';
import { destinationFrom } from '../packages/engine/src/routing/destinations.js';
import { DestinationCreateInput, DestinationPatch } from '../packages/events/src/destinations.js';
import { TOOL_DEFINITIONS } from '../packages/mcp/src/tools/index.js';
import { pieceMapping } from '../packages/pieces/host/src/catalogue.js';
import { pieceConfigSchema } from '../packages/pieces/host/src/connector.js';

// Boundary schemas and rollback control flow need no database or network.
describe('delivery parity contracts', () => {
  it('accepts object headers, retains encoded strings, and refuses routine-only filters', () => {
    const input = {
      type: 'webhook',
      topics: '*',
      config: { url: 'https://example.com/hook', custom_headers: { 'X-Trace': 'value' } },
    };
    expect(DestinationCreateInput.parse(input).config.custom_headers).toBe('{"X-Trace":"value"}');
    expect(
      DestinationPatch.parse({ config: { custom_headers: '{"X-Trace":"value"}' } }).config
        ?.custom_headers,
    ).toBe('{"X-Trace":"value"}');
    expect(DestinationCreateInput.safeParse({ ...input, filters: {} }).success).toBe(false);
    expect(DestinationPatch.safeParse({ config: { url: {} } }).success).toBe(false);
  });
  it('rejects malformed channel ids and Snowflake table collisions', () => {
    expect(() => destinationFrom({ destinationChannelId: 'not a channel' })).toThrow('channel id');
    expect(destinationFrom({ destinationChannelId: 'C0123456' })).toEqual({
      kind: 'channel',
      channelId: 'C0123456',
    });
    const schema = pieceConfigSchema(pieceMapping('piece:snowflake'));
    const config = {
      account: 'example',
      database: 'COMMUNITY',
      warehouse: 'COMPUTE_WH',
      table: 'OCMGR_MEMBERS',
    };
    expect(schema.safeParse({ ...config, organisations_table: 'ocmgr_members' }).success).toBe(
      false,
    );
    expect(
      schema.safeParse({ ...config, organisations_table: 'OCMGR_ORGANISATIONS' }).success,
    ).toBe(true);
  });
  it('passes dry-run request bodies to the shared schemas and refuses unknown keys', () => {
    const id = randomUUID();
    const ctx = { req: { param: () => id } } as never;
    for (const [binding, tool] of [
      [binding102, TOOL_DEFINITIONS.replay_inbound],
      [binding86, TOOL_DEFINITIONS.enrich_member],
    ] as const) {
      expect(tool.input.parse(binding.input(ctx, { dryRun: true }))).toMatchObject({
        id,
        dryRun: true,
      });
      expect(tool.input.safeParse(binding.input(ctx, { dryRnu: true } as never)).success).toBe(
        false,
      );
    }
    expect(TOOL_DEFINITIONS.run_backfill.input.parse({ id, dryRun: true })).toMatchObject({
      dryRun: true,
    });
    expect(
      TOOL_DEFINITIONS.send_routing_test.input.parse({ rule: id, dryRun: true }),
    ).toMatchObject({ dryRun: true });
    expect(TOOL_DEFINITIONS.enrich_members.input.safeParse({ limit: 10001 }).success).toBe(false);
    expect(
      TOOL_DEFINITIONS.update_routing_rule.input.parse({
        rule: id,
        destination_user_email: 'team@example.com',
      }),
    ).toMatchObject({ destination_user_email: 'team@example.com' });
    expect(TOOL_DEFINITIONS.list_events.input.safeParse({ topic: 'member.tagd' }).success).toBe(
      false,
    );
    expect(
      binding10.input(
        {
          req: { query: (key: string) => (key === 'connection' ? id : undefined) },
        } as never,
        {},
      ),
    ).toMatchObject({ connectionId: id });
  });
  it('rolls preview writes back, preserving the result and propagating refusals', async () => {
    let stored = 0;
    const run = async <T>(fn: (tx: never) => Promise<T>) => {
      const before = stored;
      try {
        return await fn({} as never);
      } catch (error) {
        stored = before;
        throw error;
      }
    };
    expect(
      await previewTransaction(run, async () => {
        stored++;
        return { count: stored };
      }),
    ).toEqual({ count: 1 });
    expect(stored).toBe(0);
    await expect(
      previewTransaction(run, async () => {
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');
  });
});
