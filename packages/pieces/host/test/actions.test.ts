import { describe, expect, it } from 'vitest';
import { actionMappingById, invokeGatewayPieceAction } from '../src/actions.js';

describe('reviewed gateway action runner', () => {
  const mapping = actionMappingById('hubspot-contacts');
  const ctx = {
    connectionId: 'test',
    ingestRunId: 'test',
    config: { enabled: true },
    credentials: { access_token: 'fixture-only', clientSecret: 'must-not-reach-child' },
    now: () => new Date().toISOString(),
  };
  it('uses the sink subprocess path and projects only the piece auth', async () => {
    const action = mapping.actions[0];
    if (!action) throw new Error('Missing action');
    const result = await invokeGatewayPieceAction(mapping.id, action, action.props, ctx, {
      invoke: async (piece, call, timeout) => {
        expect(piece.piece.version).toBe('0.9.0');
        expect(call).toMatchObject({
          kind: 'action',
          name: 'custom_api_call',
          auth: { access_token: 'fixture-only' },
          propsValue: { followRedirects: false, timeout: 30 },
        });
        expect(JSON.stringify(call)).not.toContain('must-not-reach-child');
        expect(timeout).toBe(30000);
        return { ok: true, result: { status: 201, body: { id: '123' } }, store: {} };
      },
    });
    expect(result.content[0]?.text).toContain('123');
  });
  it('fails closed on host errors, unsuccessful status and oversized envelopes', async () => {
    const action = mapping.actions[0];
    if (!action) throw new Error('Missing action');
    await expect(
      invokeGatewayPieceAction(mapping.id, action, action.props, ctx, {
        invoke: async () => ({ ok: false, error: 'timeout' }),
      }),
    ).rejects.toThrow();
    for (const result of [{ status: 500 }, '"'.repeat(600000)])
      await expect(
        invokeGatewayPieceAction(mapping.id, action, action.props, ctx, {
          invoke: async () => ({ ok: true, result, store: {} }),
        }),
      ).rejects.toThrow();
  });
});
