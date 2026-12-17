import { applyJson, HubSpotPropertyMap, type Mapping } from '@ocmgr/connector-catalogue';
import {
  type BackfillPage,
  type ConnectorContext,
  ConnectorRateLimitError,
  CRM_CONTACT_NAME_PROPERTIES,
  CRM_CONTACT_PROFILE_FIELDS,
  CrmAssertion,
  type SourceFieldState,
} from '@ocmgr/core';
import { z } from 'zod';
import { PIECE_READ_DEADLINE_MS, PIECE_WEBHOOK_READ_DEADLINE_MS } from './capacity.js';
import type { PieceMapping } from './catalogue.js';
import {
  callPiece,
  type PieceConfig,
  type PieceRuntime,
  readRetryAfterSeconds,
} from './runtime.js';

const ObjectId = z.union([
  z.string().regex(/^\d+$/),
  z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
]);

export {
  COMPANY_PROPERTIES,
  CONTACT_PROPERTIES,
  HubSpotPropertyMap,
} from '@ocmgr/connector-catalogue';

type Kind = 'contact' | 'company';
const objectName = (kind: Kind) => (kind === 'contact' ? 'contacts' : 'companies');
const DataRow = z.object({
  id: z.string().regex(/^\d+$/),
  properties: z.record(z.string(), z.string().nullable()),
  updatedAt: z.iso.datetime({ offset: true }).optional(),
  archived: z.boolean().default(false),
  propertiesWithHistory: z
    .record(
      z.string(),
      z.array(
        z.object({
          value: z.string(),
          timestamp: z.iso.datetime({ offset: true }),
          sourceType: z.string().optional(),
        }),
      ),
    )
    .optional(),
  associations: z
    .object({
      companies: z
        .object({
          results: z.array(z.object({ id: z.string().regex(/^\d+$/) })).max(10000),
          paging: z.unknown().optional(),
        })
        .optional(),
    })
    .optional(),
});
const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const properties = (ctx: ConnectorContext<PieceConfig>, kind: Kind) =>
  HubSpotPropertyMap.parse(ctx.config.hubspotProperties ?? {})[kind];
async function request(
  m: PieceMapping,
  ctx: ConnectorContext<PieceConfig>,
  runtime: PieceRuntime,
  path: string,
  query: Record<string, unknown> = {},
  body?: unknown,
) {
  const out = await callPiece(
    m,
    ctx,
    {
      kind: 'action',
      name: 'custom_api_call',
      propsValue: {
        method: body === undefined ? 'GET' : 'POST',
        url: { url: path },
        queryParams: query,
        headers: {},
        body_type: body === undefined ? 'none' : 'json',
        ...(body === undefined ? {} : { body: { data: body } }),
        failsafe: false,
        timeout: 60,
        followRedirects: false,
      },
    },
    runtime,
    ctx.webhookVerified ? PIECE_WEBHOOK_READ_DEADLINE_MS : PIECE_READ_DEADLINE_MS,
  );
  const response = rec(out.result),
    status = Number(response.status ?? 200);
  if (status === 429)
    throw new ConnectorRateLimitError(readRetryAfterSeconds(rec(response.headers)));
  if (status < 200 || status >= 300)
    throw new Error('HubSpot read failed; verify read scopes, property mapping and source access.');
  if (response.body === undefined) throw new Error('HubSpot read response is missing its body.');
  return { body: response.body, store: out.store };
}
function readQuery(ctx: ConnectorContext<PieceConfig>, kind: Kind) {
  const names = Object.values(properties(ctx, kind));
  return {
    properties: names.join(','),
    propertiesWithHistory: names.join(','),
    ...(kind === 'contact' ? { associations: 'companies' } : {}),
  };
}
/**
 * What this read says about one property (`SourceFieldState`). Only a property
 * the read actually returned as blank can be a clear; a property absent from
 * the response is denied or unknown, and one with no history has never held
 * anything for a clear to remove. A blank in the newest history entry stands in
 * for a current value the read left out.
 */
