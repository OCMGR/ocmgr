import {
  type ActivityEvent,
  type IdentityFragment,
  type LabelAssertion,
  ObservationField,
} from '@ocmgr/core';
import { link, schema, type TenantTx } from '@ocmgr/db';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { chunk } from '../chunk.js';
import { MigrationSourceError } from '../errors.js';
import { ingest } from '../ingest.js';
import { rebuildKeys } from '../keys.js';
import {
  applyLabelAssertions,
  createSegment,
  createTag,
  defineCustomField,
  isReservedTeamTag,
  normaliseValueType,
} from '../labels.js';
import { recomputeProfiles } from '../profiles.js';
import { migrationAccountKey } from './normalize.js';
import { filterErasedMigrationPage, migrationHash } from './state.js';
import { type MigrationPage, MigrationRecord } from './types.js';

const {
  migrationRecords: records,
  migrationAliases: aliases,
  identities,
  links,
  negativeAssertions: negatives,
} = schema;
type Run = typeof schema.migrationRuns.$inferSelect;
const refKey = (dataset: string, id: string) => migrationHash(JSON.stringify([dataset, id]));
const contactKey = (id: string) => `contact:${migrationHash(id)}`;
const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Resolve only vendor identifiers and token aliases, including prior snapshots on this binding. */
async function references(tx: TenantTx, run: Run, wanted: string[]) {
  const rows = wanted.length
    ? await tx
        .selectDistinctOn([aliases.aliasKey], {
          alias: aliases.aliasKey,
          record: records,
          identity: identities,
        })
        .from(aliases)
        .innerJoin(records, eq(records.id, aliases.recordId))
        .leftJoin(identities, eq(identities.id, records.identityId))
        .where(
          and(
            eq(records.connectionId, run.connectionId),
            sql`${aliases.aliasKey} = any(${sql.param([...new Set(wanted)])}::text[])`,
          ),
        )
        .orderBy(aliases.aliasKey, desc(records.createdAt), desc(records.id))
    : [];
  return new Map(rows.map((r) => [r.alias, r]));
}
type RecordUpdate = {
  id: string;
  identityId: string | null;
  status: string;
  detail: string | null;
};
async function writeRecordResults(tx: TenantTx, updates: RecordUpdate[]) {
  for (const rows of chunk(updates)) {
    await tx.execute(sql`update migration_records r set identity_id=v.identity_id,status=v.status,detail=v.detail
      from (values ${sql.join(
        rows.map(
          (r) => sql`(${r.id}::uuid,${r.identityId}::uuid,${r.status}::text,${r.detail}::text)`,
        ),
        sql`,`,
      )})
      v(id,identity_id,status,detail) where r.id=v.id`);
  }
}

/**
 * A contact can occur in several segment exports. Its first snapshot owns
 * the profile and account claims, but each file can add memberships. Resolve
 * repeats only against contacts already imported in this run, including
 * earlier rows of this page. Never recreate or relink a contact here.
 */
