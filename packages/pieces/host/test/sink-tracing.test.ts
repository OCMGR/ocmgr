import type { ConnectorContext } from '@ocmgr/core';
import { expect, it, vi } from 'vitest';
import { memorySpans } from '../../../telemetry/test/spans.js';
import { pieceMapping } from '../src/catalogue.js';
import type { PieceConfig } from '../src/connector.js';
import { invokeSinkAction, sinkMappingById } from '../src/sinks.js';

it.each([true, false])(
  'traces piece and batched warehouse actions without arguments (enabled=%s)',
  async (enabled) => {
    const spans = memorySpans();
    if (!enabled) await spans.shutdown();
    vi.stubEnv('OCMGR_EGRESS_PRIVATE', 'allow');
    const ctx: ConnectorContext<PieceConfig> = {
      connectionId: 'private-connection',
      ingestRunId: 'private-run',
      now: () => new Date().toISOString(),
      config: { enabled: true, host: 'warehouse.example', port: '5432', database: 'private-db' },
      credentials: {
        access_token: 'private-token',
        user: 'private-user',
        password: 'private-password',
      },
    };
    try {
      for (const id of ['hubspot', 'postgres']) {
        const sink = sinkMappingById(id);
        const invoke = vi.fn(async () => ({
          ok: true as const,
          result: { status: 200, body: {} },
          store: {},
        }));
        await invokeSinkAction(ctx, {
          sink,
          piece: pieceMapping(id),
          action: sink.sink.actions.upsert,
          tokens: { key: 'private-member', fields: { member_id: 'private-member' } },
          ...(id === 'postgres'
            ? { rows: [{ member_id: 'private-1' }, { member_id: 'private-2' }] }
            : {}),
          runtime: { invoke },
        });
        expect(invoke).toHaveBeenCalledOnce();
      }
      const collected = await spans.collect();
      expect(collected.map((s) => ({ name: s.name, attributes: s.attributes }))).toEqual(
        enabled
          ? [
              { name: 'sink.action', attributes: { 'sink.kind': 'crm', 'sink.batch.size': 1 } },
              {
                name: 'sink.action',
                attributes: { 'sink.kind': 'warehouse', 'sink.batch.size': 2 },
              },
            ]
          : [],
      );
      expect(JSON.stringify(collected)).not.toContain('private');
    } finally {
      vi.unstubAllEnvs();
      if (enabled) await spans.shutdown();
    }
  },
);