function fieldState(row: z.infer<typeof DataRow>, name: string): SourceFieldState {
  const unavailable = (reason: NonNullable<SourceFieldState['reason']>): SourceFieldState => ({
    state: 'UNAVAILABLE',
    property: name,
    reason,
    propertyUpdatedAt: null,
  });
  if (row.archived) return unavailable('archived');
  const history = row.propertiesWithHistory?.[name];
  const newest = [...(history ?? [])].sort(
    (a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp),
  )[0];
  const at = (entry: { timestamp: string } | undefined) =>
    entry === undefined ? null : new Date(entry.timestamp).toISOString();
  const blank = (value: string | null | undefined) => (value ?? '').trim().length === 0;
  if (!(name in row.properties)) {
    if (newest !== undefined && blank(newest.value))
      return { state: 'CLEARED', property: name, reason: null, propertyUpdatedAt: at(newest) };
    return unavailable('omitted');
  }
  if (!blank(row.properties[name])) {
    const set = history?.filter((h) => h.value === row.properties[name]);
    const when = set?.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
    return { state: 'VALUE', property: name, reason: null, propertyUpdatedAt: at(when) };
  }
  // History was asked for and this property has none: nothing was ever cleared.
  if (row.propertiesWithHistory !== undefined && newest === undefined)
    return unavailable('never_set');
  return {
    state: 'CLEARED',
    property: name,
    reason: null,
    propertyUpdatedAt: newest !== undefined && blank(newest.value) ? at(newest) : null,
  };
}
export function mapHubSpotRecords(
  m: PieceMapping,
  kind: Kind,
  raw: unknown,
  ctx: ConnectorContext<PieceConfig>,
): BackfillPage {
  const rows = z
    .array(DataRow)
    .max(100)
    .parse(Array.isArray(raw) ? raw : [raw]);
  const fields = properties(ctx, kind);
  const assertions = rows.map((row) => {
    const props: Record<string, string | null> = {},
      sources: CrmAssertion['propertySources'] = {},
      fieldStates: Record<string, SourceFieldState> = {};
    for (const [key, name] of Object.entries(fields)) {
      fieldStates[key] = fieldState(row, name);
      let value = row.properties[name] ?? null;
      if (value !== null && value.length > 4096)
        throw new Error('HubSpot property exceeds the supported length.');
      if (key === 'domain' && value?.trim()) {
        try {
          const u = new URL(value.includes('://') ? value : `https://${value}`);
          value = u.hostname.toLowerCase().replace(/^www\./, '');
          if (!value) throw new Error('Missing company hostname.');
        } catch {
          // Null here means the normaliser refused it, which is not a clear.
          value = null;
          fieldStates[key] = {
            ...fieldStates[key],
            state: 'UNAVAILABLE',
            reason: 'invalid',
          } as SourceFieldState;
        }
      }
      props[key] = value;
      const history = row.propertiesWithHistory?.[name]
        ?.filter((h) => h.value === (row.properties[name] ?? ''))
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
      sources[key] = {
        property: name,
        updatedAt: history ? new Date(history.timestamp).toISOString() : null,
        sourceType: history?.sourceType ?? null,
      };
    }
    if (row.associations?.companies?.paging)
      throw new Error(
        'HubSpot company associations are paginated; complete the association read before importing.',
      );
    return CrmAssertion.parse({
      source: 'hubspot',
      objectType: kind,
      externalId: row.id,
      sourceUpdatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
      fetchedAt: ctx.now(),
      archived: row.archived,
      properties: props,
      propertySources: sources,
      // Primary and ordinary association labels can name the same company.
      // Canonicalise unpaged reads too, so label order cannot change a snapshot.
      companyIds: [...new Set(row.associations?.companies?.results.map((r) => r.id) ?? [])].sort(),
      missingProperties: Object.values(fields).filter((name) => !(name in row.properties)),
      fieldStates,
    });
  });
  if (kind === 'company')
    return {
      fragments: [],
      activities: [],
      crmAssertions: assertions,
      nextCursor: null,
      stats: { companies: rows.length },
    };
  const normalized = rows
    .filter((row) => !row.archived)
    .map((row) => ({
      id: row.id,
      properties: Object.fromEntries(
        Object.entries(fields).map(([key, name]) => [key, row.properties[name]]),
      ),
    }));
  const columns: Record<string, unknown> = {
    id: { aliases: ['id'], pointer: '/id', skip: true },
    first: { aliases: ['firstName'], pointer: '/properties/firstName', skip: true },
    last: { aliases: ['lastName'], pointer: '/properties/lastName', skip: true },
  };
  const transforms: Record<keyof typeof CRM_CONTACT_PROFILE_FIELDS, string> = {
    email: 'email',
    company: 'text',
    title: 'text',
    city: 'text',
    country: 'text',
    linkedin: 'url',
  };
  for (const [key, field] of Object.entries(CRM_CONTACT_PROFILE_FIELDS))
    columns[key] = {
      aliases: [key],
      pointer: `/properties/${key}`,
      field,
      transform: transforms[key as keyof typeof transforms],
      verified: false,
    };
  // Reuse the validated catalogue mapping vocabulary; no customer expressions.
  const mapping = {
    ...m,
    streams: {
      contacts: {
        ...m.streams.contacts,
        records: '',
        columns,
        derived: [{ field: 'name', join: ['first', 'last'], separator: ' ', verified: false }],
      },
    },
  } as Mapping;
  const page = applyJson(mapping, normalized, {
    connectionId: ctx.connectionId,
    ingestRunId: ctx.ingestRunId,
    observedAt: ctx.now(),
  });
  page.fragments = page.fragments.map((f) => {
    const a = assertions.find((a) => `id:${a.externalId}` === f.externalId);
    return {
      ...f,
      source: 'generic',
      verified: false,
      observedAt: a?.sourceUpdatedAt ?? ctx.now(),
    };
  });
  // A value the catalogue transform refused produced no fragment. The source
  // still holds something, so the field was not cleared; it is just unreadable.
  const invalidUnlessEmitted = (assertion: CrmAssertion, key: string, field: string) => {
    const states = assertion.fieldStates;
    const state = states?.[key];
    if (states === undefined || state?.state !== 'VALUE') return;
    const emitted = page.fragments.some(
      (f) => f.externalId === `id:${assertion.externalId}` && f.field === field,
    );
    if (!emitted) states[key] = { ...state, state: 'UNAVAILABLE', reason: 'invalid' };
  };
  for (const assertion of assertions) {
    if (assertion.archived) continue;
    for (const [key, field] of Object.entries(CRM_CONTACT_PROFILE_FIELDS))
      invalidUnlessEmitted(assertion, key, field);
    for (const key of CRM_CONTACT_NAME_PROPERTIES) invalidUnlessEmitted(assertion, key, 'name');
  }
  return { ...page, crmAssertions: assertions };
}
async function completeAssociations(
  m: PieceMapping,
  ctx: ConnectorContext<PieceConfig>,
  runtime: PieceRuntime,
  raw: unknown,
) {
  const rows = z.array(DataRow).max(100).parse(raw);
  for (const row of rows)
    if (row.associations?.companies?.paging) {
      let after: string | undefined;
      const seen = new Set<string>(),
        ids = new Set<string>();
      do {
        const out = await request(
          m,
          ctx,
          runtime,
          `/crm/v4/objects/contacts/${row.id}/associations/companies`,
          { limit: 500, ...(after ? { after } : {}) },
        );
        const page = z
          .object({
            results: z.array(z.object({ toObjectId: z.union([z.string(), z.number()]) })).max(500),
            paging: z
              .object({ next: z.object({ after: z.union([z.string(), z.number()]) }).optional() })
              .optional(),
          })
          .parse(out.body);
        for (const company of page.results)
          ids.add(z.string().regex(/^\d+$/).parse(String(company.toObjectId)));
        const next = page.paging?.next?.after;
        after = next === undefined ? undefined : String(next);
        if (after && seen.has(after)) throw new Error('Repeated HubSpot association cursor.');
        if (after) seen.add(after);
        if (ids.size > 10000 || seen.size > 100)
          throw new Error('HubSpot association limit exceeded.');
      } while (after);
      row.associations.companies = { results: [...ids].sort().map((id) => ({ id })) };
    }
  return rows;
}
export async function hubSpotBackfill(
  m: PieceMapping,
  ctx: ConnectorContext<PieceConfig>,
  cursor: { step: number; cursor?: unknown } | null,
  runtime: PieceRuntime,
  verify = false,
) {
  const step = cursor?.step ?? 0;
  if (step !== 0 && step !== 1) throw new Error('Invalid HubSpot stream cursor.');
  const kind: Kind = step === 0 ? 'contact' : 'company';
  const after =
    cursor?.cursor === undefined ? undefined : z.string().max(2048).parse(cursor.cursor);
  const out = await request(m, ctx, runtime, `/crm/v3/objects/${objectName(kind)}`, {
    ...readQuery(ctx, kind),
    // HubSpot caps list reads at 50 when propertiesWithHistory is requested.
    // A one-record verification succeeds even when a larger backfill is rejected.
    limit: verify ? 1 : 50,
    ...(after ? { after } : {}),
  });
  const body = z
    .object({
      results: z.array(z.unknown()).max(100),
      paging: z.object({ next: z.object({ after: z.string() }).optional() }).optional(),
    })
    .parse(out.body);
  const next = body.paging?.next?.after;
  if (next !== undefined && next === after) throw new Error('HubSpot pagination did not advance.');
  const rows =
    kind === 'contact' ? await completeAssociations(m, ctx, runtime, body.results) : body.results;
  return {
    ...mapHubSpotRecords(m, kind, rows, ctx),
    pieceStore: out.store,
    nextCursor: next !== undefined ? { step, cursor: next } : step === 0 ? { step: 1 } : null,
  };
}
/** Retained webhook references only; property values are fetched through authenticated CRM reads. */
export const HubSpotWebhookEvents = z.preprocess(
  (payload) => (Array.isArray(payload) ? payload : [payload]),
  z
    .array(
      z.object({
        objectId: ObjectId.optional(),
        fromObjectId: ObjectId.optional(),
        toObjectId: ObjectId.optional(),
        associationType: z.string().max(128).optional(),
        subscriptionType: z.string().max(128).optional(),
        eventType: z.string().max(128).optional(),
        portalId: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      }),
    )
    .max(100),
);
// A contact/company association subscription also reports relationships that
// OCMGR does not model. HubSpot batches these with relevant record updates.
// Ignore only documented unrelated types; unknown types still need review.
// https://developers.hubspot.com/docs/api-reference/legacy/webhooks/guide#webhook-payloads
const unrelatedAssociations = new Set([
  'CONTACT_TO_DEAL',
  'CONTACT_TO_TICKET',
  'CONTACT_TO_CONTACT',
  'COMPANY_TO_DEAL',
  'COMPANY_TO_TICKET',
  'COMPANY_TO_COMPANY',
  'DEAL_TO_CONTACT',
  'DEAL_TO_COMPANY',
  'DEAL_TO_LINE_ITEM',
  'DEAL_TO_TICKET',
  'DEAL_TO_DEAL',
  'TICKET_TO_CONTACT',
  'TICKET_TO_COMPANY',
  'TICKET_TO_DEAL',
  'TICKET_TO_TICKET',
  'LINE_ITEM_TO_DEAL',
]);
export async function hubSpotWebhook(
  m: PieceMapping,
  ctx: ConnectorContext<PieceConfig>,
  payload: unknown,
  runtime: PieceRuntime,
) {
  const events = HubSpotWebhookEvents.parse(payload);
  const page: BackfillPage = {
    fragments: [],
    activities: [],
    crmAssertions: [],
    nextCursor: null,
    stats: {},
  };
  let store = ctx.pieceStore ?? {};
  const ids = new Set<string>();
  for (const event of events) {
    if (ctx.config.hubspotPortalId && String(event.portalId) !== ctx.config.hubspotPortalId)
      throw new Error('HubSpot webhook belongs to another portal.');
    const type = event.subscriptionType ?? event.eventType ?? 'contact.propertyChange';
    if (!/^(contact|company)\.(creation|propertyChange|associationChange|restore)$/.test(type))
      throw new Error(
        'Unsupported HubSpot webhook type; source deletions and merges require review.',
      );
    let kind: Kind = type.startsWith('company.') ? 'company' : 'contact';
    let objectId = event.objectId;
    if (type.endsWith('.associationChange')) {
      if (event.associationType === 'CONTACT_TO_COMPANY') objectId = event.fromObjectId;
      else if (event.associationType === 'COMPANY_TO_CONTACT') objectId = event.toObjectId;
      else if (event.associationType && unrelatedAssociations.has(event.associationType)) continue;
      else throw new Error('Unsupported HubSpot association type.');
      kind = 'contact';
    }
    if (objectId === undefined) throw new Error('HubSpot event is missing its source record ID.');
    const key = `${kind}:${objectId}`;
    if (ids.has(key)) continue;
    ids.add(key);
    const out = await request(
      m,
      { ...ctx, pieceStore: store },
      runtime,
      `/crm/v3/objects/${objectName(kind)}/${objectId}`,
      readQuery(ctx, kind),
    );
    const rows =
      kind === 'contact' ? await completeAssociations(m, ctx, runtime, [out.body]) : [out.body];
    const mapped = mapHubSpotRecords(m, kind, rows, ctx);
    page.fragments.push(...mapped.fragments);
    page.crmAssertions?.push(...(mapped.crmAssertions ?? []));
    store = out.store;
  }
  return { ...page, pieceStore: store };
}
const PollState = z.strictObject({
  kind: z.enum(['contact', 'company']),
  from: z.number().int().nonnegative(),
  until: z.number().int().nonnegative(),
  lastId: z.string().regex(/^\d+$/).optional(),
});
/** Keyset paging avoids CRM Search's 10,000-result offset ceiling; overlap covers index lag. */
export async function pollHubSpot(
  m: PieceMapping,
  ctx: ConnectorContext<PieceConfig>,
  runtime: PieceRuntime,
): Promise<{ page: BackfillPage; store: Record<string, unknown>; complete: boolean }> {
  const store = ctx.pieceStore ?? {},
    now = Date.parse(ctx.now());
  // A daily full pass also reconciles association-only changes and late search indexing.
  if (
    store['hubspot:fullCursor'] ||
    !store['hubspot:lastFull'] ||
    now - Number(store['hubspot:lastFull']) >= 86400000
  ) {
    const cursor = store['hubspot:fullCursor'] as { step: number; cursor?: unknown } | null;
    const page = await hubSpotBackfill(m, ctx, cursor ?? null, runtime);
    const complete = page.nextCursor === null;
    return {
      page,
      store: {
        ...store,
        ...page.pieceStore,
        'hubspot:fullCursor': page.nextCursor,
        'hubspot:lastFull': complete ? now : (store['hubspot:lastFull'] ?? null),
      },
      complete,
    };
  }
  const state = PollState.parse(
    store['hubspot:poll'] ?? {
      kind: 'contact',
      from: Math.max(0, Number(store['hubspot:watermark'] ?? now) - 86400000),
      until: now - 60000,
    },
  );
  if (state.until < state.from) throw new Error('Invalid HubSpot poll window.');
  const modified = state.kind === 'contact' ? 'lastmodifieddate' : 'hs_lastmodifieddate';
  const out = await request(
    m,
    ctx,
    runtime,
    `/crm/v3/objects/${objectName(state.kind)}/search`,
    {},
    {
      filterGroups: [
        {
          filters: [
            { propertyName: modified, operator: 'GTE', value: String(state.from) },
            { propertyName: modified, operator: 'LT', value: String(state.until) },
            ...(state.lastId
              ? [{ propertyName: 'hs_object_id', operator: 'GT', value: state.lastId }]
              : []),
          ],
        },
      ],
      sorts: [{ propertyName: 'hs_object_id', direction: 'ASCENDING' }],
      properties: ['hs_object_id'],
      limit: 25,
    },
  );
  const search = z
    .object({
      results: z.array(z.object({ id: z.string().regex(/^\d+$/) })).max(100),
      total: z.number().int().nonnegative(),
    })
    .parse(out.body);
  const ids = search.results.map((r) => r.id);
  let last = state.lastId ?? '0';
  for (const id of ids) {
    if (BigInt(id) <= BigInt(last)) throw new Error('HubSpot search IDs did not advance in order.');
    last = id;
  }
  // Hydrate only read IDs. Fetching current records also obtains associations and property history.
  const page: BackfillPage = {
    fragments: [],
    activities: [],
    crmAssertions: [],
    nextCursor: null,
    stats: {},
  };
  for (const id of ids) {
    const detail = await request(
      m,
      ctx,
      runtime,
      `/crm/v3/objects/${objectName(state.kind)}/${id}`,
      readQuery(ctx, state.kind),
    );
    const rows =
      state.kind === 'contact'
        ? await completeAssociations(m, ctx, runtime, [detail.body])
        : [detail.body];
    const mapped = mapHubSpotRecords(m, state.kind, rows, ctx);
    page.fragments.push(...mapped.fragments);
    page.crmAssertions?.push(...(mapped.crmAssertions ?? []));
  }
  const more = search.total > ids.length;
  if (more && !ids.length) throw new Error('HubSpot search response was truncated.');
  const next = more
    ? { ...state, lastId: ids.at(-1) }
    : state.kind === 'contact'
      ? { ...state, kind: 'company', lastId: undefined }
      : null;
  return {
    page,
    store: {
      ...store,
      ...out.store,
      'hubspot:poll': next,
      'hubspot:watermark': next === null ? state.until : (store['hubspot:watermark'] ?? null),
    },
    complete: next === null,
  };
}
