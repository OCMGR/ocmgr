import type { Identity, Observation, ObservationField, SourceKind } from '../src/types.js';

export type ObsSpec = [
  field: ObservationField,
  value: string,
  opts?: { verified?: boolean; at?: string },
];

let seq = 0;

/** Build an identity with observations, deterministic ids. */
export function ident(
  id: string,
  source: SourceKind,
  obs: ObsSpec[],
  extra: Partial<Pick<Identity, 'memberId' | 'externalId' | 'connectionId'>> = {},
): Identity {
  const observations: Observation[] = obs.map(([field, value, o]) => {
    seq += 1;
    return {
      id: `${id}-obs-${seq}`,
      identityId: id,
      field,
      value,
      valueNorm: value.trim().toLowerCase(),
      verified: o?.verified ?? false,
      observedAt: o?.at ?? '2026-01-01T00:00:00Z',
      ingestRunId: 'run-1',
    };
  });
  return {
    id,
    connectionId: extra.connectionId ?? `conn-${source}`,
    sourceKind: source,
    externalId: extra.externalId ?? id,
    observations,
    ...(extra.memberId !== undefined ? { memberId: extra.memberId } : {}),
  };
}
