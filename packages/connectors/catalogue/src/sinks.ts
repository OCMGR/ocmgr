/**
 * Sink mappings (ADR 0031): how the graph becomes a record on the far side.
 *
 * A sink mapping is the push direction of what `schema.ts` already does for the
 * pull direction, and it keeps the same three restraints, for the same reasons:
 *
 * 1. **Data, not expressions.** Selectors are RFC 6901 pointers into the
 *    rendered member payload, and the only substitution a request body may
 *    carry is a closed set of `{tokens}`. A catalogue that can run arbitrary
 *    code in a YAML file is a different security posture entirely (ADR 0020).
 * 2. **A closed vocabulary.** `fields[].from` must name something in
 *    `SINK_SUBJECT_FIELDS` — the whole of what the renderer produces. A mapping
 *    naming a field this graph does not hold is refused at load rather than
 *    sending `undefined` to a customer's CRM for a fortnight.
 * 3. **Samples or it does not load.** A mapping with no recorded subject and no
 *    expected properties is a mapping nobody has ever seen work.
 *
 * Two rules are specific to pushing and are enforced here rather than trusted:
 * **no mapping may emit message text** (ADR 0007 — it is not stored, so a field
 * named for it can only be a mistake), and **no mapping may assert that an
 * address is verified unless the subject says so** — `email_verified` is the one
 * source of that claim, and a CRM told "verified" about an address a forum user
 * typed is a CRM that will send mail on our word.
 *
 * The engine owns the renderer and the invoker; this file owns the shape and
 * the refusals, so that "is this mapping allowed?" is answerable without a
 * database, a piece or a network.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ConnectorSetup } from '@ocmgr/core';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { WorkflowEvents } from './analytics-sink.js';
import { builtinCatalogueDir, isBuiltin, MappingError } from './load.js';
import {
  JsonPointer,
  LicenceOverride,
  PieceAuthProps,
  PieceLockfile,
  PieceProps,
} from './schema.js';
import { isMemberWarehouse } from './warehouse-members.js';

/**
 * Every attribute a sink mapping may name, and whether it is personal data.
 *
 * The split is the event catalogue's, deliberately and to the letter
 * (`PUBLIC_PROFILE_KEYS` / `PERSONAL_PROFILE_KEYS` in `@ocmgr/events`): a
 * display name travels because a CRM record nobody can read is useless, and the
 * contact details travel only when the workspace has turned
 * `events_include_personal_data` on. Two things that would be surprising if
 * they were not written down:
 *
 * - **`tags` and `segments` are never personal.** They are the customer's own
 *   labels about their own community (ADR 0023), not observations about a
 *   person, and they are the entire point of most sinks.
 * - **`primary_email` is the *member's* address, not an account's.** Which one
 *   it is, and whether anybody proved it, is the renderer's business;
 *   `email_verified` beside it is what a mapping may key a claim on.
 */
export const SINK_SUBJECT_FIELDS: Readonly<Record<string, { personal: boolean; note: string }>> = {
  member_id: { personal: false, note: 'The graph’s own id. The key every CRM sink upserts on.' },
  name: { personal: false, note: 'Display name.' },
  handle: { personal: false, note: 'The handle the golden record settled on.' },
  company: { personal: false, note: 'Derived from a corporate domain or a GitHub org.' },
  title: { personal: false, note: 'Job title, where a source reported one.' },
  location: { personal: true, note: 'Combined location string.' },
  location_city: { personal: true, note: 'City half of the location.' },
  location_country: { personal: true, note: 'Country half of the location.' },
  primary_email: { personal: true, note: 'The member’s best address; verified preferred.' },
  email_verified: { personal: true, note: 'Whether a source proved that address.' },
  profile_url: { personal: true, note: 'A link to one of their accounts.' },
  avatar_url: { personal: true, note: 'Their avatar, as a source served it.' },
  tags: { personal: false, note: 'The workspace’s own labels (ADR 0023).' },
  segments: { personal: false, note: 'Segment names this member is in now (ADR 0025).' },
  sources: { personal: false, note: 'The sources this member is known on.' },
  first_seen: { personal: false, note: 'First activity, ISO 8601.' },
  last_seen: { personal: false, note: 'Most recent activity, ISO 8601.' },
  activity_90d: { personal: false, note: 'Activity events in the last ninety days.' },
  organisation_name: { personal: false, note: 'The derived organisation’s name.' },
  organisation_domain: { personal: false, note: 'Its domain, where the key is a domain.' },
  organisation_github: { personal: false, note: 'Its GitHub login, where the key is one.' },
} as const;

export type SinkSubjectField = keyof typeof SINK_SUBJECT_FIELDS;

/**
 * What a mapping is about: a person, a derived organisation or an activity.
 *
 * A sink writes a record per subject. `member` is a person: a Contact, a Lead,
 * a row keyed on the member id. `organisation` is a *derived* company — a HubSpot Company, a
 * Salesforce Account, a warehouse table beside the members one — keyed on the
 * organisation id and never on a domain or a name, because a derivation that
 * changed its mind about which domain was canonical would re-point somebody
 * else's records. Activities are warehouse rows keyed on the activity id.
 *
 * The subject decides three things at load: which vocabulary a `from` pointer
 * may name, which field is the key, and which actions are allowed. It decides
 * the same three at delivery, in the engine.
 */
export const SinkSubjectKind = z.enum(['member', 'organisation', 'activity']);
export type SinkSubjectKind = z.infer<typeof SinkSubjectKind>;

/**
 * The topics an organisation mapping may name, which is all three of them.
 *
 * Here rather than in the engine because the loader is what refuses a mapping
 * naming an event nothing publishes, and "is this mapping allowed?" has to be
 * answerable without a database. The engine's `SINK_TOPICS` is the member half
 * of the same list and is checked against the same catalogue.
 */
export const ORGANISATION_TOPICS = [
  'organisation.created',
  'organisation.updated',
  'organisation.dissolved',
] as const;

/**
 * The organisation vocabulary, and why it is shorter than a competitor's panel.
 *
 * An organisation here is *derived* — from a non-enrichment corporate email
 * domain or a GitHub org membership, never reported by a source — so every
 * field is something this graph worked out or counted. There is no revenue, no
 * funding, no industry and no tech stack, because none of it is a thing ocmgr
 * holds, and `employees` is the one number that can only come from a BYO
 * enrichment provider: absent means nobody has told us, never zero.
 *
 * The personal-data gate withholds none of these fields. Dissolution blanks
 * identifying fields for a one-person organisation; an organisation mapping
 * carries no `redact` action.
 */
export const SINK_ORGANISATION_SUBJECT_FIELDS: Readonly<
  Record<string, { personal: boolean; note: string }>
