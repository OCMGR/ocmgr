import { join } from 'node:path';
import {
  builtinCatalogueDir,
  loadCatalogue,
  loadSinkCatalogue,
  type Mapping,
  type PieceHeader,
  type SinkMapping,
} from '@ocmgr/connector-catalogue';
import { sinkPieceMapping } from './sinks.js';
export type PieceMapping = Mapping & { piece: PieceHeader };
export function pieceMappings(): PieceMapping[] {
  return [...loadCatalogue(join(builtinCatalogueDir(), 'pieces')).byId.values()].map((mapping) => {
    if (!mapping.piece) throw new Error('Piece header required');
    return mapping as PieceMapping;
  });
}

/**
 * The write direction's pieces, as piece mappings.
 *
 * A piece named by any reviewed mapping, in either direction, is an
 * installable kind (ADR 0028). Salesforce, Snowflake, Postgres and S3 have
 * only sink mappings, but still need connection kinds to hold credentials.
 *
 * HubSpot is excluded here because `pieces/hubspot.yaml` already covers it. It
 * is read *and* written by one installed copy of one piece, and two mappings
 * claiming the same package is how two pins for it come apart.
 */
export function sinkPieceMappings(): PieceMapping[] {
  const ingest = pieceMappings();
  /*
   * **One connection kind per package, not per mapping**.
   *
   * Deduplicate against both the ingest catalogue and other sink mappings.
   * Otherwise `salesforce-accounts` would mint `piece:salesforce-accounts`
   * beside `piece:salesforce`; `connectorDescriptor` has no metadata for that
   * kind and would throw, taking `list_connectors` down on every surface.
   *
   * The representative of a package is chosen rather than stumbled upon: the
   * **member** mapping wins, because it is the one that carries the pin, the
   * licence review and the connection's own props (an organisation mapping
   * deliberately carries none of the three, so that one package has one
   * digest). Between two of the same subject the shorter id wins, which is the
   * plain package name — `salesforce` over `salesforce-accounts` — and ties
   * break lexicographically so the answer does not depend on directory order.
   */
  const byPackage = new Map<string, SinkMapping>();
  for (const sink of loadSinkCatalogue().byId.values()) {
    if (sink.sink.adapter) continue;
    if (ingest.some((p) => p.piece.name === sink.sink.piece)) continue;
    const held = byPackage.get(sink.sink.piece);
    if (held === undefined || preferredRepresentative(sink, held)) {
      byPackage.set(sink.sink.piece, sink);
    }
  }
  return [...byPackage.values()].map((sink) => sinkPieceMapping(sink));
}

/** Should `candidate` stand for its package instead of `held`? See above. */
function preferredRepresentative(candidate: SinkMapping, held: SinkMapping): boolean {
  if (candidate.subject !== held.subject) return candidate.subject === 'member';
  if (candidate.id.length !== held.id.length) return candidate.id.length < held.id.length;
  return candidate.id < held.id;
}

/** Every piece this repository has a reviewed mapping for, both directions. */
export function allPieceMappings(): PieceMapping[] {
  return [...pieceMappings(), ...sinkPieceMappings()];
}

export function pieceMapping(name: string): PieceMapping {
  const mapping = allPieceMappings().find(
    (m) => m.id === name || `piece:${m.id}` === name || m.piece.name === name,
  );
  if (!mapping) throw new Error('No reviewed mapping for this piece');
  return mapping;
}
