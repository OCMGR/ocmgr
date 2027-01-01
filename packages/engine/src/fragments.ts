/**
 * Adding a fact to a member by hand or from an agent: the code path behind
 * `POST /members/{id}/fragments`, `ocmgr member add-fragment` and the
 * `add_identity_fragment` MCP tool.
 *
 * The graph has no notion of a fact that belongs to a member directly — every
 * observation belongs to an identity, and every identity belongs to a
 * connection, which is what carries provenance. So a manual fragment gets a
 * real identity on a real connection: one connection per source label
 * (`manual`, `enrichment:pdl`, `api:clay`), an identity on that member
 * (`member:<uuid>`, with a unique suffix after a split), pinned with a `manual` link.
 *
 * Two consequences worth knowing:
 *
 * - The provenance survives everything. Split the member and the manual
 *   identity is still an identity with its own source, timestamps and audit
 *   trail; the fact does not silently become the community's own data.
 * - Repeating the call is safe. The connection and the member's current source
 *   identity are reused, and `ingest` skips an observation it already holds, so a
 *   retried tool call adds nothing.
 *
 * `source` is restricted to `manual`, `enrichment:<provider>` and `api:<client>`
 * so that a caller cannot write a fragment that claims to have come from Slack
 * or GitHub. Only a connector may say that.
 */
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  type Actor,
  asciiDnsSeparators,
  canonicalUrl,
  isEmailField,
  normaliseEmail,
  type ObservationField,
} from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { and, eq, isNull, like, sql } from 'drizzle-orm';
import { linkCarrier } from './carriers.js';
import { notErasedIdentitySql } from './erasedGuard.js';
import { InvalidFragmentSourceError, RequestRefusedError } from './errors.js';
import { assertGraphMembersNotErased } from './graph-erasure.js';
import { ingest } from './ingest.js';
import { rebuildKeys } from './keys.js';
import { memberAnchor } from './member-anchor.js';
import { resolveMemberId } from './member-resolution.js';
import { recomputeProfiles } from './profiles.js';

const { connections, identities, ingestRuns } = schema;

/** `manual`, `enrichment:<provider>` or `api:<client>`. */
export const FRAGMENT_SOURCE_RE =
  /^(manual|enrichment:(?:[a-z0-9][a-z0-9._-]*|mcp:(?:[a-z0-9][a-z0-9._-]*|\[[a-f0-9:]+\]))|api:[a-z0-9][a-z0-9._-]*)$/;

export interface AddIdentityFragmentInput {
  memberId: string;
  /** Internal adapter metadata; never accepts provider field values. */
  enrichment?: { server: string; tool: string };
  /** `manual`, `enrichment:<provider>` or `api:<client>`. */
  source: string;
  field: ObservationField;
  value: string;
  /** Only a source that actually proved the value should set this. */
  verified?: boolean;
  /** When the fact was true at the source; defaults to now. */
  observedAt?: string;
  actor?: Actor;
  now?: Date;
}

export interface AddIdentityFragmentResult {
  /** The member the fragment now belongs to (a merge may have moved it). */
  memberId: string;
  requestedMemberId?: string;
  identityId: string;
  connectionId: string;
  ingestRunId: string;
  source: string;
  field: ObservationField;
  /** 0 when the identity already carried this exact value: the call was a repeat. */
  observationsWritten: number;
  /** True when this call created the manual identity and pinned it to the member. */
  linked: boolean;
  linkId?: string;
  profilesRebuilt: number;
  previousValue: unknown;
}

/**
 * The connection kind a source label maps onto. `manual` is `self` — the
 * workspace asserting something about its own community — enrichment is
 * `enrichment`, and an API client writes as `generic`, which ADR 0008 already
 * treats as never auto-linkable on anything but a verified email.
 */
function kindFor(source: string): 'self' | 'enrichment' | 'generic' {
  if (source === 'manual') return 'self';
  if (source.startsWith('enrichment:')) return 'enrichment';
  return 'generic';
}

// Lives in carriers.ts (a leaf module), so readers of it do not import ingest.
export { isProvenanceConnection } from './carriers.js';