> = {
  organisation_id: {
    personal: false,
    note: 'The graph’s own id. The key an organisation sink upserts on.',
  },
  key: { personal: false, note: '`domain:acme.io` or `github:acme` — stable across rebuilds.' },
  kind: { personal: false, note: 'How it was derived: email_domain or github_org.' },
  name: { personal: false, note: 'The organisation’s name, as the derivation settled on it.' },
  domain: { personal: false, note: 'Its domain, where the key is a domain.' },
  github_login: { personal: false, note: 'Its GitHub login, where the key is one.' },
  employees: { personal: false, note: 'BYO enrichment headcount; absent when nobody has told us.' },
  members: { personal: false, note: 'How many of this community work there. Not a headcount.' },
  activity_90d: { personal: false, note: 'Their activity events in the last ninety days.' },
  first_seen: { personal: false, note: 'First activity by any of them, ISO 8601.' },
  last_seen: { personal: false, note: 'Most recent activity by any of them, ISO 8601.' },
  tags: { personal: false, note: 'The workspace’s own labels on the organisation (ADR 0023).' },
} as const;

/** Closed warehouse event vocabulary; payload/message pointers never enter it. */
export const WAREHOUSE_ACTIVITY_COLUMNS = [
  'activity_id',
  'member_id',
  'version',
  'occurred_at',
  'type',
  'event_name',
  'source',
  'connection_id',
  'container',
  'ref',
  'url',
  'tags',
  'title',
  'organisation_ids',
  'redacted',
] as const;
export { isMemberWarehouse, WarehouseMemberConfig } from './warehouse-members.js';

export function retiredWarehouseFields(mapping: SinkMapping, key: string) {
  return { ...redactSinkFields(mapping, key), merged: true, redacted: false };
}

export function supportsWarehouseMergeMarker(mapping: SinkMapping): boolean {
  return (
    mapping.subject === 'member' &&
    mapping.sink.kind === 'warehouse' &&
    isMemberWarehouse(mapping.id)
  );
}

/** A table whose upsert leaves a column it is not given as it was. */
export function isSqlWarehouse(mapping: Pick<SinkMapping, 'sink'>): boolean {
  const { kind, piece, adapter } = mapping.sink;
  return (
    kind === 'warehouse' &&
    (adapter === 'bigquery' ||
      piece === '@activepieces/piece-postgres' ||
      piece === '@activepieces/piece-snowflake')
  );
}

/** What an erasure empties in an activity row, and most activities lack. */
const ACTIVITY_DETAILS = ['title', 'container', 'ref', 'url'];

/**
 * The columns of a SQL warehouse that have to accept null: a field the graph
 * has nothing for is written as null there, and an erasure blanks a person's
 * row with it. `verify` refuses a table that would reject either.
 */
export function nullableSinkColumns(mapping: SinkMapping): string[] {
  // Activity rows always name every column. Workflow events have no connection.
  if (mapping.subject === 'activity') return ['connection_id', ...ACTIVITY_DETAILS];
  const erased = mapping.subject === 'member' ? redactSinkFields(mapping, 'key') : {};
  return mapping.fields
    .filter(
      (field) =>
        field.to !== mapping.sink.key_property &&
        (field.when !== 'always' || erased[field.to] === null),
    )
    .map((field) => field.to);
}

export const WarehouseActivityConfig = z.strictObject({
  workflow_events: WorkflowEvents,
  include_titles: z.boolean().default(false),
});
export const SINK_ACTIVITY_SUBJECT_FIELDS = Object.fromEntries(
  WAREHOUSE_ACTIVITY_COLUMNS.map((key) => [
    key,
    { personal: key === 'title', note: 'Warehouse activity column.' },
  ]),
);

/** The vocabulary a mapping's `fields[].from` may name, by what it is about. */
export function sinkSubjectFields(
  subject: SinkSubjectKind,
  kind?: string,
): Readonly<Record<string, { personal: boolean; note: string }>> {
  return subject === 'activity' && kind === 'warehouse'
    ? SINK_ACTIVITY_SUBJECT_FIELDS
    : subject === 'organisation'
      ? SINK_ORGANISATION_SUBJECT_FIELDS
      : SINK_SUBJECT_FIELDS;
}

/** The field that is the key, by subject kind. `{key}` is this field's value. */
export function sinkKeyField(subject: SinkSubjectKind, kind?: string): string {
  return subject === 'activity' && kind === 'warehouse'
    ? 'activity_id'
    : subject === 'organisation'
      ? 'organisation_id'
      : 'member_id';
}

/** The keys the personal-data gate withholds when the workspace flag is off. */
export const SINK_PERSONAL_FIELDS: readonly string[] = Object.entries(SINK_SUBJECT_FIELDS)
  .filter(([, v]) => v.personal)
  .map(([k]) => k);

/** What a leaf must not be called, whatever else is true (ADR 0007). */
const MESSAGE_TEXT = /^(body|text|content|message|message_text|message_body|note_body)$/i;

/**
 * When a field travels.
 *
 * `always` sends it even when it is empty, which is how a CRM property gets
 * *cleared* rather than left holding last month's answer. `present` (the
 * default) omits it when the graph has nothing, so a sink never overwrites
 * something a human typed in the CRM with our blank; only a value Datum itself
 * wrote, and an undone merge took away, is emptied (`undoneMergeFields` in the
 * engine). Nobody types into a
 * warehouse row, so there it is `null` instead (`isSqlWarehouse`): a title that
 * came with a wrong merge must go when the merge is undone. `changed` sends it only
 * when this delivery's value differs from the last one we sent — the quiet
 * setting, for a property somebody's workflow watches.
 */
export const SinkFieldWhen = z.enum(['always', 'present', 'changed']);
export type SinkFieldWhen = z.infer<typeof SinkFieldWhen>;

export const SinkField = z.strictObject({
  /** A pointer into the rendered subject, e.g. `/primary_email`. */
  from: JsonPointer,
  /** The piece's own property name, e.g. `email`. */
  to: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z][A-Za-z0-9_.-]*$/, 'a property name is a plain identifier'),
  when: SinkFieldWhen.default('present'),
  /** Join an array value with this before sending; arrays otherwise stay arrays. */
  join: z.string().max(8).optional(),
  note: z.string().optional(),
  /**
   * What an erasure writes here instead of the blank the kind implies — and
   * what the dissolution of a one-person organisation writes into its name,
   * domain, key and GitHub login fields (`dissolveSinkFields`).
   *
   * For the one field a vendor will not accept empty — Salesforce's required
   * `LastName` — and for the warehouse columns whose type refuses `''`. There
   * is deliberately no matching `default` for the *upsert* path: a value this
   * file invents would be PATCHed over whatever a customer's own admin had
   * typed into that field, every time the golden record happened to have
   * nothing to say, and silently. A create that fails with
   * REQUIRED_FIELD_MISSING is the honest outcome, and this file's header says
   * so.
   */
  redact_value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  /**
   * Cut a time to whole milliseconds, for a far side whose time format has no
   * more digits. Salesforce documents three, and refuses a whole record for one
   * value it cannot read.
   */
  precision: z.literal('millisecond').optional(),
});
export type SinkField = z.infer<typeof SinkField>;

