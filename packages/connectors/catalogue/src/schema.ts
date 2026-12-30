/**
 * The shape of a catalogue mapping (ADR 0020). Zod only — no I/O, no file paths.
 *
 * A mapping says how one source's records become `IdentityFragment`s and
 * `ActivityEvent`s: which incoming column or field feeds which observation
 * field, whether the value may be called `verified`, what the external id is,
 * which rows are the same row, and what survivorship rank the source gets.
 *
 * It is deliberately **header-driven**. A mapping does not pin column *order*
 * or an exact header string; each column declares the aliases it answers to,
 * matched on a loose form (case, spaces, underscores and punctuation folded),
 * so a vendor renaming "Primary Email" to "Email Address" is one line in YAML
 * rather than a code change. Anything the alias table does not claim is still
 * seen — `unknown_columns: custom` turns it into a `custom:<header>` value the
 * importer reports rather than silently dropping.
 */
import {
  ActivityAttribution,
  ActivityContext,
  ConnectorSetup,
  ObservationField,
  ReplyKind,
  SourceKind,
} from '@ocmgr/core';
import { z } from 'zod';

/**
 * Value transforms, by name. Kept a closed list rather than an expression
 * language: a mapping is data a customer can edit, and a catalogue that can run
 * arbitrary code in a YAML file is a different security posture entirely.
 */
export const Transform = z.enum([
  /** Trim; drop the value when it is not shaped like an address. */
  'email',
  /** Strip a leading `@` and surrounding space. */
  'handle',
  /** GitHub login reference from a bare login or any github.com profile URL. */
  'github_ref',
  /** `twitter:<handle>` from a bare handle, `@handle`, or a twitter.com/x.com URL. */
  'twitter_ref',
  /** `linkedin:<slug>` from a bare slug or a linkedin.com/in/<slug> URL. */
  'linkedin_ref',
  /**
   * `discord:<username>` from a bare username. Discord is not one of core's
   * four profile platforms, so the ref is built here; it is still an `xref`
   * value, which blocks and scores on exact equality like any other.
   */
  'discord_ref',
  /** Absolute URL; a bare host gains `https://`. Dropped when unparseable. */
  'url',
  /**
   * A bare registrable host: scheme, `www.`, path, port and query removed, and
   * lower-cased. A company-domain column is a join key between people who work
   * at the same place, and `https://www.acme.com/` and `acme.com` are the same
   * company written two ways.
   */
  'domain',
  /** ISO 8601 instant from anything `Date` can read. Dropped when it cannot. */
  'datetime',
  /** Seconds since Unix epoch, as supplied by Reddit. */
  'unix_seconds',
  /**
   * A profile ref from any profile URL, through core's own resolver: a
   * `github.com/x` cell and a GitHub connector's `profile_url` land on the same
   * `github:x`, which is what lets them meet on the `url` blocking key.
   */
  'profile_ref',
  /** The leading segment of a combined "City, Region, Country" location. */
  'location_city',
  /** The trailing segment of a combined location, when there is more than one. */
  'location_country',
  /** Collapse internal whitespace, trim. */
  'text',
  /** The last path segment of a URI (a Calendly resource URI's uuid). */
  'last_segment',
]);
export type Transform = z.infer<typeof Transform>;

/** RFC 6901 only: selectors are data, never expressions. */
export const JsonPointer = z
  .string()
  .max(2048)
  .regex(/^(?:$|\/(?:[^~]|~[01])*)$/)
  .refine((value) => value.split('/').length <= 65, 'JSON pointer is too deep');
