import { intakeRetry } from '@ocmgr/engine';
/**
 * `/community/v1` — Common Room's Core API v1, mounted at its own path so a
 * customer's existing integration migrates by changing the base URL and the
 * token (ADR 0022).
 *
 * Every path in the vendored spec is answered here. Most are implemented; the
 * unsupported writes return `501 {reason, docs}` explaining the limitation.
 * None returns 404, because a documented path that 404s is indistinguishable
 * from a typo and sends the caller looking in
 * the wrong place. `test/compat-contract.test.ts` walks the spec and asserts
 * exactly that.
 *
 * What is *not* here is any second data path. Every route below is an adapter
 * over the same engine calls `/v1`, the CLI and the MCP tools use.
 */

import { filterInstant } from '@ocmgr/core';
import { schema, type TenantTx, withoutDatabaseDeadline } from '@ocmgr/db';
import {
  addToSegment,
  createTag,
  deleteTag,
  getTag,
  listCustomFields,
  listSegments,
  listTags,
  redactMember,
  runTonePass,
  segmentStatus,
  TagNotFoundError,
  type ToneEvent,
  updateTag,
} from '@ocmgr/engine';
import { isNull } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { DEFAULT_MAX_BODY_BYTES, readJson } from '../body.js';
import { ApiError, badRequest, notFound } from '../errors.js';
import { type ApiEnv, actorFor, principalId, requireScope } from '../principal.js';
import { singleQueryValue } from '../query-value.js';
import type { ServerDeps } from '../types.js';
import { activityTypes, isActivityTypeId } from './activity-types.js';
import { compatConnection } from './connection.js';
import { type ContactLookup, findContactMemberIds, numericId, renderContacts } from './contact.js';
import { loggedCompatPush } from './inbound.js';
import { mapActivity, mapUser } from './map.js';
import { pushActivity, pushUser } from './push.js';
import {
  ApiActivitySchema,
  ApiUserSchema,
  CONTACT_LOOKUP_KEYS,
  MAX_FIELD_CHARS,
} from './schemas.js';

const DOCS = 'https://ocmgr.com/docs/agents/common-room-api';

/**
 * `501 {reason, docs}`, the shape their `InvalidRequest` response already uses,
 * with the limitation named in the reason. A caller reading this should be
 * able to tell "unsupported" from "you did it wrong" without asking anyone.
 */
function notImplemented(what: string, issue: string): ApiError {
  return new ApiError(
    'NOT_IMPLEMENTED',
    `${what} is not implemented in Datum yet (${issue})`,
    `See ${DOCS} for what is drop-in, what is partial and what is not built.`,
  );
}

/** Where a member's page lives, for `common_room_member_url`. */
function publicUrl(deps: ServerDeps, requestUrl: string): string {
  if (deps.publicUrl !== undefined) return deps.publicUrl;
  const url = new URL(requestUrl);
  return `${url.protocol}//${url.host}`;
}

function contactLookup(c: Context<ApiEnv>): ContactLookup {
  const query = c.req.queries();
  const given = CONTACT_LOOKUP_KEYS.map((key) => ({
    key,
    value: singleQueryValue(key, query[key]),
  })).filter((lookup): lookup is ContactLookup => !!lookup.value);
  if (given.length !== 1) {
    throw badRequest(
      given.length === 0
        ? 'give exactly one of email, twitter, github, linkedin or discord'
        : `give exactly one lookup key, got ${given.map(({ key }) => key).join(' and ')}`,
    );
  }
  return given[0] as ContactLookup;
}