/** A time as this field sends it, cut rather than rounded so it is never in the future. */
export const sinkFieldTime = <T>(field: Pick<SinkField, 'precision'>, value: T): T | string =>
  field.precision === 'millisecond' && typeof value === 'string'
    ? value.replace(/(\.\d{3})\d+Z$/, '$1Z')
    : value;

/**
 * One request the sink makes of the piece.
 *
 * `body` may carry four tokens and nothing else: `{key_property}`, `{key}` (the
 * member id), `{fields}` (the mapped property object) and `{survivor}` (the
 * merge target). A token is replaced with the *value*, not interpolated into a
 * string, so nothing a member's name contains can change the shape of a request.
 */
/**
 * How a piece is handed a request.
 *
 * `http` composes `custom_api_call`'s own props — method, url, headers, body —
 * and is what a CRM's REST API wants. `props` hands the filled `body` over *as*
 * the invocation's `propsValue` and ignores `path`, `method` and `query`, which
 * is what every piece that is not an HTTP API wants: Snowflake's `upsert_row`,
 * Postgres's `run-query`, S3's `upload-file`. Composing an HTTP request for them
 * would send a `url` prop to an action that has no such prop and silently write
 * nothing.
 *
 * The default is derived rather than declared, because it is derivable:
 * `custom_api_call` *is* the HTTP surface, and anything else is a typed action
 * with props of its own. A mapping may still say so explicitly.
 */
export const SinkTransport = z.enum(['http', 'props', 'sheet']);

/**
 * What a `sheet` action asks the host to do. A spreadsheet has no upsert, so a
 * row is found by **our** id in the key column — a bounded read of
 * that one column — and then updated in place or appended; the host composes the
 * piece's `custom_api_call` requests itself, the way it composes SQL for
 * Postgres, so nothing in a mapping names a range or a formula.
 */
export const SHEET_OPS = [
  'check',
  'create',
  'provision',
  'upsert',
  'redact',
  'merge',
  'dissolve',
] as const;
export type SinkTransport = z.infer<typeof SinkTransport>;

export const SinkAction = z.strictObject({
  /** The piece action's name, e.g. `custom_api_call`. */
  action: z.string().min(1).max(128),
  transport: SinkTransport.optional(),
  method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']).default('POST'),
  /** Path on the piece's own base URL. `{key}` is the only token allowed here. */
  path: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^\/[A-Za-z0-9._~\-/{}]*$/, 'a sink path is a relative path, not a URL'),
  query: z.record(z.string().min(1), z.union([z.string(), z.number()])).default({}),
  body: z.unknown().optional(),
  /** Where the far system's own id for the record is in the response. */
  far_id: JsonPointer.optional(),
  /** Statuses that mean it worked. Anything else 4xx is a skip, 5xx a retry. */
  ok_status: z.array(z.number().int().min(100).max(599)).default([200, 201, 202, 204]),
});
export type SinkAction = z.infer<typeof SinkAction>;

export const SinkHeader = z
  .strictObject({
    piece: z
      .string()
      .regex(/^@activepieces\/piece-[a-z0-9-]+$/)
      .optional(),
    adapter: z.enum(['amplitude', 'segment', 'mixpanel', 'posthog', 'bigquery']).optional(),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    kind: z.enum(['crm', 'warehouse', 'analytics']),
    /**
     * The custom property the far record is keyed on. Never an email address
     * (ADR 0031): an address moves, and matching on one would merge two of
     * somebody else's records on our say-so.
     */
    key_property: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-z][a-z0-9_]*$/, 'a key property is a lower-case identifier'),
    merge_property: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_]*$/)
      .optional(),
    actions: z.strictObject({
      upsert: SinkAction,
      /** Required of a `crm` mapping: erasure is owed downstream (ADR 0016). */
      redact: SinkAction.optional(),
      merge: SinkAction.optional(),
      /**
       * An organisation mapping's only second action: what to do when a company
       * stops being derived.
       *
       * Not an erasure and not a merge — there is no `organisation.redacted` and
       * no `organisation.merged` — but a far record that goes on claiming a
       * community that is not there is a wrong answer an account team acts on.
       * The engine builds `{fields}` with `dissolveSinkFields`: the community
       * headcount is zeroed, CRM keys are cleared and warehouse keys retained.
       * Identifying fields are also blanked for a one-person organisation.
       */
      dissolve: SinkAction.optional(),
    }),
    /** `verify`'s read: does the key property exist on the far side? */
    key_property_check: SinkAction.optional(),
    /** `verify`'s write: create it. Absent means "a person has to do this". */
    key_property_create: SinkAction.optional(),
    /** What to tell somebody when the property is missing and we cannot make it. */
    key_property_hint: z.string().max(2000).optional(),
    /**
     * OAuth scopes the connection's grant must hold for this sink to write.
     * HubSpot asks for its write and schema scopes as *optional* scopes, so a
     * source-only install is never asked for CRM write; a sink on a
     * connection that was not granted them is told, by name, at `verify`.
     */
    scopes: z.array(z.string().min(1)).optional(),
    /**
     * `verify`'s read of every property this mapping writes, not only the key:
     * `records` points at the list of property objects (each with a `name`, and a
     * `type` where the far side has one) in the response.
     */
    properties_check: z
      .strictObject({
        action: SinkAction,
        records: JsonPointer,
      })
      .optional(),
    /**
     * `verify`'s first step when the connection names no container yet: make one
     * and record its id in the connection's config under `config_key`.
     * Google Sheets on `drive.file` is the reason: that grant reaches only files
     * this app created, so the sink creates its own
     * spreadsheet rather than being pointed at somebody's.
     */
    provision: z
      .strictObject({
        action: SinkAction,
        config_key: z.string().regex(/^[a-z][a-z0-9_]*$/),
      })
      .optional(),
    /**
     * OAuth scopes an older grant on this connection kind may hold instead of
     * the ones its setup requests. Such a grant keeps working; `verify` says
     * so, and says not to reconnect it without reading the mapping's docs, since a
     * new grant would be the narrower one.
     */
    legacy_scopes: z.array(z.string().min(1)).optional(),
    /**
     * The event topics this mapping acts on.
     *
     * A member mapping leaves it out: the member family is what a sink subscribes
     * to and `SINK_TOPICS` in the engine is the list. An organisation mapping
     * must say, because the three organisation topics are not interchangeable —
     * `organisation.created` and `organisation.updated` are upserts and
     * `organisation.dissolved` is the mapping's `dissolve`, so a file that named
     * a topic it has no action for would be subscribing to nothing.
     */
    topics: z.array(z.string().min(1).max(64)).min(1).optional(),
    /**
     * The reviewed SHA-512 of the piece's published archive, exactly as
     * `PieceHeader.integrity` carries one.
     *
     * A sink may name a piece that no *ingest* mapping does — Salesforce,
     * Snowflake, Postgres and S3 are write-only — and such a piece has no entry in
     * `pieces/` to pin it. A mapping that declares a digest is verified on install
     * and on every invocation; one that does not relies on a shared pin for the
     * same package. A documentation table alone gives `installPiece` nothing to
     * check against.
     */
    integrity: z
      .string()
      .regex(/^sha512-[A-Za-z0-9+/]+=*$/)
      .optional(),
    lockfile: PieceLockfile.optional(),
    /** Same argument, same shape, as `PieceHeader.licence_override`. */
    licence_override: LicenceOverride.optional(),
    /** The piece's auth type, when no ingest mapping declares it for this package. */
    auth_type: z.enum(['OAUTH2', 'CUSTOM_AUTH', 'SECRET_TEXT', 'BASIC_AUTH']).optional(),
    /**
     * What a connection of this piece holds, and what the piece is handed as its
     * auth — the write direction's half of `PieceHeader.setup` / `auth_props`.
     *
     * A sink writes through a *piece connection*, so sink-only pieces need these
     * fields to define a connection kind and hold credentials. They are authored
     * exactly as an ingest mapping's are — read off the pinned bundle's own
     * `PieceAuth`. A sink-only piece has no backfill recipe and no trigger, which
     * is what `connection verify` says about it.
     */
    auth_props: PieceAuthProps.default({}),
    props: PieceProps.default({}),
    setup: ConnectorSetup.optional(),
  })
  .superRefine((header, ctx) => {
    if (
      header.kind === 'analytics' || (header.kind === 'warehouse' && header.adapter === 'bigquery')
        ? header.adapter === undefined || header.piece !== undefined
        : header.piece === undefined || header.adapter !== undefined
    )
      ctx.addIssue({
        code: 'custom',
        message:
          'analytics requires a reviewed adapter and no piece; crm/warehouse require a reviewed Activepieces piece and no adapter',
      });
  })
  .transform((header) => ({
    ...header,
    piece: header.piece ?? `@ocmgr/adapter-${header.adapter}`,
  }));