async function connectionFor(
  tx: TenantTx,
  source: string,
  actor: Actor,
  enrichment?: { server: string; tool: string },
): Promise<string> {
  const name = enrichment ? `${source} (${enrichment.tool})` : source;
  const kind = kindFor(source);
  const [existing] = await tx
    .select({ id: connections.id })
    .from(connections)
    .where(
      and(
        eq(connections.kind, kind),
        eq(connections.name, name),
        // A configured source may have this name; its identities are accounts.
        isNull(sql`${connections.config}->>'connector'`),
      ),
    )
    .limit(1);
  if (existing !== undefined) return existing.id;
  const [created] = await tx
    .insert(connections)
    .values({
      kind,
      name,
      config: {
        provenance: source,
        ...(enrichment ? { enrichment } : {}),
        createdBy: actor.type,
        ...(actor.id !== undefined ? { createdById: actor.id } : {}),
      },
    })
    .returning({ id: connections.id });
  if (created === undefined) throw new Error(`could not create the ${source} connection`);
  return created.id;
}

/** Pin fresh facts to the oldest live account, never an erased twin retained
 * on its holder. A later split must leave these facts with the live person. */
async function anchorIdentity(tx: TenantTx, memberId: string): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: identities.id })
    .from(identities)
    .where(and(eq(identities.memberId, memberId), notErasedIdentitySql(sql`${identities.id}`)))
    .orderBy(identities.createdAt, identities.id)
    .limit(1);
  return row?.id;
}

/** Refuses only a value that neither the matcher nor its own syntax can read. */
function assertFragmentValue(field: ObservationField, value: string): void {
  // The matcher also reads "Ada <ada@example.com>" and mailto: links.
  if (isEmailField(field) && normaliseEmail(value) === null) {
    const address = value.trim();
    const at = address.lastIndexOf('@');
    const local = address.slice(0, at);
    const quoted = /^"(?:[^"\\\r\n]|\\.)*"$/.test(local);
    const atoms = local.split('.').every((part) => /^[^\s"(),:;<>@[\]\\]+$/.test(part));
    const domain = asciiDnsSeparators(address.slice(at + 1));
    const literal = /^\[(?:IPv6:)?(.+)\]$/i.exec(domain)?.[1];
    const validDomain = literal
      ? isIP(literal) !== 0
      : domain.includes('.') &&
        domain
          .split('.')
          .every((label) => /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?$/u.test(label));
    if (at <= 0 || (!quoted && !atoms) || !validDomain)
      throw new RequestRefusedError(
        'USAGE',
        `value: not an email address, which ${field} needs`,
        'Send one address, such as ada@example.com.',
      );
  }
  if (
    (field === 'url' || field === 'profile_url' || field === 'avatar_url') &&
    canonicalUrl(value) === null
  ) {
    const link = value.trim();
    const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(link);
    const url = URL.parse(full ? link : `https://${link}`);
    if (
      !url ||
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username ||
      url.password ||
      !/[\p{L}\p{N}]/u.test(url.hostname) ||
      (!full && !url.hostname.replace(/\.$/, '').includes('.'))
    )
      throw new RequestRefusedError(
        'USAGE',
        `value: not a web address, which ${field} needs`,
        'Send a full link, such as https://example.com/ada.',
      );
  }
}

