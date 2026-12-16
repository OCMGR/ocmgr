import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EnableDestinationInput, HeldSummary } from '../../events/src/destinations.js';
import { deliveryAttempts } from '../src/delivery-attempts.js';
import { TOOL_PRIVACY } from '../src/tool-privacy.js';
import {
  disable_destination,
  enable_destination,
  get_destination,
  list_destinations,
} from '../src/tools/events.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
describe('held enable contract across surfaces', () => {
  it('derives one schema for MCP, REST and CLI including both choices', () => {
    expect(z.toJSONSchema(enable_destination.input)).toEqual(
      z.toJSONSchema(EnableDestinationInput),
    );
    expect(enable_destination.input.parse({ id: 'one', held: 'deliver' })).toEqual({
      id: 'one',
      held: 'deliver',
    });
    expect(enable_destination.input.parse({ id: 'one', held: 'skip' })).toEqual({
      id: 'one',
      held: 'skip',
    });
    expect(enable_destination.route).toBe('POST /v1/destinations/{id}/enable');
    expect(enable_destination.cli).toBe('ocmgr events destination enable');
    const binding = read('../../../apps/api/src/v1/bindings/events.ts')
      .split('export const binding112')[1]
      ?.split('export const binding113')[0];
    expect(binding).toContain('...object(body');
    const cli = read('../../cli/src/commands/event-destinations.ts');
    // Formatting may wrap the call, so allow whitespace after `.option(`.
    expect(cli).toMatch(/\.option\(\s*'--held <choice>'/);
    expect(cli).toContain('EnableDestinationInput.parse');
  });
  it('classifies held as aggregate operational data on each destination view', () => {
    expect(TOOL_PRIVACY.get_destination.none).toMatch(/aggregate/);
    for (const tool of [get_destination, list_destinations]) {
      const json = JSON.stringify(z.toJSONSchema(tool.output));
      expect(json).toContain('keepHours');
      expect(json).toContain('oldestAt');
    }
    expect(
      HeldSummary.parse({ count: 7, oldestAt: new Date().toISOString(), keepHours: 72 }),
    ).toHaveProperty('count', 7);
  });
  it('shares degraded metadata and nullable history across REST, CLI and MCP views', () => {
    for (const tool of [
      get_destination,
      enable_destination,
      disable_destination,
      list_destinations,
    ]) {
      const json = JSON.stringify(z.toJSONSchema(tool.output));
      expect(json).toContain('deliveryDegraded');
      expect(json).toContain('history is unavailable');
      expect(tool.cli).toMatch(/^ocmgr events /);
      expect(tool.route).toContain('/v1/destinations');
    }
  });
  it('merges held history with remote and routine pages without dropping rows', async () => {
    const now = Date.now();
    const row = (id: string, offset: number) => ({
      id,
      eventId: id,
      destinationId: 'one',
      topic: 'member.created',
      status: 'failed' as const,
      time: new Date(now + offset).toISOString(),
      code: 'cancelled_by_disable',
      attemptNumber: null,
      manual: false,
    });
    const page = await deliveryAttempts(
      {},
      async () => ({ attempts: [row('routine', -3000)] }),
      async () => ({ attempts: [row('remote', -1000)] }),
      async () => ({ attempts: [row('held', -2000)] }),
    );
    expect(page.attempts.map((a) => a.id)).toEqual(['remote', 'held', 'routine']);
    expect(page.nextCursor).toBeUndefined();
  });
});