/** References are executable work, including repeated references to one column. */
const ColumnId = z.string().min(1).max(128);
const ColumnIds = z.array(ColumnId).max(128);
const HeaderNames = z.array(z.string().min(1).max(512)).max(128);
export const ColumnMapping = z
  .strictObject({
    /**
     * Headers this column answers to, in preference order. Matched on the
     * folded form, so `Primary Email`, `primary_email` and `primaryEmail` are
     * one alias, not three — list them anyway when a vendor's own docs use
     * them, because the table doubles as documentation of what we accept.
     */
    aliases: HeaderNames.min(1),
    pointer: JsonPointer.optional(),
    /** A reviewed piece column whose literal text may be a placeholder such as NA. */
    keep_placeholder: z.boolean().optional(),
    /** The observation field the value becomes. */
    field: ObservationField.optional(),
    /**
     * Route the value to the custom channel under this key instead of to an
     * observation field, for a column that is real data about the person but
     * belongs outside observations — tags, segment membership, a company domain.
     * Declaring it keeps it in the alias table (so it is documented, and is not
     * reported as an unknown column) while still surfacing it in the run
     * report, which `skip` would not.
     */
    custom_key: z.string().min(1).optional(),
    /**
     * What the custom channel's values *are*, for the columns whose meaning we
     * do know: `tag` and `segment` name a label rather than a value, and land
     * in the label tables (ADR 0023) rather than as a custom field. The default
     * is `custom` — a workspace's own field, keyed by `custom_key`.
     *
     * It is a separate key rather than a magic `custom_key` value because the
     * key is the customer's word ("Tags", "labels", "cohort") and the meaning
     * is ours; conflating them would make a column called `segments` a segment
     * in one export and a custom field in the next.
     */
    label_kind: z.enum(['tag', 'segment', 'custom']).default('custom'),
    /**
     * Whether the source *proved* this value rather than being told it.
     * ADR 0008: an export is a file someone hands us, so this is false for
     * every field of every export mapping. It exists because the same engine
     * serves CRM sources whose email column really is a verified login.
     */
    verified: z.boolean().default(false),
    transform: Transform.optional(),
    /** Split the cell on this character before mapping each part (e.g. `;`). */
    split: z.string().min(1).optional(),
    /**
     * Read another column's cell when the file carries no header of this
     * column's own — a second *reading* of one cell, under a different
     * transform.
     *
     * One column exists for it: Common Room's upload template puts the email
     * and the "unique identifier instead of email" in a single required
     * column, and which one a cell holds is decided by the value, not by the
     * header. Two columns over the same cell — one that only accepts an
     * address, one that takes the value verbatim — say exactly that, and the
     * external-id rule then prefers the address when there is one. A file that
     * *does* carry a separate `Identifier` header binds this column directly
     * and `reads` never fires.
     *
     * A cell no reading accepts is still reported as rejected; a cell some
     * other reading accepted is not, because nothing was lost.
     */
    reads: ColumnId.optional(),
    /**
     * Read the column, then deliberately drop it: it is already carried by
     * another rule (the id used as `external_id`), or it is a derived metric
     * that is not an observation about the person. Documents the decision, and
     * keeps the column out of the unknown-column report.
     */
    skip: z.boolean().default(false),
    /** Why this column maps the way it does. Rendered into the docs. */
    note: z.string().optional(),
    /**
     * A literal prepended to the value after its transform: the namespace of a
     * thread ref (`zoom:event:`) or the fixed half of a URL a source names only
     * by id (`https://www.youtube.com/watch?v=`). Data, not an expression.
     */
    prefix: z.string().min(1).max(256).optional(),
    /**
     * A JSON column whose value is fixed by the stream rather than read from
     * the record — `attendance_basis: joined` on a participant report, which
     * says *how* attendance is known and is the same for every row.
     */
    value: z.string().min(1).max(256).optional(),
    /**
     * A closed translation of the source's word into ours, applied after the
     * transform: `invitee.created` → `event_registered`. A value the table
     * does not name is dropped, never passed through, so a vendor adding an
     * event type cannot invent an activity type here.
     */
    map: z.record(z.string().min(1).max(128), z.string().min(1).max(128)).optional(),
    /**
     * Read one element of an array by a property of it, rather than by its
     * position: Typeform's `answers` is an array whose order is the form's,
     * and the email answer is the one whose `field.ref` the operator named.
     * `equals` may carry one `{prop}` placeholder, filled from the connection's
     * reviewed config by the pieces host; nothing else in the array is read.
     */
    select: z
      .strictObject({
        array: JsonPointer,
        where: JsonPointer,
        equals: z.string().min(1).max(256),
        value: JsonPointer,
      })
      .optional(),
  })
  .refine(
    (c) => [c.field !== undefined, c.custom_key !== undefined, c.skip].filter(Boolean).length === 1,
    { message: 'a column takes exactly one of `field`, `custom_key` or `skip: true`' },
  )
  .refine(
    (c) =>
      [c.pointer !== undefined, c.value !== undefined, c.select !== undefined].filter(Boolean)
        .length <= 1,
    { message: 'a column takes at most one of `pointer`, `value` or `select`' },
  );
export type ColumnMapping = z.infer<typeof ColumnMapping>;

/**
 * A field built from more than one column.
 *
 * The one case that matters for exports is a name split across `first_name` and
 * `last_name`: core's `name` is a single field, and emitting two half-names
 * would give the matcher two useless name keys instead of one good one. It is
 * general enough to serve the other shape too — pulling a country out of a
 * combined location string — because that is the same problem: the file's
 * columns and our fields do not line up one to one.
 */