export type SinkHeader = z.infer<typeof SinkHeader>;

/** A warehouse erasure retains structure and blanks every personal locator/list. */
export function redactWarehouseActivityFields(
  subject: Record<string, unknown>,
): Record<string, unknown> {
  const out = Object.fromEntries(
    WAREHOUSE_ACTIVITY_COLUMNS.map((key) => [key, subject[key] ?? null]),
  );
  for (const key of ACTIVITY_DETAILS) out[key] = null;
  out.tags = [];
  out.organisation_ids = [];
  out.redacted = true;
  return out;
}

/** Shared by REST, MCP and CLI; secrets belong to the connection, never here. */
export { AnalyticsSinkConfig } from './analytics-sink.js';
export const ANALYTICS_TOPICS = [
  'activity.created',
  'member.created',
  'member.updated',
  'member.merged',
  'member.redacted',
  'segment.member_entered',
  'segment.member_left',
  ...ORGANISATION_TOPICS,
] as const;

/**
 * Every property name a delivery of this mapping can write on the far side:
 * the key, each field's target and the merge marker.
 */
export function sinkWrittenProperties(mapping: SinkMapping): string[] {
  return [
    ...new Set([
      mapping.sink.key_property,
      ...mapping.fields.map((field) => field.to),
      ...(mapping.sink.merge_property ? [mapping.sink.merge_property] : []),
    ]),
  ];
}

/** `http` unless the action says otherwise, or is not `custom_api_call`. */
export function sinkTransport(action: SinkAction): SinkTransport {
  return action.transport ?? (action.action === 'custom_api_call' ? 'http' : 'props');
}

/** One recorded subject and the properties the mapping must turn it into. */
export const SinkSample = z.object({
  name: z.string().min(1),
  action: z.enum(['upsert', 'redact', 'merge', 'dissolve']).default('upsert'),
  /** A rendered member payload, as the engine's renderer produces one. */
  subject: z.record(z.string(), z.unknown()).default({}),
  /** Evaluate this sample with the personal-data gate off. */
  personal_data: z.boolean().default(true),
  /**
   * A `dissolve` of an organisation that was personal (at most one person in
   * the community) when it was last sent, which also blanks its name, domain,
   * key and GitHub login. Meaningless on any other action.
   */
  personal_organisation: z.boolean().optional(),
  expect: z.object({
    /** Exactly the properties the mapping must produce, in any order. */
    properties: z.record(z.string(), z.unknown()).optional(),
    /** Property names the sample must *not* produce — the gate's own test. */
    absent: z.array(z.string()).optional(),
  }),
});
export type SinkSample = z.infer<typeof SinkSample>;

export const SinkMapping = z.object({
  id: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'a sink mapping id is lower-case, digits and hyphens'),
  /** Bumped when a change to this file changes what it sends. */
  version: z.number().int().min(1),
  /** A person, a derived organisation or an activity. See `SinkSubjectKind`. */
  subject: SinkSubjectKind.default('member'),
  title: z.string().min(1),
  description: z.string().optional(),
  docs: z.string().optional(),
  sink: SinkHeader,
  fields: z.array(SinkField).min(1),
  samples: z.array(SinkSample).default([]),
});
export type SinkMapping = z.infer<typeof SinkMapping>;

/** Every `{token}` a sink request body or path may carry. */
export const SINK_TOKENS = ['key', 'key_property', 'fields', 'survivor'] as const;
export type SinkToken = (typeof SINK_TOKENS)[number];

function tokensIn(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\{([a-z_]+)\}/g)) out.add(match[1] as string);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) tokensIn(item, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      tokensIn(key, out);
      tokensIn(item, out);
    }
  }
}

