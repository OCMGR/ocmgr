/** Saved filter references are ids; names are an input and display vocabulary. */
import { type Expected, ExpectedConflictError, SegmentFilterError } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { MemberNotFoundError, SegmentNotFoundError } from './errors.js';
import { lowerNames } from './lower-names.js';
import { UnrecoverableMemberReferenceError } from './member-anchor.js';

type Ref = { id: string; name: string; lowered: string; deletedAt: Date | null };
type Mode = 'save' | 'read' | 'legacy';

/** A mapper is shared across a page; it queries each vocabulary only if used. */
export function filterReferences(tx: TenantTx, mode: Mode, labels?: Record<string, string>) {
  let tags: Ref[] | undefined;
  let segments: Ref[] | undefined;
  const values = async (
    raw: unknown[],
    kind: 'tag' | 'segment',
    path: string,
    outputLabels?: Record<string, string>,
  ) => {
    let refs: Ref[];
    if (kind === 'tag') {
      tags ??= await tx
        .select({
          id: schema.tags.id,
          name: schema.tags.name,
          lowered: sql<string>`lower(${schema.tags.name})`,
          deletedAt: schema.tags.deletedAt,
        })
        .from(schema.tags);
      refs = tags;
    } else {
      segments ??= await tx
        .select({
          id: schema.segments.id,
          name: schema.segments.name,
          lowered: sql<string>`lower(${schema.segments.name})`,
          deletedAt: schema.segments.deletedAt,
        })
        .from(schema.segments);
      refs = segments;
    }
    const nameOf = await lowerNames(
      tx,
      raw.filter((value) => typeof value === 'string').map((value) => value.trim()),
    );
    return raw.map((value, index) => {
      if (typeof value !== 'string') return value;
      const needle = nameOf(value.trim());
      // An id wins even when another label happens to be named like that id.
      const ref =
        refs.find((r) => r.id === needle) ?? refs.find((r) => !r.deletedAt && r.lowered === needle);
      if (!ref || (mode === 'save' && ref.deletedAt)) {
        if (mode === 'save')
          throw new SegmentFilterError([
            {
              path: `${path}[${index}]`,
              message:
                ref?.deletedAt != null
                  ? `the ${kind} "${ref.name}" is ${kind === 'tag' ? 'archived' : 'deleted'}; restore it or choose another`
                  : `unknown ${kind} "${value}"`,
            },
          ]);
        return value;
      }
      // An archived reference keeps its name on screen, marked, rather than
      // leaving a broken filter to show a bare uuid.
      if (outputLabels)
        outputLabels[ref.id] = ref.deletedAt
          ? `${ref.name} (${kind === 'tag' ? 'archived' : 'deleted'})`
          : ref.name;
      return ref.id;
    });
  };
  const walk = async (
    value: unknown,
    path: string,
    outputLabels?: Record<string, string>,
  ): Promise<unknown> => {
    if (Array.isArray(value)) {
      const out = [];
      for (const [index, child] of value.entries())
        out.push(await walk(child, `${path}[${index}]`, outputLabels));
      return out;
    }
    if (value === null || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      const at = path ? `${path}.${key}` : key;
      if (
        key === 'value' &&
        Array.isArray(child) &&
        ['contact.tags', 'organisation.tags', 'contact.segments'].includes(String(record.field))
      ) {
        out[key] = await values(
          child,
          record.field === 'contact.segments' ? 'segment' : 'tag',
          at,
          outputLabels,
        );
      } else if (
        (key === 'tags' || key === 'activity_tags' || key === 'organisation_tags') &&
        Array.isArray(child)
      ) {
        // SegmentDefinition's legacy tag list, compiled by legacyToFilter.
        out[key] = await values(child, 'tag', at, outputLabels);
      } else out[key] = await walk(child, at, outputLabels);
    }
    return out;
  };
  // A page shares the vocabulary cache, while each row receives only its own
  // display labels. Single-object callers keep their factory labels.
  return async <T>(value: T, path = '', outputLabels = labels): Promise<T> =>
    (await walk(value, path, outputLabels)) as T;
}

/**
 * A rename is the last save at which a legacy name still has its old meaning.
 * Pin those references before the name disappears, without changing versions,
 * membership timestamps or events. Ordinary reads remain read-only and saves
 * otherwise convert only the object being saved.
 */
export async function pinLegacyFilterReferences(tx: TenantTx): Promise<void> {
  const convert = filterReferences(tx, 'legacy');
  for (const table of [schema.sinks, schema.routingRules]) {
    const rows = await tx.select({ id: table.id, filter: table.filter }).from(table);
    for (const row of rows) {
      const filter = await convert(row.filter);
      if (JSON.stringify(filter) !== JSON.stringify(row.filter))
        await tx.update(table).set({ filter }).where(eq(table.id, row.id));
    }
  }
  const rows = await tx
    .select({
      id: schema.segments.id,
      definition: schema.segments.definition,
      statuses: schema.segments.statuses,
    })
    .from(schema.segments);
  for (const row of rows) {
    const definition = await convert(row.definition);
    const statuses = await convert(row.statuses);
    if (
      JSON.stringify(definition) === JSON.stringify(row.definition) &&
      JSON.stringify(statuses) === JSON.stringify(row.statuses)
    )
      continue;
    await tx
      .update(schema.segments)
      .set({ definition, statuses })
      .where(eq(schema.segments.id, row.id));
  }
}

/**
 * Compare in the same ID vocabulary as a save. Only visit the supplied
 * filter fields, under the writer's lock. A vanished name is a stale read:
 * never forward resolver diagnostics containing a guessed name or ID.
 */
export async function expectedFilterReferences(
  tx: TenantTx,
  expected: Expected,
  prepareFilter?: (filter: unknown) => unknown,
): Promise<Expected> {
  const resolve = filterReferences(tx, 'save');
  const result = { ...expected };
  for (const key of ['definition', 'filter', 'statuses']) {
    if (expected[key] == null) continue;
    try {
      const value =
        key === 'filter' && prepareFilter ? await prepareFilter(expected[key]) : expected[key];
      result[key] = await resolve(value, key);
    } catch (error) {
      if (
        error instanceof SegmentFilterError ||
        error instanceof SegmentNotFoundError ||
        error instanceof MemberNotFoundError ||
        error instanceof UnrecoverableMemberReferenceError
      )
        throw new ExpectedConflictError([key]);
      throw error;
    }
  }
  return result;
}

/** Public filter views keep identity and display labels separate. */
export async function filterReferenceView<T extends { filter: unknown }>(
  tx: TenantTx,
  view: T,
): Promise<T & { referenceLabels: Record<string, string> }> {
  const referenceLabels: Record<string, string> = {};
  const filter = await filterReferences(tx, 'legacy', referenceLabels)(view.filter);
  return { ...view, filter, referenceLabels };
}