export const DerivedField = z.object({
  field: ObservationField,
  /** Column ids whose raw cells are joined, in this order. */
  join: z.array(ColumnId).min(1).max(32),
  separator: z.string().default(' '),
  /** Transform applied to the joined string. */
  transform: Transform.optional(),
  verified: z.boolean().default(false),
  /**
   * Skip the derivation when this column produced a value of its own. A file
   * carrying `full_name` should not also get a name assembled from its
   * `first_name` and `last_name` columns.
   */
  unless: ColumnId.optional(),
  note: z.string().optional(),
});
export type DerivedField = z.infer<typeof DerivedField>;

/** How a record's stable external id is chosen. */
export const ExternalIdRule = z.object({
  /**
   * Column ids to try in order; the first non-empty one wins, prefixed with
   * its column id so two sources of id never collide in the same namespace
   * (`cr:1234` and `email:a@b.c` are different identities, and are meant to be).
   */
  from: ColumnIds.default([]),
  /**
   * What to do when every candidate is empty. `row_hash` keeps the row (a
   * SHA-256 of its mapped values), so a nameless, emailless row still becomes
   * an identity that a human can see and delete; `drop` refuses it.
   */
  fallback: z.enum(['row_hash', 'drop']).default('row_hash'),
});
export type ExternalIdRule = z.infer<typeof ExternalIdRule>;