function checkAction(
  mapping: SinkMapping,
  which: string,
  action: SinkAction,
  fail: (m: string) => never,
): void {
  const tokens = new Set<string>();
  tokensIn(action.path, tokens);
  tokensIn(action.query, tokens);
  tokensIn(action.body, tokens);
  for (const token of tokens) {
    if (!(SINK_TOKENS as readonly string[]).includes(token)) {
      fail(
        `action \`${which}\` uses \`{${token}}\`, which is not one of ${SINK_TOKENS.join(', ')}`,
      );
    }
  }
  if (which === 'merge' && supportsWarehouseMergeMarker(mapping)) {
    // An opt-in retirement replaces the old projection at the same key.
    if (!tokens.has('fields') || !isDeepStrictEqual(action, mapping.sink.actions.upsert))
      fail('a warehouse merge must write {fields} through the same keyed action as an upsert');
  } else if (which === 'merge' && !tokens.has('survivor')) {
    fail('the `merge` action must name `{survivor}`, or it cannot re-point anything');
  }
  if (sinkTransport(action) === 'sheet') {
    const op = (action.body as { op?: unknown } | undefined)?.op;
    if (action.action !== 'custom_api_call' || !(SHEET_OPS as readonly unknown[]).includes(op)) {
      fail(
        `action \`${which}\` is a sheet action, so it is \`custom_api_call\` with a body ` +
          `naming one of ${SHEET_OPS.join(', ')} as its \`op\``,
      );
    }
    if (mapping.sink.kind !== 'warehouse')
      fail('a sheet is a warehouse: one row per subject, keyed on our id');
  }
  if (sinkTransport(action) === 'props') {
    if (action.body === null || typeof action.body !== 'object' || Array.isArray(action.body)) {
      fail(
        `action \`${which}\` is handed to a piece as its props, so its \`body\` must be an object ` +
          'of that action’s own property names',
      );
    }
  }
  /*
   * A merge that re-points the loser onto the survivor's key leaves two records
   * carrying one id, and an upsert that matches two records fails. Whichever way
   * a mapping resolves that — clear the loser's key, or mark it — the marker has
   * to be there, or the duplicate is invisible on the far side.
   */
  if (which === 'merge') {
    const body = JSON.stringify(action.body ?? {});
    const writesKeyToSurvivor = new RegExp(
      `"${mapping.sink.key_property.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}"\\s*:\\s*"\\{survivor\\}"`,
      'i',
    ).test(body);
    if (writesKeyToSurvivor && !/merged[_.]?into/i.test(body)) {
      fail(
        'the `merge` action writes `{survivor}` into the key property, which leaves two far ' +
          'records sharing one id. It must also write a `merged_into` marker, so the duplicate ' +
          'is visible over there and `verify` can insist the key field is not unique',
      );
    }
  }
  if (mapping.sink.kind === 'crm' && (which === 'upsert' || which === 'dissolve')) {
    if (!tokens.has('key')) {
      fail(
        `the \`${which}\` action must name \`{key}\`: a CRM sink addresses a far record by ` +
          `\`/${sinkKeyField(mapping.subject, mapping.sink.kind)}\` and by nothing else`,
      );
    }
  }
}

