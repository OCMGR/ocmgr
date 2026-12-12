/**
 * A HubSpot account that holds every property a mapping writes, for tests that
 * verify a HubSpot sink.
 *
 * `verify` reads the key property (`.body.name` …) and then the object's whole
 * property list (`.body.results`). A fake that answers every call with one body
 * answers both when the body carries both, so a test about something else need
 * not route by path.
 */
import {
  declaredSinkPropertyTypes,
  sinkMappingById,
  sinkWrittenProperties,
} from '@ocmgr/pieces-host';

export function withProperties<T extends Record<string, unknown>>(
  mappingId: string,
  body: T,
): T & { results: { name: string; type: string }[] } {
  const mapping = sinkMappingById(mappingId);
  const types = declaredSinkPropertyTypes(mapping);
  return {
    ...body,
    results: sinkWrittenProperties(mapping).map((name) => ({
      name,
      type: types.get(name) ?? 'string',
    })),
  };
}