export const StreamMapping = z.strictObject({
  /** Source placeholders that do not identify a person (e.g. deleted Reddit authors). */
  exclude_records: z
    .array(
      z.strictObject({
        pointer: JsonPointer,
        equals: z.union([z.string(), z.number(), z.boolean(), z.null()]),
      }),
    )
    .max(128)
    .default([]),
  /** JSON pointer to an array of records, or to one record. */
  records: JsonPointer.optional(),
  when: z
    .object({
      pointer: JsonPointer,
      equals: z.union([z.string(), z.number(), z.boolean(), z.null()]),
    })
    .optional(),
  /** `identity` emits fragments; `activity` emits an activity event per row. */
  kind: z.enum(['identity', 'activity']).default('identity'),
  description: z.string().optional(),
  /**
   * Column ids that identify this stream's file among the several a single
   * export unzips to. A file matches when it carries at least `min_matches` of
   * them; the highest-scoring stream wins.
   */
  detect: z
    .object({
      columns: ColumnIds.default([]),
      min_matches: z.number().int().min(1).default(1),
      /**
       * Column ids of which the file must carry **at least one** before this
       * stream can claim it at all — the column that makes a file this shape.
       * Common Room's upload template has one: the required
       * `Email or Identifier (Required)`, which no other file in a migration
       * carries.
       *
       * It is stronger than `columns`/`min_matches`, which only score. A
       * stream whose anchor is present is chosen over a stream that merely
       * scores higher, which is what makes "no mapping configured" a decidable
       * question rather than a popularity contest between two mappings that
       * both recognise `First Name`.
       */
      requires_one_of: ColumnIds.default([]),
      /**
       * Header names — not column ids — whose presence disqualifies this
       * stream outright, whatever else matches.
       *
       * `requires_one_of` alone cannot decide between two mappings whose
       * anchor *columns* share an alias. Common Room's upload template is
       * anchored on its required column, which also answers to the plain
       * `Email` its mapping UI binds; a Common Room data *export* that carries
       * an `Email` column therefore satisfies the upload anchor and, because
       * an anchor outranks any score, takes the whole export away from the
       * mapping written for it — `contact_token` stops being the external id
       * and `tags`, `segment_names` and the activity dates become opaque
       * custom values.
       *
       * A header the other file *cannot* have is the fact that settles it. It
       * is stated as a header rather than a column id because the whole point
       * is to name something this mapping does not declare a column for.
       * Matched on the folded form, like every other header.
       */
      excludes: HeaderNames.default([]),
    })
    .default({ columns: [], min_matches: 1, requires_one_of: [], excludes: [] }),
  external_id: ExternalIdRule.default({ from: [], fallback: 'row_hash' }),
  /**
   * Column ids whose values, together, decide that two rows are the same row.
   * Exports repeat people — one row per segment membership is a common shape —
   * and re-emitting the row is not harmful (observations dedupe) but it does
   * inflate every count in the run report and hides the duplicates a customer
   * should know about. Empty means "every row is distinct". In a CSV mapping the
   * other cells must agree as well: a row that carries anything new is kept.
   */
  dedupe_key: ColumnIds.default([]),
  /** Column id of the activity's own id (`activity` streams). */
  activity_id: ColumnId.optional(),
  /** Source-reported content and recipient keys, separate from payload and identity matching. */
  activity_context: z
    .strictObject({
      content_from: ColumnId,
      visibility_from: ColumnId.optional(),
      kind: ReplyKind.optional(),
      kind_from: ColumnId.optional(),
      target_content_from: ColumnId.optional(),
      /** Must map to the full external identity namespace, e.g. id:123. */
      target_identity_from: ColumnId.optional(),
    })
    .refine((value) => !(value.kind && value.kind_from), 'Choose kind or kind_from, not both')
    .refine(
      (value) =>
        !(value.target_content_from || value.target_identity_from) ||
        !!(value.kind || value.kind_from),
      'Reply targets require a relationship kind',
    )
    .optional(),
  /**
   * Source-reported conversion attribution (ADR 0046): the UTMs and click
   * token a conversion platform kept with a registration or a form. A closed
   * list, one column per field, and nothing else: a landing URL, a full
   * referrer or an ad-click id is never a field here. The named columns must
   * be `skip: true`, so a value is never also stored as a payload or a fragment.
   * A value that is not a valid label (or a 16-character token) is dropped on
   * its own; the activity is kept.
   *
   * `object_from` is the other shape, for a JSON push whose sender is the
   * customer's own site: one `ActivityAttribution` object at a pointer.
   * Valid fields are kept and invalid ones dropped without refusing delivery.
   */
  activity_attribution: z
    .strictObject({
      utm_source_from: ColumnId.optional(),
      utm_medium_from: ColumnId.optional(),
      utm_campaign_from: ColumnId.optional(),
      utm_content_from: ColumnId.optional(),
      utm_term_from: ColumnId.optional(),
      click_token_from: ColumnId.optional(),
      object_from: JsonPointer.refine((value) => value.startsWith('/')).optional(),
    })
    .refine((value) => Object.keys(value).length > 0, 'Name at least one attribution source')
    .refine(
      (value) => value.object_from === undefined || Object.keys(value).length === 1,
      'Choose object_from or attribution columns, not both',
    )
    .optional(),
  /**
   * Column ids whose values, joined with `:` and followed by the actor and the
   * activity's type, are the activity's id — for a fact that is one per person
   * per event rather than one per source row. A participant report lists a
   * person once per join; keyed on the webinar and the attendee, a rejoin is
   * the same attendance. Takes precedence over `activity_id`; an empty part
   * drops the activity.
   */
  activity_key: ColumnIds.default([]),
  /** Keep the earliest valid row per resolved activity ID on a JSON page. */
  earliest_per_activity: z.literal(true).optional(),
  /** Column id naming the activity's type (`activity` streams). */
  activity_type: ColumnId.optional(),
  /** Fallback activity type when the column is absent or empty. */
  activity_type_default: z.string().min(1).optional(),
  /**
   * Column id carrying the activity's timestamp.
   *
   * On an `activity` stream it is the event's date and the stream emits
   * nothing without it. An `identity` stream may declare one too: a contact
   * upload with an `Activity Date` column is a list of people *and* a
   * statement that each was active on a date, and dropping the date would
   * lose the only history such a file carries. The event is then attributed
   * to the row's own identity, and a row whose date is empty is still a
   * perfectly good identity row.
   */
  occurred_at: ColumnId.optional(),
  /** Column id carrying a URL that locates the activity on its source. */
  activity_ref: ColumnId.optional(),
  /** JSON pointer read only into the transient body; excluded from columns, IDs and observations. */
  body_pointer: JsonPointer.refine((value) => value.startsWith('/')).optional(),
  /**
   * Column ids identifying the person who performed the activity, tried in
   * order and resolved against the identity stream's external-id namespace so
   * an activity lands on the member the members file created.
   */
  actor_from: ColumnIds.default([]),
  columns: z
    .record(ColumnId, ColumnMapping)
    .refine((v) => Object.keys(v).length <= 128, 'At most 128 mapping columns are allowed'),
  /** Fields assembled from several columns, applied after the columns themselves. */
  derived: z.array(DerivedField).max(64).default([]),
  /**
   * What becomes of a header no alias claims. `custom` reports it as a
   * `custom:<header>` value; `ignore` says the source is known to carry
   * columns we have decided not to keep. On an `activity` stream, `custom`
   * keeps only a short `title` and a few IDs (`keepsUnknownColumn`), because
   * any other column could hold message text.
   */
  unknown_columns: z.enum(['custom', 'ignore']).default('custom'),
});
export type StreamMapping = z.infer<typeof StreamMapping>;