export function communityV1Router(deps: ServerDeps): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const clock = () => deps.now?.() ?? new Date();
  const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const json = (c: Context<ApiEnv>) => readJson(c, maxBody);

  // -------------------------------------------------------------------------
  // Token status
  // -------------------------------------------------------------------------

  /**
   * Their `{jti, communityName, communityId}`. It is the endpoint every
   * integration calls first to check its credentials, and the three-line
   * migration in `https://ocmgr.com/docs/agents/compatibility` ends on it, so it answers with our own
   * facts under their names: the key id, and the workspace's name and id.
   */
  app.get('/api-token-status', requireScope('read'), async (c) => {
    const principal = c.get('principal');
    const workspace = await deps.db.tenant(principal.workspaceId, async (tx) => {
      const [row] = await tx
        .select({ id: schema.workspaces.id, name: schema.workspaces.name })
        .from(schema.workspaces)
        .limit(1);
      return row;
    });
    return c.json({
      jti: principalId(principal),
      communityName: workspace?.name ?? 'ocmgr',
      communityId: principal.workspaceId,
    });
  });

  // -------------------------------------------------------------------------
  // Push: users and activity
  // -------------------------------------------------------------------------

  app.post('/source/:destinationSourceId/user', requireScope('write'), async (c) => {
    const sourceId = c.req.param('destinationSourceId');
    const body = await json(c);
    const parsed = ApiUserSchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest(
        `the user body did not validate: ${issues(parsed.error)}`,
        'See the Add or Edit User schema in Common Room’s Core API v1.',
      );
    }
    const now = clock();
    const result = await intakeRetry()(() =>
      deps.db.tenant(c.get('principal').workspaceId, async (tx) => {
        const connection = await compatConnection(tx, sourceId);
        const mapped = mapUser(parsed.data, {
          connection,
          ingestRunId: 'pending',
          observedAt: now.toISOString(),
        });
        if (mapped.fragments.length === 0 && mapped.held.length === 0) {
          throw badRequest(
            'the user body carried an id and nothing else to record',
            'Send at least one of fullName, username, email, a social handle, or a custom field.',
          );
        }
        return loggedCompatPush(tx, connection, parsed.data, 'user', now, (observedAt) =>
          pushUser(
            tx,
            connection,
            mapUser(parsed.data, {
              connection,
              ingestRunId: 'pending',
              observedAt: observedAt.toISOString(),
            }),
            observedAt,
          ),
        );
      }),
    );
    // 202 as documented — the write has happened, but matching and the golden
    // record settle behind it, so "accepted" is the honest word. The body is an
    // addition: their schema documents no content, extra JSON breaks nothing,
    // and it is what makes a migration verifiable in one curl.
    await deps
      .enqueueInbound?.(c.get('principal').workspaceId, result.inbound_event_id)
      .catch(() => undefined);
    return c.json({ status: 'accepted', ...result }, 202);
  });

  app.post('/source/:destinationSourceId/activity', requireScope('write'), async (c) => {
    const sourceId = c.req.param('destinationSourceId');
    const body = await json(c);
    const parsed = ApiActivitySchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest(
        `the activity body did not validate: ${issues(parsed.error)}`,
        'See the Add or Edit Activity schema in Common Room’s Core API v1.',
      );
    }
    if (!isActivityTypeId(parsed.data.activityType)) {
      throw badRequest(
        `"${parsed.data.activityType}" is not a usable activityType`,
        'Use lowercase letters, digits, hyphens and underscores; GET /community/v1/activityTypes lists the known ones.',
      );
    }
    // `timestamp` goes into a `timestamptz` column. Checked here rather than
    // left to the cast, because the cast's failure is a 500 with a Postgres
    // message in it and this is a 400 that says which field was wrong.
    // Postgres stores years 1 to 294276 and reads `Date`'s expanded `+010000`
    // spelling not at all, so require years 1-9999. Leave the submitted timestamp
    // in the receipt hash; mapActivity normalizes the instant for live writes and replay.
    const timestamp = parsed.data.timestamp;
    if (timestamp !== undefined && timestamp !== null && timestamp.trim() !== '') {
      // `filterInstant` rather than `Date`, which reads 30 February as 2 March
      // and a time with no zone in the server's own.
      const year = filterInstant(timestamp)?.at.getUTCFullYear();
      if (year === undefined || year < 1 || year > 9999)
        throw badRequest(
          `"${timestamp}" is not a timestamp`,
          'Send an ISO-8601 instant, e.g. 2026-09-01T12:00:00.000Z, or omit it for "now".',
        );
    }
    const now = clock();
    let toneEvents: ToneEvent[] = [];
    const result = await intakeRetry()(() =>
      deps.db.tenant(c.get('principal').workspaceId, async (tx) => {
        const connection = await compatConnection(tx, sourceId);
        return loggedCompatPush(tx, connection, parsed.data, 'activity', now, (observedAt) =>
          pushActivity(
            tx,
            connection,
            mapActivity(parsed.data, {
              connection,
              ingestRunId: 'pending',
              observedAt: observedAt.toISOString(),
            }),
            observedAt,
            (events) => {
              toneEvents = events;
            },
          ),
        );
      }),
    );
    // Detached, never awaited (ADR 0038): the 202 is the write, and a judgment
    // provider taking tens of seconds behind a Retry-After must not hold this
    // request open. `runTonePass` never rejects, and the lease bound in
    // `@ocmgr/db` keeps a push burst from parking the pool on the provider.
    const workspaceId = c.get('principal').workspaceId;
    // The detached pass owns a lease and outlives intake. Its transactions must
    // not inherit the HTTP deadline, which deliberately refuses leased sessions.
    void withoutDatabaseDeadline(() =>
      runTonePass(deps.db, workspaceId, toneEvents, {
        onWritten: async (ids) => {
          await deps.toneWritten?.(workspaceId, ids);
        },
      }),
    );
    await deps
      .enqueueInbound?.(c.get('principal').workspaceId, result.inbound_event_id)
      .catch(() => undefined);
    return c.json({ status: 'accepted', ...result }, 202);
  });

  // -------------------------------------------------------------------------
  // Organizations — not implemented, and why
  // -------------------------------------------------------------------------

  /**
   * Both organization endpoints are keyed on a company domain with no person
   * attached. Organisations are derived from community members, not accepted
   * directly: a `company` observation belongs to an identity, and there is no
   * identity in this body to hang one on. So: 501, directing the caller to push
   * people with work email addresses instead.
   */
  for (const path of ['/organizations', '/source/:sourceId/organization']) {
    app.post(path, requireScope('write'), () => {
      throw notImplemented(
        'organizations',
        'Datum works out organizations from the people in your community and does not accept them directly. Push the people instead, with their work email addresses, and their organization appears.',
      );
    });
  }

  // -------------------------------------------------------------------------
  // Contacts
  // -------------------------------------------------------------------------

  app.get('/members/customFields', requireScope('read'), async (c) => {
    const principal = c.get('principal');
    const { fields } = await deps.db.tenant(principal.workspaceId, (tx) =>
      listCustomFields(tx, { entityType: 'contact' }),
    );
    // Their `id` is a number, and a push sends `customFields[].id` as one, so a
    // field this workspace learned from a push answers with the number it was
    // given. A field an import discovered from a CSV header has a *word* for a
    // key and no number anywhere, so it gets the same stable fold of its uuid
    // that contacts and segments use — their schema needs a number, and one
    // that is at least deterministic beats breaking the response. `name` is the
    // key either way, which is what a person matches on.
    return c.json(
      fields.map((f) => ({
        id: /^\d+$/.test(f.key) ? Number(f.key) : numericId(f.id),
        name: f.name,
        type: f.valueType,
        multivalue: false,
        ...(f.providedBy !== undefined ? { providedBy: f.providedBy } : {}),
      })),
    );
  });

  // A distinct path keeps clients on older servers from receiving a full
  // contact when they only requested IDs. No match is an empty list here.
  app.get('/members/ids', requireScope('read'), async (c) => {
    const lookup = contactLookup(c);
    const ids = await deps.db.tenant(c.get('principal').workspaceId, (tx) =>
      findContactMemberIds(tx, lookup),
    );
    return c.json(ids.map((member_id) => ({ member_id })));
  });

  app.get('/members', requireScope('read'), async (c) => {
    const { key, value } = contactLookup(c);
    const principal = c.get('principal');
    const contacts = await deps.db.tenant(principal.workspaceId, async (tx) => {
      const ids = await findContactMemberIds(tx, { key, value });
      return renderContacts(tx, ids, { publicUrl: publicUrl(deps, c.req.url) });
    });
    // Their 404 for "no such contact", not an empty array: a client written
    // against Common Room branches on the status, and an empty 200 would read
    // as "found them, they have nothing".
    if (contacts.length === 0) {
      throw notFound(`no contact with ${key} ${value}`, 'Push them first, or check the value.');
    }
    return c.json(contacts);
  });

  app.get('/user/:email', requireScope('read'), async (c) => {
    // Hono has already percent-decoded a path parameter. Decoding it again
    // would turn `%25` into a lone `%` that throws a URIError — a 500 for any
    // address, tag or segment name containing a percent sign.
    const email = c.req.param('email');
    const principal = c.get('principal');
    const ids = await deps.db.tenant(principal.workspaceId, (tx) =>
      findContactMemberIds(tx, { key: 'email', value: email }),
    );
    if (ids.length === 0) {
      throw notFound(`no contact with email ${email}`, 'Push them first, or check the address.');
    }
    // Their shape is `[{id: <integer>}]`. `member_id` beside it is the id that
    // actually works against the rest of this API; see `numericId`.
    return c.json(ids.map((id) => ({ id: numericId(id), member_id: id })));
  });

  /**
   * "Anonymize Contact" — their word for erasure, and our only destructive
   * path (ADR 0016). Theirs queues the work for up to 15 days; ours does it
   * now, in one transaction, as `ocmgr_redactor`, and the response says
   * how much it erased.
   *
   * `admin`, not `write`. Every other route here is something an integration
   * does a thousand times a day; this one is not, and a leaked push token
   * should not be able to erase a community.
   */
  app.delete('/user/:email', requireScope('admin'), async (c) => {
    const email = c.req.param('email');
    const principal = c.get('principal');
    const ids = await deps.db.tenant(principal.workspaceId, (tx) =>
      findContactMemberIds(tx, { key: 'email', value: email }, 100),
    );
    if (ids.length === 0) {
      throw notFound(`no contact with email ${email}`);
    }
    const redacted = [];
    for (const memberId of ids) {
      redacted.push(
        await redactMember(deps.db, principal.workspaceId, {
          memberId,
          // Never the address itself. This row outlives the erasure it
          // records, so naming the person in it would keep exactly the value
          // the request asked us to forget.
          reason: 'erasure requested via DELETE /community/v1/user/{email}',
          actor: actorFor(principal),
          now: clock(),
        }),
      );
    }
    return c.json({
      status: 'success',
      members: redacted.map((r) => ({
        member_id: r.memberId,
        observations: r.observations,
        activities: r.activityEvents,
        tags: r.tags,
        segments: r.segments,
        custom_fields: r.customValues,
        audit_id: r.auditId,
      })),
    });
  });

  // -------------------------------------------------------------------------
  // Activity types
  // -------------------------------------------------------------------------

  app.get('/activityTypes', requireScope('read'), async (c) => {
    const principal = c.get('principal');
    const types = await deps.db.tenant(principal.workspaceId, (tx) => activityTypes(tx));
    return c.json(types);
  });

  // -------------------------------------------------------------------------
  // Segments and tags
  // -------------------------------------------------------------------------

  /**
   * Segments are real (ADR 0023): a saved filter plus an explicit list. Their
   * ids are integers, so each answer carries `numericId(uuid)` under `id` and
   * the uuid beside it as `segment_id`, the same addition the contact objects
   * make for `member_id`.
   */
  app.get('/segments', requireScope('read'), async (c) => {
    const principal = c.get('principal');
    const segments = await deps.db.tenant(principal.workspaceId, (tx) =>
      everyPage((cursor) =>
        listSegments(tx, { limit: 200, ...cursor }).then((page) => ({
          rows: page.segments,
          nextCursor: page.nextCursor,
        })),
      ),
    );
    return c.json(
      segments.map((s) => ({
        id: numericId(s.id),
        segment_id: s.id,
        name: s.name,
        ...(s.description !== undefined ? { description: s.description } : {}),
      })),
    );
  });

  /**
   * Their "segment status" answers how big a segment is and whether it is
   * still being computed. Ours is computed on read, so it is never `pending`;
   * the count is the explicit list unioned with everyone the saved filter
   * matches, which is the number a person actually wants.
   */
  app.get('/segments/:id/status', requireScope('read'), async (c) => {
    const id = c.req.param('id');
    const principal = c.get('principal');
    const status = await deps.db.tenant(principal.workspaceId, async (tx) =>
      segmentStatus(tx, await resolveSegment(tx, id)),
    );
    return c.json({
      id: numericId(status.id),
      segment_id: status.id,
      name: status.name,
      status: 'ready',
      memberCount: status.memberCount,
      explicitCount: status.explicitCount,
      filterCount: status.filterCount,
    });
  });

  /**
   * "Add contacts to a segment", by email or social handle — the same lookup
   * `GET /members` uses, so whoever a push wrote is whoever this finds. An
   * address that matches nobody is reported rather than silently skipped: a
   * client adding fifty people to a list needs to know which ones landed.
   */
  app.post('/segments/:id', requireScope('write'), async (c) => {
    const id = c.req.param('id');
    const body = await json(c);
    const parsed = SegmentAddSchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest(
        `the segment body did not validate: ${issues(parsed.error)}`,
        'Send {"contacts": [{"email": "…"}]} or a top-level array of the same.',
      );
    }
    const wanted = contactRefs(parsed.data);
    if (wanted.length === 0) {
      throw badRequest(
        'no contacts in the body',
        'Each entry needs one of email, twitter, github, linkedin or discord.',
      );
    }
    /**
     * The bound is enforced here as well as in the schema, and this is the one
     * that counts. `SegmentAddSchema` is a union whose last branch is a single
     * loose contact, so an over-long `{contacts: [...]}` does not fail the
     * union — it falls through to that branch with the array surviving as an
     * unknown key, and `contactRefs` reads it back. Counting what will actually
     * be looked up is the only check that cannot be routed around.
     */
    if (wanted.length > MAX_SEGMENT_CONTACTS) {
      throw badRequest(
        `${wanted.length} contacts in one request; the limit is ${MAX_SEGMENT_CONTACTS}`,
        'Add them in batches: each one is a lookup inside a single transaction.',
      );
    }
    const principal = c.get('principal');
    const result = await deps.db.tenant(principal.workspaceId, async (tx) => {
      const segment = await resolveSegment(tx, id);
      const found: string[] = [];
      const missing: string[] = [];
      for (const ref of wanted) {
        const ids = await findContactMemberIds(tx, ref);
        if (ids.length === 0) missing.push(`${ref.key}:${ref.value}`);
        else found.push(...ids);
      }
      const added =
        found.length === 0
          ? { segmentId: '', name: '', added: 0, alreadyPresent: 0, memberIds: [] as string[] }
          : await addToSegment(tx, {
              segment,
              memberIds: found,
              actor: actorFor(principal),
            });
      return { added, missing };
    });
    if (result.added.segmentId === '') {
      throw notFound(
        `none of those contacts exist: ${result.missing.join(', ')}`,
        'Push them first, or check the values.',
      );
    }
    return c.json({
      status: 'success',
      segment_id: result.added.segmentId,
      name: result.added.name,
      added: result.added.added,
      already_present: result.added.alreadyPresent,
      ...(result.missing.length > 0 ? { not_found: result.missing } : {}),
    });
  });

  /**
   * Tags, in full. `entityTypes` is their vocabulary and we keep it; only
   * `contact` means anything here, and a tag created with another value is
   * stored as asked rather than rewritten, because it is the caller's word.
   */
  app.get('/tags', requireScope('read'), async (c) => {
    const principal = c.get('principal');
    const tags = await deps.db.tenant(principal.workspaceId, (tx) =>
      everyPage((cursor) =>
        listTags(tx, { limit: 200, includeDeleted: true, ...cursor }).then((page) => ({
          rows: page.tags,
          nextCursor: page.nextCursor,
        })),
      ),
    );
    return c.json({ labels: tags.map(tagBody) });
  });

  app.get('/tags/:id', requireScope('read'), async (c) => {
    const id = c.req.param('id');
    const principal = c.get('principal');
    const tag = await deps.db
      .tenant(principal.workspaceId, (tx) => getTag(tx, id))
      .catch(asNotFound(`no tag ${id}`));
    return c.json(tagBody(tag));
  });

  app.post('/tags', requireScope('write'), async (c) => {
    const body = await json(c);
    const parsed = TagWriteSchema.safeParse(body);
    if (!parsed.success || parsed.data.name === undefined) {
      throw badRequest(
        'a tag needs a name',
        'Send {"name": "champion", "entityTypes": ["contact"]}.',
      );
    }
    const principal = c.get('principal');
    const tag = await deps.db.tenant(principal.workspaceId, (tx) =>
      createTag(tx, {
        name: parsed.data.name as string,
        ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
        ...(parsed.data.entityTypes !== undefined ? { entityTypes: parsed.data.entityTypes } : {}),
        actor: actorFor(principal),
        admin: principal.scopes.includes('admin'),
      }),
    );
    return c.json(tagBody(tag), 201);
  });

  app.post('/tags/:id', requireScope('write'), async (c) => {
    const id = c.req.param('id');
    const body = await json(c);
    const parsed = TagWriteSchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest(`the tag body did not validate: ${issues(parsed.error)}`);
    }
    const principal = c.get('principal');
    const tag = await deps.db
      .tenant(principal.workspaceId, (tx) =>
        updateTag(tx, {
          tag: id,
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.description !== undefined
            ? { description: parsed.data.description }
            : {}),
          ...(parsed.data.entityTypes !== undefined
            ? { entityTypes: parsed.data.entityTypes }
            : {}),
          actor: actorFor(principal),
          admin: principal.scopes.includes('admin'),
        }),
      )
      .catch(asNotFound(`no tag ${id}`));
    return c.json(tagBody(tag));
  });

  /**
   * Deleting a tag drops every assignment and marks the tag deleted; the row
   * stays, which is why `deletedAt` is in their own response shape and why
   * re-creating the name revives this id rather than minting a second.
   */
  app.delete('/tags/:id', requireScope('write'), async (c) => {
    const id = c.req.param('id');
    const principal = c.get('principal');
    const result = await deps.db
      .tenant(principal.workspaceId, (tx) => deleteTag(tx, { tag: id, actor: actorFor(principal) }))
      .catch(asNotFound(`no tag ${id}`));
    return c.json({
      status: 'success',
      id: result.id,
      name: result.name,
      deletedAt: result.deletedAt,
      members: result.members,
    });
  });

  return app;
}

