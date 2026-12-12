/**
 * The pinned pieces, installed from npm and loaded in the real sandbox.
 *
 * Opt-in — `OCMGR_PIECES_LIVE=1 pnpm --filter @ocmgr/pieces-host test` — because
 * it reaches the registry, and a unit suite that needs the internet is a unit
 * suite that fails on a train. The image build runs the same checks and is where
 * they gate a release: `preinstall.ts` installs every pin and refuses one that
 * cannot be described, and `image-check.ts` proves the app user can load it.
 *
 * Running this after changing a pin catches published bundles that throw on
 * load without waiting for a `docker build`.
 *
 * It checks what the catalogue *claims*: that the package installs at its
 * reviewed digest, that its licences pass the gate over the whole installed
 * tree, that it describes itself in a restricted child, and that every action a
 * mapping names is an action it actually has — the failure that otherwise waits
 * for a customer's first upsert.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSinkCatalogue } from '@ocmgr/connector-catalogue';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pieceMappings, sinkPieceMappings } from '../src/catalogue.js';
import { installPiece } from '../src/install.js';
import { invokePiece } from '../src/invoke.js';
import { sinkActionNames } from '../src/sinks.js';

const live = process.env.OCMGR_PIECES_LIVE === '1';

describe.skipIf(!live)('every pinned piece loads at its reviewed pin', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ocmgr-pins-test-'));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const ingest = pieceMappings();
  const sinks = [...loadSinkCatalogue().byId.values()];

  /**
   * Every pin the repository has, read direction and write direction — one per
   * *package*, not one per mapping.
   *
   * A package can be named by two sink mappings: `salesforce` writes
   * Contacts and `salesforce-accounts` writes Accounts, through one installed
   * copy of one piece. `sinkPieceMappings()` is what picks the
   * representative, and using it here rather than a second rule is the point:
   * the thing installed by the image is the thing checked by this test. The
   * actions asked of it are the **union** of what every mapping naming that
   * package needs, because an action only one of them names is still an action
   * a customer's first upsert would discover was missing.
   */
  const pins = [
    ...ingest.map((m) => ({ id: m.id, piece: m, actions: m.piece.backfill.map((r) => r.action) })),
    // HubSpot is read *and* written by one installed copy; the ingest mapping
    // above is that copy, and a second install of it would prove nothing.
    // `sinkPieceMappings()` leaves out every package an ingest mapping pins.
    ...sinkPieceMappings().map((piece) => {
      const group = sinks.filter((s) => s.sink.piece === piece.piece.name);
      return {
        id: `sink ${group
          .map((s) => s.id)
          .sort()
          .join(' + ')}`,
        piece,
        actions: [...new Set(group.flatMap((s) => sinkActionNames(s)))],
      };
    }),
  ];

  it.each(pins.map((p) => [p.id, p] as const))(
    '%s: installs, describes and has the actions its mapping names',
    async (_id, pin) => {
      const installed = await installPiece(root, pin.piece);
      expect(installed.version).toBe(pin.piece.piece.version);
      // A dependency is allowed and is licence-reviewed, so the receipt names
      // every package rather than just the piece (ADR 0028).
      expect(installed.packages?.map((p) => p.name)).toContain(pin.piece.piece.name);

      const described = await invokePiece({
        piecesDir: root,
        name: pin.piece.piece.name,
        version: pin.piece.piece.version,
        invocation: { kind: 'describe', propsValue: {}, store: {} },
      });
      expect(described.ok, `${pin.id} cannot be loaded in the sandbox`).toBe(true);
      if (!described.ok) return;
      const metadata = described.result as {
        auth: { type: string }[];
        actions: { name: string }[];
      };
      expect(metadata.auth.map((a) => a.type)).toContain(pin.piece.piece.auth_type);
      const names = metadata.actions.map((a) => a.name);
      for (const action of pin.actions) {
        expect(names, `${pin.id} names an action this release does not have`).toContain(action);
      }
    },
    600_000,
  );
});