/** One recorded input row and what applying the mapping to it must produce. */
export const MappingSample = z.object({
  name: z.string().min(1),
  stream: z.string().min(1),
  row: z.record(z.string(), z.string()).default({}),
  /** One JSON record, before the stream's pointer selectors are applied. */
  json: z.unknown().optional(),
  /**
   * Connection config for a piece mapping whose columns name a `{prop}`: the
   * values the host would substitute before applying the mapping.
   */
  config: z.record(z.string(), z.string()).default({}),
  expect: z.object({
    externalId: z.string().optional(),
    /** Every fragment the row must produce, in any order. */
    fragments: z
      .array(
        z.object({
          field: ObservationField,
          value: z.string(),
          verified: z.boolean().default(false),
        }),
      )
      .optional(),
    /** Fragment fields the row must *not* produce. */
    absentFields: z.array(ObservationField).optional(),
    custom: z.record(z.string(), z.string()).optional(),
    activity: z
      .object({
        externalId: z.string().optional(),
        type: z.string().optional(),
        occurredAt: z.string().optional(),
        identityExternalId: z.string().optional(),
        ref: z.string().optional(),
        /** Exactly the payload the activity must carry — nothing more. */
        payload: z.record(z.string(), z.string()).optional(),
        context: ActivityContext.optional(),
        /** Exactly the attribution the activity must carry; `null` means none at all. */
        attribution: ActivityAttribution.nullable().optional(),
      })
      .optional(),
  }),
});
export type MappingSample = z.infer<typeof MappingSample>;

/** Reviewed source recipes; no expressions or vendor code execute in the host. */
const RecipePage = z
  .strictObject({
    cursor_from: JsonPointer,
    cursor_prop: z.string().min(1),
    /**
     * `value` reads the next cursor at `cursor_from` in the response; `url-query`
     * reads a next link and follows only its query state; `last-record` reads
     * `cursor_from` inside the *last* record of the page — Typeform's responses
     * page backwards with `before=<token of the last response>` and say nothing
     * else about a next page. An empty page ends a `last-record` walk.
     */
    mode: z.enum(['value', 'url-query', 'last-record']).default('value'),
    origin: z
      .string()
      .max(253)
      .regex(/^https:\/\/[A-Za-z0-9.{}_-]+$/, 'a pagination origin is an https host')
      .optional(),
  })
  .refine((p) => p.mode !== 'url-query' || p.origin !== undefined, {
    message: '`page.origin` is required when `page.mode` is `url-query`',
    path: ['origin'],
  });

/**
 * The parent list of a fan-out: the webinars whose registrants are read, the
 * videos whose comments are. Its `stream` is optional — a parent may be mapped
 * (Zoom's webinars become community events) or only walked.
 */
export const PieceParentRecipe = z.strictObject({
  action: z.string().min(1),
  props: z.record(z.string(), z.unknown()).default({}),
  stream: z.string().min(1).optional(),
  records: JsonPointer,
  page: RecipePage.optional(),
});

/** A bounded second child walk; no recursive recipes or raw records in checkpoints. */
const PieceChildSelection = z.strictObject({
  id_pattern: z.string().min(1).max(256),
  id_transform: z.literal('last_segment').optional(),
  carry: z
    .record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), JsonPointer)
    .refine((c) => 'id' in c, 'carry must name the parent `id`')
    .refine((c) => Object.keys(c).length <= 8, 'carry at most eight values'),
  skip: z
    .array(
      z.strictObject({
        status: z.number().int().min(400).max(499),
        /** A reviewed vendor code the refusal must also carry (`commentsDisabled`). */
        code: z
          .string()
          .regex(/^[A-Za-z_]{1,64}$/)
          .optional(),
      }),
    )
    .max(8)
    .default([]),
});
const PieceFollowRecipe = PieceParentRecipe.extend({
  stream: z.string().min(1),
  ...PieceChildSelection.shape,
  when_positive: JsonPointer,
});