/**
 * Their two specs disagree with each other about what a tag can be attached to:
 * Core API v1 says `member | activity | company`, API v2 says
 * `contact | organization | activity`. We store v2's words, because that is the
 * surface a person reads, and translate here. A value in neither vocabulary is
 * dropped rather than sent, so the response still validates against their
 * schema.
 */
/**
 * A `Map` for the same reason `SORT_TO_WINDOW` is one: `entityTypes` is stored
 * verbatim from a caller's `POST /tags`, so `["constructor"]` on an object
 * literal would resolve up the prototype chain to a function, pass the
 * `!== undefined` filter and serialise into the response as `null` — breaking
 * the very schema this translation exists to satisfy.
 */
const V1_ENTITY_TYPES = new Map<string, string>([
  ['contact', 'member'],
  ['member', 'member'],
  ['organization', 'company'],
  ['company', 'company'],
  ['activity', 'activity'],
]);

/** Their tag object, from ours. */
function tagBody(tag: {
  id: string;
  name: string;
  description?: string;
  entityTypes: string[];
  createdAt: string;
  deletedAt?: string;
}) {
  return {
    id: tag.id,
    name: tag.name,
    ...(tag.description !== undefined ? { description: tag.description } : {}),
    entityTypes: [
      ...new Set(
        tag.entityTypes
          .map((t) => V1_ENTITY_TYPES.get(t))
          .filter((t): t is string => t !== undefined),
      ),
    ],
    createdAt: tag.createdAt,
    deletedAt: tag.deletedAt ?? null,
  };
}

