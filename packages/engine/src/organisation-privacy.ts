/**
 * The one-person-organisation gate on `organisation.*` events (ADR 0017's
 * amendment).
 *
 * Derivation turns any non-freemail domain into an organisation, so a vanity
 * `ada-lovelace.com` becomes "Ada Lovelace", and that organisation's domain is
 * the domain of one person's address. `routineOrganisationText` holds the
 * name back from a routine (ADR 0041's amendment); this is the same rule for
 * the event log, which reaches every webhook, Outpost
 * destination, MCP subscription and routine at once: with the workspace's
 * `events_include_personal_data` off, an organisation with at most
 * `ORGANISATION_NAME_PERSONAL_AT_MOST` people in the community (staff and the
 * erased left out) is announced by `organisation_id` alone, and so is every
 * dissolved one, because nobody is left in it.
 *
 * Every `organisation.*` event goes through `recordOrganisationEvents`;
 * `recordEvents` refuses one that did not, so a new emitter cannot forget.
 */

import type { TenantTx } from '@ocmgr/db';
import {
  ORGANISATION_IDENTITY_KEYS,
  ORGANISATION_IDENTITY_TOPICS,
  type RecordEventInput,
  type RecordedEvent,
  recordEvents,
} from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { organisationReadySql } from './organisation-community.js';
import { communityAtMostAmong, organisationCommunitySample } from './organisation-send.js';
import { getWorkspaceSettings, type WorkspaceSettingsView } from './team-state.js';

/**
 * The inputs with the gate applied: identifying fields dropped where the rule
 * says so, and every `organisation.*` input marked as checked. Inputs on other
 * topics pass through untouched, so a caller may hand over a mixed batch.
 */
export async function withholdPersonalOrganisations(
  tx: TenantTx,
  inputs: readonly RecordEventInput[],
  settingsIn?: WorkspaceSettingsView,
  beforeRemoval?: ReadonlyMap<string, string[]>,
): Promise<RecordEventInput[]> {
  const gated = (input: RecordEventInput) => ORGANISATION_IDENTITY_TOPICS.includes(input.topic);
  if (!inputs.some(gated)) return [...inputs];
  const settings = settingsIn ?? (await getWorkspaceSettings(tx));
  const samples = await organisationCommunitySample(
    tx,
    inputs.filter(gated).map((input) => String(input.data.organisation_id)),
    settings,
  );
  // Between erasure and its derived-data cleanup a live holder can still
  // have an organisation membership contributed by an erased source twin.
  // Only inspect the bounded samples used to decide these events.
  const candidates = new Set<string>();
  for (const [id, current] of samples)
    for (const member of current.length ? current : (beforeRemoval?.get(id) ?? []))
      candidates.add(member);
  const pendingTwins = candidates.size
    ? new Set(
        (
          await tx.execute<{ id: string }>(sql`
        select distinct twin.id from audit_events a
        cross join lateral jsonb_array_elements_text(a.subjects->'twinMemberIds') twin(id)
        where a.action = 'member.redacted'
          and a.subjects->'twinMemberIds' ?| ${sql.param([...candidates])}::text[]
          and a.created_at > coalesce((select max(e.occurred_at) from outbound_events e
            where e.topic = 'member.redacted' and e.payload->>'member_id' = a.subjects->>'memberId'),
            '-infinity'::timestamptz)
          -- The notice is deleted with every other event after 90 days, so its
          -- absence says nothing about an older erasure: the hold itself does.
          and (a.created_at > now() - interval '90 days' or exists (
            select 1 from organisation_members om
            where om.member_id::text = twin.id and om.erasure_pending))
      `)
        ).rows.map((row) => row.id),
      )
    : new Set<string>();
  return inputs.map((input) => {
    if (!gated(input)) return input;
    const id = String(input.data.organisation_id);
    const current = samples.get(id) ?? [];
    // A rebuild can remove the last membership before it records the event.
    // A previously empty row has no current proof of whose name it would send.
    const members = current.length ? current : (beforeRemoval?.get(id) ?? []);
    const named = settings.eventsIncludePersonalData
      ? members.length > 0
      : input.topic !== 'organisation.dissolved' && current.length > 1;
    if (named && !members.some((member) => pendingTwins.has(member)))
      return {
        ...input,
        organisationPrivacy: 'applied',
        ...(members.length === 1 ? { organisationSubjectMemberId: members[0] } : {}),
      };
    const data = { ...input.data };
    for (const key of ORGANISATION_IDENTITY_KEYS) delete data[key];
    return { ...input, data, organisationPrivacy: 'applied' };
  });
}

/** `recordEvents`, with the gate applied. The only way an `organisation.*` event is written. */
export async function recordOrganisationEvents(
  tx: TenantTx,
  inputs: readonly RecordEventInput[],
  settings?: WorkspaceSettingsView,
  beforeRemoval?: ReadonlyMap<string, string[]>,
): Promise<RecordedEvent[]> {
  return recordEvents(tx, await withholdPersonalOrganisations(tx, inputs, settings, beforeRemoval));
}

/** The same bounded community rule for tool objects that carry an id or a canonical key. */
export async function personalOrganisationReferences(tx: TenantTx, references: readonly string[]) {
  const unique = [...new Set(references)];
  if (!unique.length) return new Set<string>();
  const ids = unique.filter((ref) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(ref));
  const rows = (
    await tx.execute<{ id: string; key: string }>(
      sql`select id, key from organisations where (id = any(${sql.param(ids)}::uuid[]) or key = any(${sql.param(unique)}::text[]))
          and ${organisationReadySql(sql`id`)}`,
    )
  ).rows;
  const small = await communityAtMostAmong(
    tx,
    rows.map((r) => r.id),
    await getWorkspaceSettings(tx),
  );
  const personal = new Set(
    unique.filter((ref) => !rows.some((r) => r.id === ref || r.key === ref)),
  );
  for (const row of rows)
    if (small.has(row.id)) {
      personal.add(row.id);
      personal.add(row.key);
    }
  return personal;
}