export const PieceRecipe = z
  .strictObject({
    walk: z.enum(['reddit-comment-trees', 'zoom-events', 'zoom-webinar-instances']).optional(),
    action: z.string().min(1),
    props: z.record(z.string(), z.unknown()).default({}),
    stream: z.string().min(1),
    records: JsonPointer,
    /**
     * Fan-out: run `each.recipe` for a page of parents, then this recipe once per
     * parent with `{ocmgr_parent}` in its props filled from the parent's id.
     *
     * The id comes from a vendor's response and goes into a URL path, so it must
     * match `id_pattern` or the parent is not walked; it is URL-encoded on top.
     * `carry` names what each child record is handed as `/ocmgr_parent/<name>`
     * (the webinar's topic, the video's title), and only those values: the
     * parent record itself is never stored in a cursor. A child request refused
     * the way a `skip` entry says — a report for a webinar not yet held (404), a
     * video with comments turned off (403 `commentsDisabled`) — is an empty page;
     * the same status without the named code still fails the walk.
     */
    each: PieceChildSelection.extend({ recipe: PieceParentRecipe }).optional(),
    follow: PieceFollowRecipe.optional(),
    /**
     * Records nested inside each record that are records of another stream:
     * YouTube's comment thread carries its replies at `/replies/comments`.
     */
    nested: z
      .array(z.strictObject({ stream: z.string().min(1), records: JsonPointer }))
      .max(4)
      .default([]),
    page: z
      .strictObject({
        cursor_from: JsonPointer,
        cursor_prop: z.string().min(1),
        mode: z.enum(['value', 'url-query', 'last-record']).default('value'),
        /**
         * The only origin a `url-query` next link may name, with `{prop}`
         * placeholders filled from the connection's config (PostHog's region is
         * one: `https://{region}.posthog.com`).
         *
         * A vendor's `next` is an untrusted string, so only its query state is
         * ever followed; the origin and path come from the recipe, so pagination
         * does not depend on the host recognising a mapping's id.
         */
        origin: z
          .string()
          .max(253)
          .regex(/^https:\/\/[A-Za-z0-9.{}_-]+$/, 'a pagination origin is an https host')
          .optional(),
      })
      .optional(),
  })
  .refine((r) => !r.follow || !!r.each, {
    message: 'follow requires a parent fan-out',
    path: ['follow'],
  })
  .refine((r) => r.page?.mode !== 'url-query' || r.page.origin !== undefined, {
    message: '`page.origin` is required when `page.mode` is `url-query`',
    path: ['page', 'origin'],
  });
/**
 * The reviewed answer to "what licence is this code under?", where the package
 * does not say.
 *
 * `licence` and `reason` are about the piece package itself: published
 * Activepieces bundles omit the field, and the review that establishes MIT is
 * recorded here rather than in somebody's memory.
 *
 * `dependencies` is the same escape hatch one layer down, and exists because a
 * piece may carry runtime dependencies (ADR 0028 amendment).
 * The licence gate walks *every* installed package, so a dependency whose own
 * `license` field is missing or outside the allow-list is refused at install —
 * unless this names it, with its actual licence and the reason it is acceptable
 * here. It takes the real SPDX identifier rather than `MIT`, because writing
 * `MIT` over an LGPL dependency is how a licence audit gets a wrong answer from
 * a file that was meant to make it right.
 */
export const LicenceOverride = z.strictObject({
  licence: z.literal('MIT'),
  reason: z.string().min(30),
  dependencies: z
    .record(
      z.string().min(1),
      z.strictObject({ licence: z.string().min(1).max(64), reason: z.string().min(30) }),
    )
    .default({}),
});
export type LicenceOverride = z.infer<typeof LicenceOverride>;

/**
 * Connection config keys a mapping's `auth_props` and recipes may name with
 * `{prop}`. Shared by both directions, like `PieceAuthProps` below.
 */
export const PieceProps = z.record(
  z.string(),
  z.strictObject({
    pattern: z.string().optional(),
    values: z.array(z.string()).optional(),
    default: z.string().optional(),
    required: z.boolean().default(true),
  }),
);
export type PieceProps = z.infer<typeof PieceProps>;

/**
 * The `CUSTOM_AUTH` object a piece is handed, prop by prop. Shared by the read
 * direction (`PieceHeader`) and the write direction (`SinkHeader`).
 */
export const PieceAuthProps = z.record(
  z.string().min(1),
  z
    .strictObject({
      credential: z
        .union([
          z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
          z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/)).min(1),
        ])
        .optional(),
      value: z.string().min(1).max(2048).optional(),
    })
    .refine(
      (p) => [p.credential, p.value].filter((v) => v !== undefined).length === 1,
      'an auth prop takes exactly one of `credential` or `value`',
    ),
);
export type PieceAuthProps = z.infer<typeof PieceAuthProps>;

export const PieceLockfile = z.string().regex(/^(pieces|sinks)\/[a-z0-9-]+\.lock\.json$/);

/**
 * One value of a community event: a literal, or a pointer into the record
 * optionally translated through a closed table (`physical` → `in_person`).
 */
const PieceEventValue = z
  .strictObject({
    value: z.string().min(1).max(128).optional(),
    from: JsonPointer.optional(),
    map: z.record(z.string().min(1).max(128), z.string().min(1).max(128)).optional(),
    default: z.string().min(1).max(128).optional(),
  })
  .refine((v) => (v.value === undefined) !== (v.from === undefined), {
    message: 'an event value takes exactly one of `value` or `from`',
  });

/**
 * How a stream's records become `community_events` rows,
 * the same non-personal event state a native connector writes: Zoom's webinars,
 * Calendly's scheduled events. The thread ref is `thread_prefix` + the id, and
 * the activity side must carry the same ref in `payload.thread_ref` for the
 * event scorecard to join them. Descriptions, agendas, hosts and join links are
 * not fields here, because they are not fields of the table.
 */