/**
 * Their segment ids are integers and ours are uuids, so `POST /segments/{id}`
 * arrives with a number this workspace has never stored. `numericId` is a
 * one-way fold, so the only way back is to fold every segment and compare —
 * which is fine at the scale a community has segments, and it means a client
 * that read an id out of `GET /segments` can post it back.
 */
async function resolveSegment(tx: TenantTx, id: string): Promise<string> {
  if (!/^\d+$/.test(id)) return id;
  /*
   * Every live segment, not the first page of the list: a contact's
   * `segments[]` folds the id of any segment it is in, so a number that came
   * from there names a segment past the first 200 just as often as one in it.
   */
  const rows = await tx
    .select({ id: schema.segments.id })
    .from(schema.segments)
    .where(isNull(schema.segments.deletedAt));
  const match = rows.find((s) => String(numericId(s.id)) === id);
  if (match === undefined) throw notFound(`no segment ${id}`);
  return match.id;
}

/**
 * The whole of a paged engine list. Their `GET /tags` and `GET /segments` are
 * one array with no cursor, and the docs promise every tag — so reading the
 * first 200 and stopping would silently truncate a larger workspace's list.
 * Sequential on purpose: one transaction, one query in flight.
 */
async function everyPage<T>(
  page: (cursor: { cursor?: string }) => Promise<{ rows: T[]; nextCursor?: string | undefined }>,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const next = await page(cursor === undefined ? {} : { cursor });
    out.push(...next.rows);
    if (next.nextCursor === undefined) return out;
    cursor = next.nextCursor;
  }
}