async function appendIdentityFragment(
  tx: TenantTx,
  input: AddIdentityFragmentInput,
  /** Collects members for whom this is a new kind of source. */
  gained: Set<string>,
): Promise<AddIdentityFragmentResult> {
  if (!FRAGMENT_SOURCE_RE.test(input.source)) throw new InvalidFragmentSourceError(input.source);
  await lockWorkspace(tx, 'exclusive', 'identity.append');
  const actor: Actor = input.actor ?? { type: 'user' };
  const now = input.now ?? new Date();
  const memberId = await resolveMemberId(tx, input.memberId);
  await assertGraphMembersNotErased(tx, [memberId]);
  const [profile] = await tx
    .select({ attrs: schema.memberProfiles.attrs })
    .from(schema.memberProfiles)
    .where(eq(schema.memberProfiles.memberId, memberId));
  const previousValue = profile?.attrs[input.field] ?? null;
  const connectionId = await connectionFor(tx, input.source, actor, input.enrichment);
  const [before] = await tx
    .select({ id: identities.id, externalId: identities.externalId })
    .from(identities)
    .where(
      and(
        eq(identities.connectionId, connectionId),
        eq(identities.memberId, memberId),
        like(identities.externalId, 'member:%'),
      ),
    )
    .orderBy(identities.createdAt, identities.id)
    .limit(1);
  // A split owns the old facts and their identity. Reuse a source identity on
  // this member, or make a new one without stealing the split account back.
  const key = `member:${memberId}`;
  const [occupied] =
    before === undefined
      ? await tx
          .select({ id: identities.id })
          .from(identities)
          .where(and(eq(identities.connectionId, connectionId), eq(identities.externalId, key)))
          .limit(1)
      : [];
  const externalId = before?.externalId ?? (occupied ? `${key}:${randomUUID()}` : key);
  const anchor = before === undefined ? await anchorIdentity(tx, memberId) : undefined;

  if (before === undefined) {
    // Establish the saved reference before the carrier can become its representative.
    if (anchor !== undefined) await memberAnchor(tx, memberId);
    const [known] = await tx
      .select({ id: identities.id })
      .from(identities)
      .where(
        and(eq(identities.memberId, memberId), eq(identities.sourceKind, kindFor(input.source))),
      )
      .limit(1);
    if (!known) gained.add(memberId);
    const [created] = await tx
      .insert(identities)
      .values({
        connectionId,
        sourceKind: kindFor(input.source),
        externalId,
        memberId,
        createdAt: sql`clock_timestamp()`,
      })
      .returning({ id: identities.id });
    if (!created) throw new Error('Provenance identity insert failed');
    await recordEvent(tx, {
      topic: 'identity.created',
      data: {
        identity_id: created.id,
        member_id: memberId,
        source: kindFor(input.source),
        connection_id: connectionId,
        external_id: externalId,
      },
    });
  }

  const [run] = await tx
    .insert(ingestRuns)
    .values({ connectionId, kind: 'import', status: 'running', startedAt: now })
    .returning({ id: ingestRuns.id });
  if (run === undefined) throw new Error('ingest run insert returned no row');

  const ingested = await ingest(tx, {
    connectionId,
    ingestRunId: run.id,
    fragments: [
      {
        source: kindFor(input.source),
        connectionId,
        externalId,
        field: input.field,
        value: input.value,
        verified: input.verified ?? false,
        observedAt: input.observedAt ?? now.toISOString(),
        ingestRunId: run.id,
      },
    ],
    activities: [],
  });
  await tx
    .update(ingestRuns)
    .set({
      status: 'succeeded',
      finishedAt: now,
      counts: { fragments: 1, observations: ingested.observations },
    })
    .where(eq(ingestRuns.id, run.id));

  const identityId = ingested.touchedIdentityIds[0];
  if (identityId === undefined) throw new Error('ingest touched no identity');

  const result: AddIdentityFragmentResult = {
    memberId,
    ...(memberId !== input.memberId.toLowerCase() ? { requestedMemberId: input.memberId } : {}),
    identityId,
    connectionId,
    ingestRunId: run.id,
    source: input.source,
    field: input.field,
    observationsWritten: ingested.observations,
    linked: false,
    profilesRebuilt: 0,
    previousValue,
  };

  // The carrier was created on this member. Its creation stamp opens the
  // erasure window; the pinned attachment keeps facts together on rebuild.
  // No member merge occurred, so it must not write a merge audit row.
  if (before === undefined && anchor !== undefined) {
    result.linkId = await linkCarrier(tx, identityId, anchor, actor, {
      source: input.source,
      field: input.field,
      addedBy: actor.type,
    });
    result.linked = true;
  }

  if (ingested.observations > 0)
    await tx.insert(schema.auditEvents).values({
      action: 'profile.corrected',
      actorType: actor.type,
      actorId: actor.id ?? null,
      subjects: { memberId, identityId, field: input.field },
      before: { value: previousValue },
      after: { value: input.value, source: input.source },
      createdAt: sql`clock_timestamp()`,
    });

  const [after] = await tx
    .select({ memberId: identities.memberId })
    .from(identities)
    .where(eq(identities.id, identityId))
    .limit(1);
  result.memberId = after?.memberId ?? memberId;
  return result;
}

/** Append a provider result atomically, then derive keys and profiles once. */
export async function addIdentityFragments(
  tx: TenantTx,
  inputs: readonly AddIdentityFragmentInput[],
) {
  const results: AddIdentityFragmentResult[] = [];
  const gained = new Set<string>();
  for (const input of inputs) results.push(await appendIdentityFragment(tx, input, gained));
  if (!results.length) return results;
  await rebuildKeys(tx, [...new Set(results.map((r) => r.identityId))]);
  const rebuilt = await recomputeProfiles(tx, [...new Set(results.map((r) => r.memberId))], {
    gainedSource: gained,
  });
  for (const result of results) result.profilesRebuilt = rebuilt.members;
  return results;
}

export async function addIdentityFragment(
  tx: TenantTx,
  input: AddIdentityFragmentInput,
): Promise<AddIdentityFragmentResult> {
  assertFragmentValue(input.field, input.value);
  const [result] = await addIdentityFragments(tx, [input]);
  if (!result) throw new Error('fragment batch returned no result');
  return result;
}

export { InvalidFragmentSourceError } from './errors.js';
