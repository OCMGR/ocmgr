/**
 * Workspace settings, written. Who counts as the team, and the settings that
 * decide it, are read from `team-state.ts` (re-exported here so callers keep
 * one import); this file is the writer, and a write that changes who is team
 * or the reply window marks segment membership stale, which is why it is the
 * only half that imports `segment-membership.ts`.
 */
import { isDeepStrictEqual } from 'node:util';
import type { Actor } from '@ocmgr/core';
import { lockWorkspace, readBillingWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { INCLUDE_PERSONAL_DATA_KEY, setEventsIncludePersonalData } from '@ocmgr/events';
import { and, eq, sql } from 'drizzle-orm';
import { type AgentPrivacyMode, setAgentPrivacyMode } from './agent-privacy.js';
import { releaseEnrichmentHolds } from './enrichment-holds.js';
import { EnrichmentCaps } from './enrichment-state.js';
import { InvalidTeamDomainError, RequestRefusedError } from './errors.js';
import { markOrganisationSetsStale } from './organisation-sets.js';
import { markSegmentsStale } from './segment-membership.js';
import { reconcileStaffOnlyCopies } from './sinks/organisation-cleanup.js';
import {
  getWorkspaceSettings,
  MAX_REPLY_SLA_HOURS,
  normaliseTeamDomain,
  type WorkspaceSettingsView,
} from './team-state.js';
import { UsageAlertFraction, UsageCapEvents } from './usage-state.js';

export * from './team-state.js';

const { auditEvents, workspaceSettings } = schema;

export interface SetWorkspaceSettingsInput {
  requireTwoFactor?: boolean;
  ssoDefaultRole?: 'member' | 'viewer';
  agentPrivacy?: AgentPrivacyMode;
  agentChannel?: boolean;
  usageCapEvents?: number | null;
  usageAlertFraction?: number;
  /** Who is changing it, for the audit row each changed setting writes. */
  actor?: Actor;
  /** Replaces the list. Absent leaves it alone; `[]` clears it. */
  teamDomains?: readonly string[];
  replySlaHours?: number;
  /** Whether outbound event bodies may carry addresses and URLs (ADR 0017). */
  eventsIncludePersonalData?: boolean;
  enrichmentCaps?: { pdl: number; apollo: number; mcp?: number };
  /** ADR 0035: an audited owner decision about third-party processing. */
  judgmentEnabled?: boolean;
}

/**
 * Write the settings, creating the row if this workspace has never had one.
 *
 * `team_domains` is replaced rather than merged: the setting is a list a person
 * edits as a whole, and an add-only setter is one where removing a domain is
 * impossible through the surface that set it.
 */
export async function setWorkspaceSettings(
  tx: TenantTx,
  input: SetWorkspaceSettingsInput,
  billing: 'off' | 'polar' = 'off',
): Promise<WorkspaceSettingsView> {
  /*
   * Who every settings audit row below names. With no actor passed this is
   * the system, as `auditDecision` says it: `user` with no id would claim a
   * person nobody can identify.
   */
  const actor: Actor = input.actor ?? { type: 'system' };
  // Take the graph fence before reading and writing settings. Cap changes
  // compare before/after to release enrichment holds: a concurrent save must
  // not read an old enabled cap, restore it over a disable, and skip release
  // because its stale before value appeared unchanged.
  if (input.agentPrivacy !== undefined)
    await setAgentPrivacyMode(tx, input.agentPrivacy, actor, input.agentChannel);
  const changesPredicates = input.teamDomains !== undefined || input.replySlaHours !== undefined;
  if (changesPredicates || input.enrichmentCaps !== undefined)
    await lockWorkspace(tx, 'exclusive', 'workspace.settings');
  const beforePredicates = changesPredicates ? await getWorkspaceSettings(tx) : undefined;
  let segmentsChanged = false;
  let enrichmentChanged = false;
  const patch: Record<string, unknown> = {};
  if (input.requireTwoFactor !== undefined) {
    patch.requireTwoFactor = input.requireTwoFactor;
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'settings.require_two_factor',
      subjects: { setting: 'require_two_factor' },
      after: { required: input.requireTwoFactor },
    });
  }
  if (input.ssoDefaultRole !== undefined) {
    if (!['member', 'viewer'].includes(input.ssoDefaultRole))
      throw new RequestRefusedError('USAGE', 'SSO default role must be member or viewer.');
    patch.ssoDefaultRole = input.ssoDefaultRole;
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'settings.sso_default_role',
      subjects: { setting: 'sso_default_role' },
      after: { role: input.ssoDefaultRole },
    });
  }
  if (input.usageCapEvents !== undefined || input.usageAlertFraction !== undefined) {
    if (billing === 'off')
      throw new RequestRefusedError(
        'CONFLICT',
        'Usage limits cannot be changed because billing is off on this instance.',
      );
    const parent = await readBillingWorkspace(tx);
    if (parent)
      throw new RequestRefusedError(
        'CONFLICT',
        `Usage limits are set on ${parent.name}.`,
        `Open ${parent.name}'s billing to change the usage cap or alert fraction.`,
      );
    if (input.usageCapEvents !== undefined)
      patch.usageCapEvents = UsageCapEvents.parse(input.usageCapEvents);
    if (input.usageAlertFraction !== undefined)
      patch.usageAlertFraction = UsageAlertFraction.parse(input.usageAlertFraction);
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'settings.usage_limit',
      subjects: { setting: 'usage_limit' },
      after: { ...patch },
    });
  }
  if (input.enrichmentCaps !== undefined) {
    const before = (await getWorkspaceSettings(tx)).enrichmentCaps;
    const caps = EnrichmentCaps.parse(input.enrichmentCaps);
    for (const [provider, cap] of Object.entries(caps)) {
      if (cap === 0) continue;
      const [connection] = await tx
        .select({ id: schema.connections.id })
        .from(schema.connections)
        .where(
          and(
            eq(schema.connections.kind, 'enrichment'),
            sql`${schema.connections.config}->>'connector' = 'enrichment'`,
            sql`${schema.connections.config}->>'provider' = ${provider}`,
            sql`(${schema.connections.credentialsEnc} is not null or (${provider} = 'mcp' and ${schema.connections.config}->>'auth' = 'none'))`,
          ),
        )
        .limit(1);
      if (!connection)
        throw new RequestRefusedError(
          'USAGE',
          `No ${provider} enrichment credentials are stored.`,
          'Create an enrichment connection or add its key with update_connection credentials before setting a positive cap.',
        );
    }
    patch.enrichmentCaps = caps;
    enrichmentChanged = !isDeepStrictEqual(before, patch.enrichmentCaps);
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'settings.enrichment_caps',
      subjects: { setting: 'enrichment_caps' },
      before,
      after: patch.enrichmentCaps as { pdl: number; apollo: number; mcp: number },
    });
  }
  if (input.judgmentEnabled !== undefined) {
    const before = await getWorkspaceSettings(tx);
    patch.judgmentEnabled = input.judgmentEnabled;
    if (before.judgmentEnabled !== input.judgmentEnabled)
      await tx.insert(auditEvents).values({
        actorType: actor.type,
        actorId: actor.id ?? null,
        action: 'settings.judgment',
        subjects: { setting: 'judgment' },
        before: { enabled: before.judgmentEnabled },
        after: { enabled: input.judgmentEnabled },
      });
  }
  if (input.teamDomains !== undefined) {
    const domains: string[] = [];
    for (const raw of input.teamDomains) {
      const d = normaliseTeamDomain(raw);
      if (d === null) throw new InvalidTeamDomainError(raw);
      if (!domains.includes(d)) domains.push(d);
    }
    patch.teamDomains = domains.sort();
    segmentsChanged =
      domains.length !== beforePredicates?.teamDomains.length ||
      domains.some((domain, index) => domain !== beforePredicates?.teamDomains[index]);
  }
  if (input.replySlaHours !== undefined) {
    if (
      !Number.isInteger(input.replySlaHours) ||
      input.replySlaHours < 1 ||
      input.replySlaHours > MAX_REPLY_SLA_HOURS
    ) {
      throw new RequestRefusedError(
        'USAGE',
        `replySlaHours must be a whole number of hours from 1 to ${MAX_REPLY_SLA_HOURS} (a year)`,
      );
    }
    patch.replySlaHours = input.replySlaHours;
    // Audited below, with the team domains, as `settings.team_updated`.
    if (input.replySlaHours !== beforePredicates?.replySlaHours) segmentsChanged = true;
  }
  if (Object.keys(patch).length > 0) {
    await tx
      .insert(workspaceSettings)
      .values(patch)
      .onConflictDoUpdate({
        target: workspaceSettings.workspaceId,
        set: { ...patch, updatedAt: sql`now()` },
      });
  }
  if (enrichmentChanged) await releaseEnrichmentHolds(tx);
  /*
   * Who counts as team decides every headline count and who a rule may DM,
   * and the reply SLA decides a segment field: decisions, so audited on a
   * real change. It is also what tells `restore --decisions`
   * the database has moved on since an archive.
   * Domains and hours only.
   */
  const teamChanged =
    patch.teamDomains !== undefined &&
    JSON.stringify(patch.teamDomains) !== JSON.stringify(beforePredicates?.teamDomains ?? []);
  const slaChanged =
    patch.replySlaHours !== undefined && patch.replySlaHours !== beforePredicates?.replySlaHours;
  if (teamChanged || slaChanged) {
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: teamChanged ? 'settings.team_updated' : 'settings.reply_sla_updated',
      subjects: {
        settings: [
          ...(teamChanged ? ['team_domains'] : []),
          ...(slaChanged ? ['reply_sla_hours'] : []),
        ],
      },
      before: {
        ...(teamChanged ? { teamDomains: beforePredicates?.teamDomains ?? [] } : {}),
        ...(slaChanged ? { replySlaHours: beforePredicates?.replySlaHours ?? null } : {}),
      },
      after: {
        ...(teamChanged ? { teamDomains: patch.teamDomains } : {}),
        ...(slaChanged ? { replySlaHours: patch.replySlaHours } : {}),
      },
    });
  }
  /*
   * Separately, because it lives inside the `privacy` jsonb and is merged into
   * it rather than replacing it — `store_message_text` and whatever else lands
   * there must survive somebody toggling this.
   *
   * Audited because turning this on makes every event body from here onwards
   * carry email addresses and profile URLs into somebody else's request log,
   * queue and retry store, none of which `redact_member()` can reach. "When did
   * this workspace start sending addresses, and who decided?" is a question a
   * customer's DPO will eventually ask, and an answer that has to be
   * reconstructed from a diff of a jsonb column is not one. Only on a real
   * change, so a settings save that leaves it alone does not write a row
   * claiming somebody chose it.
   */
  if (input.eventsIncludePersonalData !== undefined) {
    const before = (await getWorkspaceSettings(tx)).eventsIncludePersonalData;
    await setEventsIncludePersonalData(tx, input.eventsIncludePersonalData);
    if (before !== input.eventsIncludePersonalData) {
      await tx.insert(auditEvents).values({
        actorType: actor.type,
        actorId: actor.id ?? null,
        action: 'settings.events_include_personal_data',
        subjects: { setting: INCLUDE_PERSONAL_DATA_KEY },
        before: { enabled: before },
        after: { enabled: input.eventsIncludePersonalData },
        reason: input.eventsIncludePersonalData
          ? 'event bodies may now carry email addresses, profile URLs and avatar URLs'
          : 'event bodies are held back to ids and a display name again',
      });
    }
  }
  // A settings save can affect every member, so use the same durable deferred
  // refresh as a whole-workspace organisation rebuild. No-op saves stay fresh.
  if (teamChanged) {
    await reconcileStaffOnlyCopies(tx);
    await markOrganisationSetsStale(tx);
  }
  if (segmentsChanged) await markSegmentsStale(tx, { by: 'settings.update' });
  return getWorkspaceSettings(tx, billing);
}

export { TEAM_TAG } from './constants.js';
export { InvalidTeamDomainError } from './errors.js';