/** An engine "not found" as the compat 404; anything else keeps its own shape. */
function asNotFound(message: string) {
  return (err: unknown): never => {
    if (err instanceof TagNotFoundError) throw notFound(message);
    throw err;
  };
}

/**
 * The bodies their "add contacts to a segment" accepts, as far as anyone can
 * tell from the documentation: a `{contacts: [...]}` envelope or a bare array,
 * each entry naming a person by one of the lookup keys. Loose, like every other
 * schema on this surface — the job is to accept what their clients send.
 */
const ContactRefSchema = z.looseObject({
  email: z.string().max(MAX_FIELD_CHARS).optional(),
  twitter: z.string().max(MAX_FIELD_CHARS).optional(),
  github: z.string().max(MAX_FIELD_CHARS).optional(),
  linkedin: z.string().max(MAX_FIELD_CHARS).optional(),
  discord: z.string().max(MAX_FIELD_CHARS).optional(),
});

/**
 * Each entry costs one indexed lookup inside the request's transaction, so the
 * list is bounded: 500 is far more than the "add these fifty people to a list"
 * this endpoint exists for, and it keeps one request from holding a tenant
 * transaction open for an unbounded number of round trips.
 */
export const MAX_SEGMENT_CONTACTS = 500;

const SegmentAddSchema = z.union([
  z.looseObject({ contacts: z.array(ContactRefSchema).max(MAX_SEGMENT_CONTACTS) }),
  z.array(ContactRefSchema).max(MAX_SEGMENT_CONTACTS),
  ContactRefSchema,
]);

const TagWriteSchema = z.looseObject({
  name: z.string().min(1).max(MAX_FIELD_CHARS).optional(),
  description: z.string().max(MAX_FIELD_CHARS).optional(),
  entityTypes: z.array(z.string().max(MAX_FIELD_CHARS)).max(64).optional(),
});

/** One `{key, value}` per contact the body named, in the order they were given. */
function contactRefs(body: z.infer<typeof SegmentAddSchema>): ContactLookup[] {
  const entries = Array.isArray(body)
    ? body
    : 'contacts' in body && Array.isArray(body.contacts)
      ? body.contacts
      : [body as Record<string, unknown>];
  const out: ContactLookup[] = [];
  for (const entry of entries) {
    for (const key of CONTACT_LOOKUP_KEYS) {
      const value = (entry as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.trim() !== '') {
        out.push({ key, value: value.trim() });
        break;
      }
    }
  }
  return out;
}

function issues(err: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}