/** The checks that make a mapping refusable rather than merely wrong. */
export function checkSinkMapping(mapping: SinkMapping, file: string): void {
  const fail = (message: string): never => {
    throw new MappingError(file, `${mapping.id}: ${message}`);
  };
  if (mapping.samples.length === 0) fail('a sink mapping without samples does not load');
  const vocabulary = sinkSubjectFields(mapping.subject, mapping.sink.kind);
  const keyField = sinkKeyField(mapping.subject, mapping.sink.kind);
  if (mapping.sink.kind === 'analytics') {
    if (mapping.subject !== 'activity') fail('analytics mappings use the activity subject');
    if (!mapping.sink.actions.redact || !mapping.sink.actions.merge)
      fail('analytics requires redact and merge actions');
    for (const topic of mapping.sink.topics ?? [])
      if (!(ANALYTICS_TOPICS as readonly string[]).includes(topic))
        fail(`unknown analytics topic ${topic}`);
  } else if (mapping.subject === 'activity') {
    if (
      mapping.sink.kind !== 'warehouse' ||
      ![
        '@activepieces/piece-postgres',
        '@activepieces/piece-snowflake',
        '@activepieces/piece-amazon-s3',
        '@ocmgr/adapter-bigquery',
      ].includes(mapping.sink.piece)
    )
      fail('activity requires an approved warehouse or analytics mapping; Sheets is excluded');
    if (!mapping.sink.actions.redact || mapping.sink.actions.merge || mapping.sink.actions.dissolve)
      fail('warehouse activity requires redact and must not rewrite keys on merge');
    if (mapping.sink.key_property !== 'activity_id')
      fail('warehouse activity key must be activity_id');
    if (
      !mapping.sink.topics?.includes('activity.created') ||
      mapping.sink.topics.some((t) => !['activity.created', 'member.redacted'].includes(t))
    )
      fail('warehouse activity topics are activity.created and member.redacted');
    if (
      WAREHOUSE_ACTIVITY_COLUMNS.some(
        (key) => !mapping.fields.some((f) => f.from === `/${key}` && f.to === key),
      )
    )
      fail('warehouse activity mappings must carry the shared column set');
  } else if (mapping.subject === 'member') {
    if (mapping.sink.kind === 'crm' && mapping.sink.actions.redact === undefined) {
      fail(
        'a `crm` sink mapping needs a `redact` action: erasure is owed downstream (ADR 0016), and a ' +
          'sink that can write but not unwrite launders a deletion request into somebody else’s database',
      );
    }
    /*
     * The other half of the same rule. `dissolve` answers
     * `organisation.dissolved`, and a person does not dissolve: they are merged
     * away, which is `merge`, or erased, which is `redact`. A member mapping
     * declaring one would be a claim about an event this sink can never
     * receive.
     */
    if (mapping.sink.actions.dissolve !== undefined) {
      fail(
        'a `member` mapping must not declare `dissolve`: there is no `member.dissolved` topic. A ' +
          'person is merged away (`merge`) or erased (`redact`); a derived organisation is what ' +
          'stops being derived',
      );
    }
  } else {
    /*
     * An organisation is not a person, so the two actions that exist because
     * people are people do not apply, and declaring one would be a claim about
     * an event nothing publishes. Erasure reaches an organisation record
     * through the members it was derived from: an organisation with nobody in
     * it stops being derived, which produces `organisation.dissolved`.
     */
    for (const which of ['redact', 'merge'] as const) {
      if (mapping.sink.actions[which] !== undefined) {
        fail(
          `an \`organisation\` mapping must not declare \`${which}\`: there is no ` +
            `\`organisation.${which === 'redact' ? 'redacted' : 'merged'}\` topic, and an ` +
            'organisation is derived from its members rather than erased or merged on its own',
        );
      }
    }
    if (mapping.sink.topics === undefined) {
      fail(
        'an `organisation` mapping must name the topics it acts on: there is no organisation ' +
          `family to default to. They are: ${ORGANISATION_TOPICS.join(', ')}`,
      );
    }
    for (const topic of mapping.sink.topics ?? []) {
      if (!(ORGANISATION_TOPICS as readonly string[]).includes(topic)) {
        fail(
          `topic \`${topic}\` is not an organisation topic. They are: ` +
            ORGANISATION_TOPICS.join(', '),
        );
      }
    }
    /*
     * A mapping that subscribes to the dissolution and has nothing to do about
     * it delivers a row that skips with "the mapping has no `dissolve` action",
     * for ever, once per company that goes quiet. Saying so at load is the
     * whole habit of this file.
     */
    if (
      mapping.sink.topics?.includes('organisation.dissolved') === true &&
      mapping.sink.actions.dissolve === undefined
    ) {
      fail(
        'this mapping subscribes to `organisation.dissolved` and declares no `dissolve` action, ' +
          'so every dissolution would be a delivery with nothing to send',
      );
    }
    if (
      mapping.sink.actions.dissolve !== undefined &&
      mapping.sink.topics?.includes('organisation.dissolved') !== true
    ) {
      fail(
        'this mapping declares a `dissolve` action and does not subscribe to ' +
          '`organisation.dissolved`, so nothing would ever run it',
      );
    }
  }
  const marker = mapping.sink.merge_property?.toLowerCase();
  if (marker !== undefined) {
    if (
      marker === mapping.sink.key_property.toLowerCase() ||
      mapping.fields.some((field) => field.to.toLowerCase() === marker)
    ) {
      fail('merge_property must not overwrite the key or a mapped field');
    }
    const create = mapping.sink.key_property_create;
    if (create !== undefined) {
      const declares = (value: unknown): boolean => {
        if (Array.isArray(value)) return value.some(declares);
        if (value === null || typeof value !== 'object') return false;
        return Object.entries(value).some(
          ([key, item]) =>
            (key === 'name' && typeof item === 'string' && item.toLowerCase() === marker) ||
            declares(item),
        );
      };
      if (!declares(create.body)) fail('key_property_create must declare merge_property');
    }
  }
  const seen = new Set<string>();
  for (const field of mapping.fields) {
    const key = field.from.replace(/^\//, '');
    if (mapping.sink.kind === 'warehouse' && !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(field.to)) {
      fail(`warehouse field \`${field.to}\` must be a plain SQL identifier`);
    }
    if (
      vocabulary[key] === undefined &&
      !(mapping.subject === 'organisation' && /^custom\.[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(key))
    ) {
      fail(
        `field \`${field.from}\` is not something this graph holds about a ${mapping.subject}. ` +
          `The vocabulary is: ${Object.keys(vocabulary).join(', ')}`,
      );
    }
    if (MESSAGE_TEXT.test(field.to) || MESSAGE_TEXT.test(key)) {
      fail(`field \`${field.to}\` is message text, which activity records do not hold (ADR 0007)`);
    }
    if (/verif/i.test(field.to) && key !== 'email_verified') {
      fail(
        `field \`${field.to}\` claims something is verified from \`${field.from}\`. Only ` +
          '`/email_verified` says whether a source proved an address',
      );
    }
    if (seen.has(field.to)) fail(`two fields both write \`${field.to}\``);
    seen.add(field.to);
    /*
     * The key is the member id and nothing else (ADR 0031).
     *
     * `{fields}` and `{key}` land in the same property object on the far side —
     * every launch mapping's body merges the mapped properties into the record
     * the key names — so a field whose `to` is the key property *overwrites the
     * key*. A mapping with `from: /primary_email, to: <key_property>` would key
     * somebody else's CRM on an address: matching two of their records on our
     * evidence, and on a value that moves the moment a better observation
     * arrives. Case-insensitively, because Salesforce's field API names are
     * matched that way and `ocmgr_member_id__c` is `OCMGR_Member_Id__c`.
     */
    if (field.to.toLowerCase() === mapping.sink.key_property.toLowerCase() && key !== keyField) {
      fail(
        `field \`${field.to}\` writes the key property \`${mapping.sink.key_property}\` from ` +
          `\`${field.from}\`. The key a far record is upserted on is \`/${keyField}\` and nothing ` +
          'else: an address or a domain moves, and matching on one merges two of somebody else’s ' +
          'records on our say-so',
      );
    }
  }
  for (const [which, action] of Object.entries(mapping.sink.actions)) {
    if (action !== undefined) checkAction(mapping, which, action as SinkAction, fail);
  }
  for (const which of ['key_property_check', 'key_property_create'] as const) {
    const action = mapping.sink[which];
    if (action !== undefined) checkAction(mapping, which, action, fail);
  }
  if (mapping.sink.properties_check !== undefined) {
    checkAction(mapping, 'properties_check', mapping.sink.properties_check.action, fail);
    // The hint is what a person reads when the app may not create properties:
    // it must name every one a delivery writes, or verify passes on the key and
    // every upsert is refused for the rest.
    const hint = mapping.sink.key_property_hint ?? '';
    const unnamed = sinkWrittenProperties(mapping).filter(
      (name) => !new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(hint),
    );
    if (unnamed.length > 0)
      fail(
        `key_property_hint must name every property the mapping writes; missing ${unnamed.join(', ')}`,
      );
  }
  if (mapping.sink.provision !== undefined) {
    const action = mapping.sink.provision.action;
    checkAction(mapping, 'provision', action, fail);
    if (
      sinkTransport(action) !== 'sheet' ||
      (action.body as { op?: unknown } | undefined)?.op !== 'provision'
    )
      fail('`provision` is a sheet action whose `op` is `provision`');
  }
  for (const sample of mapping.samples) {
    if (mapping.sink.actions[sample.action] === undefined) {
      fail(`sample "${sample.name}" names action \`${sample.action}\`, which the mapping lacks`);
    }
  }
}

export function parseSinkMapping(text: string, file: string): SinkMapping {
  let document: unknown;
  try {
    document = parseYaml(text);
  } catch (err) {
    throw new MappingError(file, err instanceof Error ? err.message : String(err));
  }
  const parsed = SinkMapping.safeParse(document);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new MappingError(file, `not a valid sink mapping:\n${issues}`);
  }
  checkSinkMapping(parsed.data, file);
  return parsed.data;
}

export function loadSinkMappingFile(file: string): SinkMapping {
  return parseSinkMapping(readFileSync(file, 'utf8'), file);
}

/** Where the shipped sink mappings live. */
export function builtinSinkDir(): string {
  return join(builtinCatalogueDir(), 'sinks');
}

export interface SinkCatalogue {
  byId: Map<string, SinkMapping>;
  files: Map<string, string>;
}

/**
 * Load every `*.yaml` in the sinks directory, id-matched to its file name for
 * `loadCatalogue`'s reason: the id is what a `sinks` row stores, and a file that
 * answers to a different name than it is called is the kind of thing nobody
 * finds for an afternoon.
 */
export function loadSinkCatalogue(dir: string = builtinSinkDir()): SinkCatalogue {
  // Read once per process when it is the shipped directory, as `loadCatalogue`
  // does: `sinkMappingById` resolves a mapping for every sink delivery.
  if (!isBuiltin(dir)) return readSinkCatalogue(dir);
  let read = sinkCache.get(dir);
  if (read === undefined) {
    read = readSinkCatalogue(dir);
    sinkCache.set(dir, read);
  }
  return { byId: new Map(read.byId), files: new Map(read.files) };
}
const sinkCache = new Map<string, SinkCatalogue>();

function readSinkCatalogue(dir: string): SinkCatalogue {
  const byId = new Map<string, SinkMapping>();
  const files = new Map<string, string>();
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith('.yaml') || n.endsWith('.yml'))
      .sort();
  } catch {
    // No sinks directory is an install with no sink mappings, not a failure.
    return { byId, files };
  }
  for (const name of names) {
    const file = join(dir, name);
    const mapping = loadSinkMappingFile(file);
    const expected = name.replace(/\.ya?ml$/, '');
    if (mapping.id !== expected) {
      throw new MappingError(file, `declares id \`${mapping.id}\` but is named \`${expected}\``);
    }
    const clash = files.get(mapping.id);
    if (clash !== undefined) {
      throw new MappingError(file, `id \`${mapping.id}\` is also in ${basename(clash)}`);
    }
    byId.set(mapping.id, mapping);
    files.set(mapping.id, file);
  }
  return { byId, files };
}