async function applyRepeatedSegments(tx: TenantTx, run: Run, repeats: MigrationRecord[]) {
  if (!repeats.length) return 0;
  const anchors = await tx
    .select({ externalId: records.externalId, identityId: records.identityId })
    .from(records)
    .where(
      and(
        eq(records.runId, run.id),
        eq(records.dataset, 'contacts'),
        isNull(records.redactedAt),
        inArray(
          records.externalKey,
          repeats.map((r) => refKey('contacts', r.id)),
        ),
      ),
    );
  const identityIds = new Map<string, string>();
  for (const row of anchors)
    if (row.identityId) identityIds.set(contactKey(row.externalId), row.identityId);
  const dictionary = await references(
    tx,
    run,
    repeats.flatMap((r) => r.segmentIds.map((id) => refKey('segments', id))),
  );
  // Most bundles share one extraction time. Batch those writes while
  // preserving the source date on individually dated snapshots.
  let unresolved = 0;
  const labels: LabelAssertion[] = [];
  let extractedAt: string | undefined;
  const flush = async () => {
    if (!labels.length || !extractedAt) return;
    await applyLabelAssertions(tx, labels, identityIds, {
      actor: { type: 'import', id: run.id },
      historical: true,
      now: new Date(extractedAt),
    });
    labels.length = 0;
  };
  for (const r of repeats) {
    const externalId = contactKey(r.id);
    if (!identityIds.has(externalId)) continue;
    if (r.extractedAt !== extractedAt || labels.length >= 500) await flush();
    extractedAt = r.extractedAt;
    const names = new Set(r.segments);
    for (const id of r.segmentIds) {
      const segment = dictionary.get(refKey('segments', id))?.record;
      if (!segment?.data?.name || segment.redactedAt) unresolved++;
      else names.add(String(segment.data.name));
    }
    for (const name of names)
      labels.push({ externalId, kind: 'segment', key: `Common Room: ${name}` });
  }
  await flush();
  return unresolved;
}