export const PieceEventSpec = z.strictObject({
  id: JsonPointer,
  id_transform: z.literal('last_segment').optional(),
  thread_prefix: z.string().regex(/^[a-z][a-z0-9-]*:event:$/),
  title: JsonPointer,
  starts_at: JsonPointer,
  ends_at: JsonPointer.optional(),
  timezone: JsonPointer.optional(),
  venue: PieceEventValue,
  platform: PieceEventValue.optional(),
  status: PieceEventValue.optional(),
  /** False when the source cannot say an event was cancelled (Zoom's listing). */
  cancellation_known: z.boolean().default(false),
});
export type PieceEventSpec = z.infer<typeof PieceEventSpec>;

/**
 * A webhook the host subscribes and verifies itself, through the piece's own
 * `custom_api_call` and auth, because the pinned trigger subscribes without a
 * signing secret (Typeform's `new_submission`, Calendly's `invitee_*`): a
 * delivery is then authenticated by the vendor's HMAC as well as by the
 * gateway's secret URL, and a URL read off the vendor's dashboard forges
 * nothing.
 *
 * `subscribe` and `unsubscribe` are `custom_api_call` props. `{ocmgr_webhook_url}`
 * and `{ocmgr_signing_key}` may appear only in `subscribe.body`; a path may name
 * a patterned prop, `{ocmgr_connection}` or, in `unsubscribe`, the
 * `{ocmgr_subscription}` read from the subscribe response at `subscription`.
 * `records` is where the delivered body's record is — what the piece's own
 * `run` would have returned. The signing key is the vault credential named in
 * `credential`, at least 32 characters, never in a URL.
 */
export const PieceSignedWebhook = z.strictObject({
  scheme: z.enum(['typeform', 'calendly']),
  credential: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
  records: JsonPointer,
  subscribe: z.record(z.string(), z.unknown()),
  subscription: z
    .strictObject({
      from: JsonPointer,
      id_transform: z.literal('last_segment').optional(),
      id_pattern: z.string().min(1).max(256),
    })
    .optional(),
  unsubscribe: z.record(z.string(), z.unknown()),
  /**
   * A subscription the vendor holds and we do not. A crash
   * between the vendor's 201 and the poll's commit leaves one we have no id
   * for, and a vendor that refuses a second subscription to the same URL
   * (Calendly's 409) would then refuse every later enable. When subscribe is
   * refused with `status`, each `lists` request is read in turn (a 4xx moves
   * to the next), the record under `records` whose `url` pointer equals our
   * webhook URL gives the id at `id` (through `subscription`'s transform and
   * pattern), that subscription is removed with `unsubscribe`, and subscribe
   * runs once more with the current key. Removed rather than adopted, because
   * its signing key may be one since rotated.
   */
  existing: z
    .strictObject({
      status: z.number().int().min(400).max(499),
      lists: z.array(z.record(z.string(), z.unknown())).min(1).max(2),
      records: JsonPointer,
      url: JsonPointer,
      id: JsonPointer,
    })
    .optional(),
});
export type PieceSignedWebhook = z.infer<typeof PieceSignedWebhook>;