export class UnknownSinkMappingError extends Error {
  constructor(
    readonly id: string,
    known: readonly string[],
  ) {
    super(`unknown sink mapping \`${id}\`. The catalogue has: ${known.join(', ') || '(nothing)'}`);
    this.name = 'UnknownSinkMappingError';
  }
}

export function sinkMappingById(
  id: string,
  catalogue: SinkCatalogue = loadSinkCatalogue(),
): SinkMapping {
  const mapping = catalogue.byId.get(id);
  if (mapping === undefined)
    throw new UnknownSinkMappingError(id, [...catalogue.byId.keys()].sort());
  return mapping;
}

// ---------------------------------------------------------------------------
// Applying a mapping
// ---------------------------------------------------------------------------

export interface ApplySinkFieldsOptions {
  /**
   * The workspace's `events_include_personal_data`. With it off, a field whose
   * source is personal is **absent** from what the piece is handed rather than
   * sent empty — "we have nothing to say about this" rather than "clear it".
   */
  includePersonalData: boolean;
  /** The field names this workspace lets travel. Empty means every one. */
  allow?: readonly string[];
  /** What the last delivery sent, for `when: changed`. */
  previous?: Readonly<Record<string, unknown>>;
  /**
   * Write `null` for a field the graph has no value for, rather than leave it
   * out. A field the personal-data gate or the workspace's list withholds is
   * still left out.
   */
  clearEmpty?: boolean;
}

const empty = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === '' ||
  (Array.isArray(value) && value.length === 0);

/**
 * The mapping, applied: a rendered subject in, the piece's properties out.
 *
 * Pure, and deliberately so. The samples in every mapping run through this
 * function and nothing else, so "what does this mapping send?" is answerable
 * without a database, a credential or a network — which is what makes the
 * personal-data gate testable rather than merely asserted.
 */
