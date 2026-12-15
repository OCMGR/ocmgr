import { configureEgress } from '@ocmgr/egress';
import { PieceInvocation } from '@ocmgr/pieces-runner';
import { afterEach, expect, it, vi } from 'vitest';
import { allPieceMappings } from '../src/catalogue.js';
import { createPieceConnector } from '../src/connector.js';
import { pieceSupportsPrivateEgressDeny } from '../src/egress.js';
import { invokePiece } from '../src/invoke.js';
import { callPiece } from '../src/runtime.js';

afterEach(() => configureEgress('allow'));

const rawPieces = allPieceMappings().filter((mapping) => mapping.id === 'postgres');

it.each(rawPieces)(
  'refuses $id verification and actions before handing credentials to a raw-network piece',
  async (mapping) => {
    configureEgress('deny');
    const invoke = vi.fn();
    for (const kind of ['verify', 'action'] as const) {
      await expect(
        callPiece(
          mapping,
          {
            config: { enabled: true, host: '127.0.0.1' },
            credentials: { password: 'secret' },
            connectionId: 'connection',
            ingestRunId: 'run',
            now: () => new Date().toISOString(),
          },
          { kind },
          { invoke },
        ),
      ).rejects.toThrow('cannot enforce OCMGR_EGRESS_PRIVATE=deny');
      expect(
        await invokePiece({
          piecesDir: '/nonexistent',
          name: mapping.piece.name,
          version: mapping.piece.version,
          invocation: PieceInvocation.parse({ kind }),
        }),
      ).toEqual({ ok: false, error: 'sandbox' });
    }
    expect(invoke).not.toHaveBeenCalled();
  },
);

it('requires transport review of new packages and releases before permitting deny mode', () => {
  expect(pieceSupportsPrivateEgressDeny('@activepieces/piece-postgres', '0.3.1')).toBe(false);
  expect(pieceSupportsPrivateEgressDeny('@activepieces/piece-amazon-s3', '0.7.0')).toBe(true);
  expect(pieceSupportsPrivateEgressDeny('@activepieces/piece-amazon-s3', '0.7.1')).toBe(false);
  expect(pieceSupportsPrivateEgressDeny('@activepieces/piece-hubspot', '0.9.0')).toBe(true);
  expect(pieceSupportsPrivateEgressDeny('@activepieces/piece-hubspot', '0.9.1')).toBe(false);
  expect(pieceSupportsPrivateEgressDeny('@activepieces/piece-new', '1.0.0')).toBe(false);
});

it.each(rawPieces)(
  'says why $id connection verification is refused under deny, instead of a generic failure',
  async (mapping) => {
    configureEgress('deny');
    const invoke = vi.fn();
    const result = await createPieceConnector(mapping, { invoke }).verify({
      config: { enabled: true, host: '127.0.0.1', database: 'DB' },
      credentials: { password: 'secret' },
      connectionId: 'connection',
      ingestRunId: 'run',
      now: () => new Date().toISOString(),
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('cannot enforce OCMGR_EGRESS_PRIVATE=deny');
    expect(result.message).not.toContain('secret');
    expect(invoke).not.toHaveBeenCalled();
  },
);