export const PieceHeader = z
  .strictObject({
    name: z.string().regex(/^@activepieces\/piece-[a-z0-9-]+$/),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]+=*$/),
    lockfile: PieceLockfile.optional(),
    framework: z.literal('0.32.0'),
    licence_override: LicenceOverride.optional(),
    auth_type: z.enum(['OAUTH2', 'CUSTOM_AUTH', 'SECRET_TEXT', 'BASIC_AUTH']),
    /**
     * The `CUSTOM_AUTH` auth object, prop by prop — which is the *whole* of what
     * a piece with this auth type receives. SECRET_TEXT can instead declare
     * one `secret_text` credential with the same ordered fallback.
     *
     * A connection's vault record is not a piece's to read. It carries the
     * inbound gateway's own `secret`, and a `clientId`/`clientSecret`/
     * `refreshToken` wherever an OAuth flow stored them; handing all of it over
     * would let a piece forge inbound deliveries for its own connection or mint
     * tokens outside the host. So a mapping names the credentials its auth needs,
     * one at a time, and everything else stays in the host.
     *
     * `value` covers the rest of the object — a project id, a regional API host —
     * as a literal with `{prop}` placeholders filled from the connection config.
     */
    auth_props: PieceAuthProps.default({}),
    setup: ConnectorSetup,
    props: PieceProps.default({}),
    /**
     * This mapping's external ids name one **registration**, not one person (a
     * Zoom registrant id, a Calendly invitee uuid), so a regular is one
     * identity per webinar or booking. A reviewed declaration: it admits the
     * matcher's `registration_email` rule between two identities of one such
     * connection (ADR 0008 amendment). `unless_config` names config props that,
     * when set, key the respondent on something that
     * *is* a person, and switch the declaration off for that connection. An
     * object prop counts once any value inside it is set.
     */
    per_registration_ids: z
      .union([
        z.literal(true),
        z.strictObject({ unless_config: z.array(z.string().min(1)).min(1) }),
      ])
      .optional(),
    /**
     * Connection config keys that bind this piece's account ids and checkpoints
     * to one source population: a PostHog project's person ids,
     * a HubSpot portal's contact ids. They become the connector's
     * `identityScopeKeys`, so an update that changes one is refused and a new
     * connection is made instead, rather than a second population's ids
     * landing on the first one's identities. `pinnable` keys may be set once on
     * a connection that had none (HubSpot's portal id is pinned after connect);
     * changing or clearing a set one is refused like the rest.
     */
    identity_scope: z
      .strictObject({
        keys: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/)).min(1),
        pinnable: z.array(z.string()).default([]),
      })
      .refine((v) => v.pinnable.every((key) => v.keys.includes(key)), {
        message: 'every pinnable key is one of `keys`',
        path: ['pinnable'],
      })
      .optional(),
    /** Streams whose records are community events, by stream name. */
    events: z
      .record(z.string().min(1), PieceEventSpec)
      .refine((v) => Object.keys(v).length <= 8, 'at most eight event streams')
      .default({}),
    backfill: z.array(PieceRecipe).min(1),
    triggers: z
      .array(
        z
          .strictObject({
            name: z.string(),
            kind: z.enum(['POLLING', 'WEBHOOK', 'recipe-poll', 'gateway', 'signed-webhook']),
            stream: z.string(),
            cadence_minutes: z.number().int().min(1).default(15),
            recipe: PieceRecipe.optional(),
            hydrate: z
              .strictObject({ id: JsonPointer, path: z.string(), records: JsonPointer })
              .optional(),
            signature: PieceSignedWebhook.optional(),
          })
          .refine((t) => (t.kind === 'signed-webhook') === (t.signature !== undefined), {
            message: 'a `signed-webhook` trigger, and only one, carries `signature`',
            path: ['signature'],
          }),
      )
      .default([]),
  })
  .refine(
    (p) => {
      const keys = Object.keys(p.auth_props);
      if (p.auth_type === 'CUSTOM_AUTH') return keys.length > 0;
      if (p.auth_type === 'SECRET_TEXT')
        return (
          keys.length === 0 ||
          (keys.length === 1 &&
            keys[0] === 'secret_text' &&
            p.auth_props.secret_text?.credential !== undefined)
        );
      return keys.length === 0;
    },
    {
      message:
        '`auth_props` requires CUSTOM_AUTH, or a single secret_text credential for SECRET_TEXT',
      path: ['auth_props'],
    },
  );
export type PieceHeader = z.infer<typeof PieceHeader>;
export const EnrichmentHeader = z.strictObject({
  stream: z.string().min(1),
  /** Explicit null at this pointer is a provider-reported miss. */
  result: JsonPointer,
  organisation: z
    .strictObject({
      domain: JsonPointer,
      employees: JsonPointer,
      domain_matched: z.literal(true),
    })
    .optional(),
});
/**
 * Strict at every level a person writes by hand — the mapping, each stream and
 * each column — so a misspelled key (`mapp:` for `map:`) is refused with its
 * path instead of dropped, which would pass a vendor's word through unmapped.
 */
export const Mapping = z.strictObject({
  enrichment: EnrichmentHeader.optional(),
  piece: PieceHeader.optional(),
  format: z.enum(['csv', 'json']).default('csv'),
  delivery_id_header: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  challenge: JsonPointer.optional(),
  /** Catalogue id; the value of a connection's `mapping` config key. */
  id: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'a mapping id is lower-case, digits and hyphens'),
  /** Bumped when a change to this file changes what it emits. */
  version: z.number().int().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  /** Where the column list came from, and how sure we are of it. */
  provenance: z.string().optional(),
  /** Repo-relative doc explaining the migration this mapping serves. */
  docs: z.string().optional(),
  /**
   * The source kind every fragment carries, which is what fixes the mapping's
   * survivorship rank (`SOURCE_RANK`) and its matching policy. An export is
   * `csv`: ADR 0008's restricted class, so nothing it emits can auto-link
   * except by equality on a verified email the *other* side proved.
   */
  source_kind: SourceKind,
  streams: z
    .record(z.string().min(1), StreamMapping)
    .refine((v) => Object.keys(v).length <= 16, 'At most 16 mapping streams are allowed'),
  samples: z.array(MappingSample).default([]),
});
export type Mapping = z.infer<typeof Mapping>;