export async function applyMigrationRecords(tx: TenantTx, run: Run, page: MigrationPage) {
  page = await filterErasedMigrationPage(tx, run.connectionId, page);
  let duplicates = 0,
    rejected = page.rejected,
    unresolved = 0,
    imported = 0;
  let skippedTeamTag = false;
  const importedTagName = (name: string) => {
    if (!isReservedTeamTag(name)) return name;
    skippedTeamTag = true;
    return name;
  };
  const selected = new Map<string, MigrationRecord>();
  for (const r of page.records) {
    const key = refKey(r.dataset, r.id);
    if (selected.has(key)) duplicates++;
    else selected.set(key, r);
  }
  const keys = [...selected.keys()];
  if (!keys.length) return { duplicates, rejected, unresolved, imported, skippedTeamTag };
  const erased = new Set(
    (
      await tx
        .select({ key: records.externalKey })
        .from(records)
        .where(
          and(
            eq(records.connectionId, run.connectionId),
            inArray(records.externalKey, keys),
            isNotNull(records.redactedAt),
          ),
        )
    ).map((r) => r.key),
  );
  for (const key of erased) {
    selected.delete(key);
    rejected++;
  }
  if (!selected.size) return { duplicates, rejected, unresolved, imported, skippedTeamTag };
  const contactAliases = [...selected.values()]
    .filter((r) => r.dataset === 'contacts' && r.accounts.length)
    .flatMap((r) => [r.id, ...r.aliases].map((id) => refKey('contacts', id)));
  const repairedAliases = contactAliases.length
    ? await tx.execute<{ alias: string; external_id: string }>(sql`
    select distinct a.alias_key alias,r.external_id from migration_aliases a
      join migration_records r on r.id=a.record_id
      join migration_record_identities ri on ri.record_id=r.id
    where r.connection_id=${run.connectionId} and a.alias_key = any(${sql.param(contactAliases)}::text[])
      and (exists(select 1 from links l where l.removed_at is not null and ri.identity_id in(l.a_identity_id,l.b_identity_id))
        or exists(select 1 from negative_assertions n where n.revoked_at is null and ri.identity_id in(n.a_identity_id,n.b_identity_id)))`)
    : { rows: [] };
  const changedRepairedGroups = new Set(
    [...selected.values()]
      .filter(
        (r) =>
          r.dataset === 'contacts' &&
          repairedAliases.rows.some(
            (a) =>
              a.external_id !== r.id &&
              [r.id, ...r.aliases].some((id) => refKey('contacts', id) === a.alias),
          ),
      )
      .map((r) => r.id),
  );
  const inserted = await tx
    .insert(records)
    .values(
      [...selected].map(([externalKey, data]) => ({
        runId: run.id,
        connectionId: run.connectionId,
        dataset: data.dataset,
        externalKey,
        externalId: data.id,
        data,
      })),
    )
    .onConflictDoNothing()
    .returning();
  duplicates += selected.size - inserted.length;
  const fresh = inserted.map((row) => ({ row, r: MigrationRecord.parse(row.data) }));
  const allAliases = fresh.flatMap(({ row, r }) =>
    [...new Set([r.id, ...r.aliases])].map((value) => ({
      runId: run.id,
      dataset: r.dataset,
      aliasKey: refKey(r.dataset, value),
      recordId: row.id,
    })),
  );
  for (const slice of chunk(allAliases)) {
    await tx.insert(aliases).values(slice).onConflictDoNothing();
    const actual = await tx
      .select()
      .from(aliases)
      .where(
        and(
          eq(aliases.runId, run.id),
          inArray(
            aliases.aliasKey,
            slice.map((a) => a.aliasKey),
          ),
        ),
      );
    const matches = new Map(actual.map((a) => [a.aliasKey, a.recordId]));
    if (slice.some((a) => matches.get(a.aliasKey) !== a.recordId))
      throw new MigrationSourceError('contract');
  }
  const updates: RecordUpdate[] = [];
  const relatedRows: { recordId: string; identityId: string }[] = [];
  const contacts = fresh.filter((x) => x.r.dataset === 'contacts');
  const labelRefs = await references(
    tx,
    run,
    contacts.flatMap(({ r }) => [
      ...r.tagIds.map((id) => refKey('tags', id)),
      ...r.segmentIds.map((id) => refKey('segments', id)),
    ]),
  );
  const fragments: IdentityFragment[] = [],
    externalIds: string[] = [];
  for (const { r } of contacts) {
    const externalId = contactKey(r.id);
    externalIds.push(externalId);
    const add = (field: IdentityFragment['field'], value: string, id = externalId) =>
      fragments.push({
        source: 'csv',
        connectionId: run.connectionId,
        ingestRunId: run.ingestRunId,
        externalId: id,
        field,
        value,
        verified: false,
        observedAt: r.extractedAt,
      });
    if (r.name) add('name', r.name);
    for (const email of r.emails) add('email', email);
    for (const [field, value] of Object.entries(r.attributes)) {
      const mapped = field === 'location' ? 'location_city' : field === 'website' ? 'url' : field;
      if (
        ObservationField.safeParse(mapped).success &&
        !['employees', 'xref', 'email', 'handle'].includes(mapped)
      )
        add(mapped as IdentityFragment['field'], value);
    }
    for (const account of r.accounts) {
      const key = migrationAccountKey(r.id, account);
      externalIds.push(key);
      if (account.url) add('profile_url', account.url, key);
      if (account.handle) add('handle', account.handle, key);
      // A profile is an attributed claim, not verified ownership of the native account.
    }
  }
  let touched: string[] = [];
  if (contacts.length) {
    const result = await ingest(tx, {
      connectionId: run.connectionId,
      ingestRunId: run.ingestRunId,
      fragments,
      activities: [],
      identityExternalIds: externalIds,
      historical: true,
    });
    touched = result.touchedIdentityIds;
    const identityMap = new Map(
      (
        await tx
          .select()
          .from(identities)
          .where(
            and(
              eq(identities.connectionId, run.connectionId),
              sql`${identities.externalId} = any(${sql.param(externalIds)}::text[])`,
            ),
          )
      ).map((i) => [i.externalId, i]),
    );
    for (const { row, r } of contacts) {
      const anchor = identityMap.get(contactKey(r.id));
      if (!anchor) throw new Error('Missing imported contact identity.');
      updates.push({ id: row.id, identityId: anchor.id, status: 'imported', detail: null });
      const related = [
        anchor.id,
        ...r.accounts.flatMap((a) => identityMap.get(migrationAccountKey(r.id, a))?.id ?? []),
      ];
      relatedRows.push(...related.map((identityId) => ({ recordId: row.id, identityId })));
      if (changedRepairedGroups.has(r.id)) {
        const update = updates.at(-1);
        if (update)
          update.detail =
            'Vendor grouping identifier changed after a human correction; new claims remain separate for review.';
        unresolved++;
      }
      for (const account of r.accounts) {
        if (changedRepairedGroups.has(r.id)) continue;
        const child = identityMap.get(migrationAccountKey(r.id, account));
        if (!child) throw new Error('Missing imported account identity.');
        const [a, b] = [anchor.id, child.id].sort() as [string, string];
        const [removed] = await tx
          .select({ id: links.id })
          .from(links)
          .where(
            and(eq(links.aIdentityId, a), eq(links.bIdentityId, b), isNotNull(links.removedAt)),
          )
          .limit(1);
        // Existing removals and negatives win even on a subsequent source snapshot.
        const blocked = await tx.execute<{ blocked: boolean }>(sql`select exists(
          select 1 from ${negatives} n join ${identities} x on x.id=n.a_identity_id join ${identities} y on y.id=n.b_identity_id
          where n.revoked_at is null and ((x.member_id=(select member_id from identities where id=${a}) and y.member_id=(select member_id from identities where id=${b}))
          or (x.member_id=(select member_id from identities where id=${b}) and y.member_id=(select member_id from identities where id=${a})))
        ) as blocked`);
        if (removed || blocked.rows[0]?.blocked) continue;
        await link(tx, anchor.id, child.id, {
          rebuildInline: true,
          method: 'import',
          confidence: 1,
          pinned: false,
          createdBy: { type: 'import', id: run.id },
          evidence: {
            migrationId: run.id,
            recordId: row.id,
            assertion: 'Common Room grouped these accounts; ownership is unverified.',
          },
        });
      }
      const dictionaryNames = (dataset: 'tags' | 'segments', ids: string[]) =>
        ids.flatMap((id) => {
          const found = labelRefs.get(refKey(dataset, id));
          if (!found || found.record.redactedAt || !found.record.data?.name) {
            unresolved++;
            const update = updates.at(-1);
            if (update)
              update.detail = 'Unresolved source label IDs retained in the source snapshot.';
            return [];
          }
          return [String(found.record.data.name)];
        });
      const labels: LabelAssertion[] = [
        ...[...new Set(r.tags.concat(dictionaryNames('tags', r.tagIds)))].map((key) => ({
          externalId: anchor.externalId,
          kind: 'tag' as const,
          key: importedTagName(key),
        })),
        ...[...new Set(r.segments.concat(dictionaryNames('segments', r.segmentIds)))].map(
          (key) => ({
            externalId: anchor.externalId,
            kind: 'segment' as const,
            key: `Common Room: ${key}`,
          }),
        ),
      ];
      for (const [key, raw] of Object.entries(r.customFields)) {
        const typed = object(raw),
          value = typed.value ?? raw,
          valueType =
            typeof typed.type === 'string'
              ? normaliseValueType(typed.type)
              : typeof value === 'boolean'
                ? 'boolean'
                : typeof value === 'number'
                  ? 'number'
                  : 'string';
        labels.push({
          externalId: anchor.externalId,
          kind: 'custom',
          key: `commonroom:${key}`,
          value: typeof value === 'string' ? value : JSON.stringify(value),
          valueType,
          providedBy: 'Common Room migration',
        });
      }
      if (labels.length)
        await applyLabelAssertions(tx, labels, new Map([[anchor.externalId, anchor.id]]), {
          actor: { type: 'import', id: run.id },
          historical: true,
          now: new Date(r.extractedAt),
        });
      imported++;
    }
    await rebuildKeys(tx, touched);
    const members = await tx
      .selectDistinct({ id: identities.memberId })
      .from(identities)
      .where(sql`${identities.id} = any(${sql.param(touched)}::uuid[])`);
    await recomputeProfiles(
      tx,
      members.map((m) => m.id),
      { historical: true },
    );
  }
  const activities = fresh.filter((x) => x.r.dataset === 'activities');
  if (activities.length) {
    const actorKeys = activities.flatMap(({ r }) =>
      r.contactId ? [refKey('contacts', r.contactId)] : [],
    );
    const actorMap = await references(tx, run, actorKeys);
    const existingEvents = new Set(
      (
        await tx
          .select({ externalId: schema.activityEvents.externalId })
          .from(schema.activityEvents)
          .where(
            and(
              eq(schema.activityEvents.connectionId, run.connectionId),
              inArray(
                schema.activityEvents.externalId,
                activities.map(({ r }) => `activity:${migrationHash(r.id)}`),
              ),
            ),
          )
      ).map((r) => r.externalId),
    );
    const events: ActivityEvent[] = [];
    const applied: { rowId: string; identityId: string }[] = [];
    for (const { row, r } of activities) {
      const actor = r.contactId ? actorMap.get(refKey('contacts', r.contactId)) : undefined;
      if (!actor?.identity || actor.record.redactedAt || !r.occurredAt || !r.activityType) {
        updates.push({
          id: row.id,
          identityId: null,
          status: 'unresolved',
          detail: 'Missing or erased contact attribution.',
        });
        unresolved++;
        continue;
      }
      if (existingEvents.has(`activity:${migrationHash(r.id)}`)) {
        updates.push({
          id: row.id,
          identityId: actor.identity.id,
          status: 'duplicate',
          detail: 'Previously imported vendor activity ID; source snapshot retained.',
        });
        relatedRows.push({ recordId: row.id, identityId: actor.identity.id });
        duplicates++;
        continue;
      }
      events.push({
        source: 'csv',
        connectionId: run.connectionId,
        externalId: `activity:${migrationHash(r.id)}`,
        identityExternalId: actor.identity.externalId,
        type: r.activityType,
        occurredAt: r.occurredAt,
        ...(r.url ? { ref: r.url } : {}),
        ingestRunId: run.ingestRunId,
        payload: {
          migrationId: run.id,
          sourceContact: r.contactId,
          service: r.provider ?? 'unknown',
          source_event_id: r.sourceEventId ?? null,
          source_container: r.sourceContainer ?? null,
          sub_sources: r.subSources,
          ownership: 'commonroom-contact',
          historical: true,
        },
      });
      applied.push({ rowId: row.id, identityId: actor.identity.id });
    }
    if (events.length)
      await ingest(tx, {
        connectionId: run.connectionId,
        ingestRunId: run.ingestRunId,
        fragments: [],
        activities: events,
        historical: true,
      });
    for (const row of applied) {
      updates.push({
        id: row.rowId,
        identityId: row.identityId,
        status: 'imported',
        detail:
          'Attributed to the Common Room contact; underlying account ownership may be ambiguous.',
      });
      relatedRows.push({ recordId: row.rowId, identityId: row.identityId });
    }
    imported += applied.length;
  }
  const membershipRows = fresh.filter((x) => x.r.dataset === 'memberships');
  const membershipRefs = await references(
    tx,
    run,
    membershipRows.flatMap(({ r }) => [
      ...(r.contactId ? [refKey('contacts', r.contactId)] : []),
      ...(r.membership
        ? [
            refKey(
              r.membership.kind === 'organization'
                ? 'organizations'
                : r.membership.kind === 'tag'
                  ? 'tags'
                  : 'segments',
              r.membership.targetId,
            ),
          ]
        : []),
    ]),
  );
  for (const { row, r } of fresh.filter((x) => !['contacts', 'activities'].includes(x.r.dataset))) {
    if (r.dataset === 'memberships') {
      const member = r.contactId ? membershipRefs.get(refKey('contacts', r.contactId)) : undefined;
      const target = r.membership
        ? membershipRefs.get(
            refKey(
              r.membership.kind === 'organization'
                ? 'organizations'
                : r.membership.kind === 'tag'
                  ? 'tags'
                  : 'segments',
              r.membership.targetId,
            ),
          )
        : undefined;
      if (
        !member?.identity ||
        member.record.redactedAt ||
        !target?.record.data ||
        target.record.redactedAt ||
        !r.membership
      ) {
        updates.push({
          id: row.id,
          identityId: member?.identity?.id ?? null,
          status: 'unresolved',
          detail: 'Missing or erased membership endpoint.',
        });
        if (member?.identity)
          relatedRows.push({ recordId: row.id, identityId: member.identity.id });
        unresolved++;
        continue;
      }
      if (r.membership.kind !== 'organization') {
        const name = target.record.data.name;
        if (typeof name !== 'string' || !name) {
          updates.push({
            id: row.id,
            identityId: member.identity.id,
            status: 'unresolved',
            detail: 'Source label has no usable name.',
          });
          relatedRows.push({ recordId: row.id, identityId: member.identity.id });
          unresolved++;
          continue;
        }
        await applyLabelAssertions(
          tx,
          [
            {
              externalId: member.identity.externalId,
              kind: r.membership.kind,
              key: r.membership.kind === 'segment' ? `Common Room: ${name}` : importedTagName(name),
            },
          ],
          new Map([[member.identity.externalId, member.identity.id]]),
          { actor: { type: 'import', id: run.id }, historical: true, now: new Date(r.extractedAt) },
        );
      }
      updates.push({
        id: row.id,
        identityId: member.identity.id,
        status: 'imported',
        detail:
          r.membership.kind === 'organization'
            ? 'Source-reported organization membership; derived membership is unchanged.'
            : null,
      });
      relatedRows.push({ recordId: row.id, identityId: member.identity.id });
      imported++;
      continue;
    }
    if (r.dataset === 'tags' && r.name && isReservedTeamTag(r.name)) {
      skippedTeamTag = true;
      rejected++;
      updates.push({
        id: row.id,
        identityId: null,
        status: 'rejected',
        detail: 'Reserved team tag requires workspace administration.',
      });
      continue;
    }
    if (r.dataset === 'tags' && r.name)
      await createTag(tx, {
        name: importedTagName(r.name),
        actor: { type: 'import', id: run.id },
      });
    if (r.dataset === 'customFields' && r.name)
      await defineCustomField(tx, {
        key: `commonroom:${r.id}`,
        name: r.name,
        ...(r.definition?.valueType ? { valueType: r.definition.valueType } : {}),
        ...(r.definition?.entityTypes.length ? { entityTypes: r.definition.entityTypes } : {}),
        providedBy: 'Common Room migration',
        ...(r.definition?.description ? { description: r.definition.description } : {}),
      });
    if (
      r.dataset === 'segments' &&
      r.name &&
      (!r.definition?.entityTypes.length || r.definition.entityTypes.includes('contact'))
    )
      await createSegment(tx, {
        name: `Common Room: ${r.name}`,
        actor: { type: 'import', id: run.id },
      });
    // Organization assertions and membership definitions stay independently queryable;
    // never replace the derived organization graph or pretend a filter was converted.
    updates.push({
      id: row.id,
      identityId: null,
      status: 'imported',
      detail: ['organizations', 'memberships'].includes(r.dataset)
        ? 'Source snapshot; derived organization membership is unchanged.'
        : null,
    });
    imported++;
  }
  await writeRecordResults(tx, updates);
  if (duplicates) {
    const newContacts = new Set(contacts.map(({ r }) => r.id));
    const repeats: MigrationRecord[] = [];
    for (const r of page.records) {
      // Skip only the first occurrence of a contact inserted by this page.
      if (r.dataset !== 'contacts' || newContacts.delete(r.id)) continue;
      if (r.segments.length || r.segmentIds.length) repeats.push(r);
    }
    unresolved += await applyRepeatedSegments(tx, run, repeats);
  }
  for (const rows of chunk(relatedRows))
    await tx.insert(schema.migrationRecordIdentities).values(rows).onConflictDoNothing();
  return { duplicates, rejected, unresolved, imported, skippedTeamTag };
}
