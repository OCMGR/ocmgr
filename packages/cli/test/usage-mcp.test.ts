import type { createUsageWriter } from '@ocmgr/db';
import type { EventsClient } from '@ocmgr/events';
import { expect, it, vi } from 'vitest';
import { collectDestinationUsage } from '../src/usage.js';

it('meters MCP delivery against the original tenant event without changing destination identity', async () => {
  const workspace = '00000000-0000-4000-8000-000000000001';
  const event = '00000000-0000-4000-8000-000000000002';
  const recordDestinationSuccesses = vi.fn(async (_workspace: string, _rows: unknown) => {});
  const writer = { recordDestinationSuccesses } as unknown as ReturnType<typeof createUsageWriter>;
  const time = '2026-10-16T12:00:00Z';
  const client = {
    attempts: async () => ({
      attempts: [
        { eventId: event, destinationId: 'admin', time, status: 'success' },
        {
          eventId: `mcp.${workspace}.${event}.sub_agent`,
          destinationId: 'sub_agent',
          time,
          status: 'success',
        },
      ],
    }),
  } as unknown as EventsClient;
  await collectDestinationUsage(writer, client, workspace);
  expect(recordDestinationSuccesses).toHaveBeenCalledWith(workspace, [
    { eventId: event, destinationId: 'admin', sentAt: new Date(time) },
    { eventId: event, destinationId: 'sub_agent', sentAt: new Date(time) },
  ]);
});

it('collects separate principal tenants and retains the workspace identity for accounting', async () => {
  const { mcpTenantId } = await import('@ocmgr/events');
  const workspace = '00000000-0000-4000-8000-000000000001';
  const recordDestinationSuccesses = vi.fn(async (_workspace: string, _rows: unknown) => {});
  const attempts = vi.fn(async (_tenant: string, _options: unknown) => ({ attempts: [] }));
  await collectDestinationUsage(
    { recordDestinationSuccesses } as unknown as ReturnType<typeof createUsageWriter>,
    { attempts } as unknown as EventsClient,
    workspace,
    new Date(),
    ['api:a', 'api:a', 'user:b'],
  );
  expect(attempts.mock.calls.map((call) => call[0])).toEqual([
    workspace,
    mcpTenantId(workspace, 'api:a'),
    mcpTenantId(workspace, 'user:b'),
  ]);
  expect(recordDestinationSuccesses.mock.calls.every((call) => call[0] === workspace)).toBe(true);
});