export function applySinkFields(
  mapping: SinkMapping,
  subject: Readonly<Record<string, unknown>>,
  options: ApplySinkFieldsOptions,
): Record<string, unknown> {
  const allow =
    options.allow === undefined || options.allow.length === 0 ? null : new Set(options.allow);
  const out: Record<string, unknown> = {};
  for (const field of mapping.fields) {
    const key = field.from.replace(/^\//, '');
    // The key always travels: narrowing away the field that says which record
    // this is leaves an upsert that cannot identify one.
    if (
      key !== sinkKeyField(mapping.subject, mapping.sink.kind) &&
      allow !== null &&
      !allow.has(field.to) &&
      !allow.has(key)
    )
      continue;
    const spec = sinkSubjectFields(mapping.subject, mapping.sink.kind)[key];
    // The gate. Absent, not blank: see `ApplySinkFieldsOptions`.
    if (spec?.personal === true && !options.includePersonalData) {
      if (mapping.subject === 'activity' && mapping.sink.kind === 'warehouse') out[field.to] = null;
      continue;
    }
    const raw = subject[key];
    if (mapping.subject === 'activity' && mapping.sink.kind === 'warehouse') {
      out[field.to] = raw ?? null;
      continue;
    }
    let value = Array.isArray(raw) && field.join !== undefined ? raw.join(field.join) : raw;
    value = sinkFieldTime(field, value);
    if (empty(value)) {
      if (field.when !== 'always' && options.clearEmpty !== true) continue;
      // The one thing `always` is for: clearing a property whose value has gone
      // away. A joined list clears to an empty string rather than to `[]`,
      // because that is what the far side was sent when it had members.
      if (field.when !== 'always') value = null;
      else value = Array.isArray(raw) && field.join === undefined ? [] : '';
    }
    if (
      field.when === 'changed' &&
      options.previous !== undefined &&
      JSON.stringify(options.previous[field.to]) === JSON.stringify(value)
    ) {
      continue;
    }
    out[field.to] = value;
  }
  if (mapping.sink.merge_property) out[mapping.sink.merge_property] = '';
  return out;
}

/**
 * What an erasure sends: every property this mapping writes, blanked, and the
 * key (ADR 0016, ADR 0031).
 *
 * Here rather than in the engine because two callers need the same answer and
 * one of them has no database. The engine builds a delivery's properties with
 * it; `sampleProperties` below evaluates a `redact` sample with it, so a recorded
 * sample answers "what does an erasure actually send?" rather than answering
 * "what would an upsert of an empty subject send?", which is a different and
 * much emptier object — a `present` field is *absent* from an upsert and is
 * `''` in a redaction, and the difference is exactly whether last month's answer
 * is still sitting in somebody's CRM.
 *
 * Every field is blanked, not the ones the workspace allowed and not the ones
 * the gate would have released: a mapping that grew a field last week must not
 * leave it behind, and a workspace that turned personal data off after sending
 * an address still has an address over there to clear.
 */
export function redactSinkFields(mapping: SinkMapping, key: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keyed = false;
  for (const field of mapping.fields) {
    if (field.to.toLowerCase() === mapping.sink.key_property.toLowerCase()) {
      out[field.to] = key;
      keyed = true;
    } else {
      out[field.to] =
        field.redact_value !== undefined
          ? field.redact_value
          : mapping.sink.kind === 'warehouse'
            ? null
            : '';
    }
  }
  /*
   * Only when no field already wrote it, and case-insensitively — otherwise
   * Salesforce gets `OCMGR_Member_Id__c` *and* `ocmgr_member_id__c`, which are
   * the same field spelt twice. A mapping that does not send the key as a field
   * still has to say which record to blank.
   */
  if (!keyed) out[mapping.sink.key_property] = key;
  if (mapping.sink.merge_property) out[mapping.sink.merge_property] = '';
  return out;
}

/**
 * The organisation fields that can name a person: the same four an
 * `organisation.*` event withholds for a one-person organisation
 * (`ORGANISATION_IDENTITY_KEYS` in `@ocmgr/events`; a test keeps them equal).
 * `key` is among them because `domain:ada-lovelace.com` is the domain again.
 */
export const ORGANISATION_PERSONAL_SINK_FIELDS: readonly string[] = [
  'key',
  'name',
  'domain',
  'github_login',
];

/**
 * What a dissolution sends: the key property cleared, and the community
 * headcount zeroed.
 *
 * An organisation that stops being derived is not necessarily an erasure, but
 * a Company still claiming "14 people in this community" is a wrong answer an
 * account team acts on. So the two fields that are *ours* are corrected and
 * every other field is left exactly as it is,
 * including everything the customer's own staff typed into that record.
 *
 * A **warehouse** keeps its key and zeroes the community headcount. A row keyed on the
 * organisation id with the key blanked is a row nothing can address or update,
 * which is the one thing worse than a stale row; the `dissolved` column the
 * engine stamps beside it is what a reader acts on, exactly as `redacted` is
 * for a member tombstone.
 *
 * `personal` is the one exception (ADR 0031's amendment):
 * an organisation that had at most one person in the community when it was
 * last sent may be that person — a vanity domain becomes "Ada Lovelace" — and
 * a dissolution is what follows their erasure. A CRM record left holding the
 * name and domain with no key is one nothing can reach again, so the fields
 * from `ORGANISATION_PERSONAL_SINK_FIELDS` are blanked as an erasure blanks
 * them: the field's `redact_value`, or `''` in a CRM and `null` in a warehouse.
 * A company that had two people when it was sent keeps its name; the engine
 * decides which this is from the delivery it last sent.
 */
export function dissolveSinkFields(
  mapping: SinkMapping,
  key: string,
  options: { personal?: boolean } = {},
): Record<string, unknown> {
  const warehouse = mapping.sink.kind === 'warehouse';
  const out: Record<string, unknown> = {};
  let keyed = false;
  for (const field of mapping.fields) {
    const from = field.from.replace(/^\//, '');
    if (field.to.toLowerCase() === mapping.sink.key_property.toLowerCase()) {
      out[field.to] = warehouse ? key : '';
      keyed = true;
    } else if (from === 'members') {
      out[field.to] = 0;
    } else if (options.personal === true && ORGANISATION_PERSONAL_SINK_FIELDS.includes(from)) {
      out[field.to] = field.redact_value !== undefined ? field.redact_value : warehouse ? null : '';
    }
  }
  if (!keyed) out[mapping.sink.key_property] = warehouse ? key : '';
  return out;
}

/**
 * The properties one recorded sample produces, by the action it names.
 *
 * A sample is the only thing in this repository that says what a mapping sends
 * without a credential, so it has to be evaluated by the code that will send it:
 * an `upsert` through `applySinkFields`, a `redact` through `redactSinkFields`,
 * and a `merge` through whichever of the two its action's body actually asks
 * for. A merge that names `{survivor}` and no `{fields}` — Salesforce's, and
 * HubSpot's — sends no mapped property at all, and a sample that claimed
 * otherwise would document an upsert while calling itself a merge.
 */
export function sampleProperties(
  mapping: SinkMapping,
  sample: SinkSample,
): Record<string, unknown> {
  const key = String(sample.subject[sinkKeyField(mapping.subject, mapping.sink.kind)] ?? '');
  if (sample.action === 'redact')
    return mapping.subject === 'activity' && mapping.sink.kind === 'warehouse'
      ? redactWarehouseActivityFields(sample.subject)
      : redactSinkFields(mapping, key);
  if (sample.action === 'dissolve')
    return dissolveSinkFields(mapping, key, { personal: sample.personal_organisation === true });
  if (sample.action === 'merge') {
    if (supportsWarehouseMergeMarker(mapping)) return retiredWarehouseFields(mapping, key);
    const tokens = new Set<string>();
    tokensIn(mapping.sink.actions.merge?.body, tokens);
    if (!tokens.has('fields')) return {};
  }
  return applySinkFields(mapping, sample.subject, { includePersonalData: sample.personal_data });
}

/**
 * Fill an action's `{tokens}`.
 *
 * A token is replaced with the **value**, never interpolated into a string, so
 * nothing a member's name contains can change the shape of a request. A string
 * that is exactly one token becomes that token's value; a string that merely
 * contains one (a path segment) gets its string form, URL-encoded, because the
 * only place that happens is inside a path.
 */
export function fillSinkTokens(
  value: unknown,
  tokens: Readonly<Partial<Record<SinkToken, unknown>>>,
  encode = false,
): unknown {
  if (typeof value === 'string') {
    const whole = /^\{([a-z_]+)\}$/.exec(value);
    if (whole !== null) {
      const token = whole[1] as SinkToken;
      if (!(token in tokens))
        throw new Error(`sink action names {${token}}, which is not supplied`);
      return tokens[token];
    }
    return value.replace(/\{([a-z_]+)\}/g, (_, name: string) => {
      const replacement = tokens[name as SinkToken];
      if (replacement === undefined)
        throw new Error(`sink action names {${name}}, which is not supplied`);
      const text = String(replacement);
      return encode ? encodeURIComponent(text) : text;
    });
  }
  if (Array.isArray(value)) return value.map((item) => fillSinkTokens(item, tokens, encode));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        String(fillSinkTokens(key, tokens, encode)),
        fillSinkTokens(item, tokens, encode),
      ]),
    );
  }
  return value;
}
