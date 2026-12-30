import { ActivityAttribution, hasAttribution } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { notErasedIdentitySql } from './erasedGuard.js';

/**
 * Persist source-reported attribution beside newly inserted activities (ADR
 * 0046), the twin of `recordActivityContexts`. Pass rows the activity INSERT
 * returned: a replay does not retrofit an existing activity, except through
 * {@link fillActivityAttributions}. The caller decides the switch; with it off,
 * nothing reaches this function.
 */
export async function recordActivityAttributions(
  tx: TenantTx,
  rows: { id: string; attribution: ActivityAttribution }[],
): Promise<number> {
  const values = rows.flatMap(({ id, attribution }) => {
    const a = ActivityAttribution.parse(attribution);
    if (!hasAttribution(a)) return [];
    return [
      {
        activityEventId: id,
        utmSource: a.utmSource ?? null,
        utmMedium: a.utmMedium ?? null,
        utmCampaign: a.utmCampaign ?? null,
        utmContent: a.utmContent ?? null,
        utmTerm: a.utmTerm ?? null,
        clickToken: a.clickToken ?? null,
        referrerHost: a.referrerHost ?? null,
        adNetwork: a.adNetwork ?? null,
      },
    ];
  });
  for (const slice of chunk(values))
    await tx.insert(schema.activityAttributions).values(slice).onConflictDoNothing();
  return values.length;
}

/**
 * Attribution for activities an earlier read stored without it, because the
 * connector did not read it yet. Only where none is stored, on the same
 * account, and never for an erased one, so the first answer stands. A stored
 * credit was decided without this evidence, so it is marked outdated and the
 * next sweep decides it again.
 */
export async function fillActivityAttributions(
  tx: TenantTx,
  connectionId: string,
  rows: { externalId: string; identityId: string; attribution: ActivityAttribution }[],
): Promise<number> {
  let filled = 0;
  for (const slice of chunk(rows)) {
    if (slice.length === 0) continue;
    const found = await tx.execute<{ id: string; external_id: string }>(sql`
      select a.id, a.external_id
      from unnest(${sql.param(slice.map((r) => r.externalId))}::text[],
                  ${sql.param(slice.map((r) => r.identityId))}::uuid[]) as v(external_id, identity_id)
      join activity_events a on a.connection_id = ${connectionId}::uuid
        and a.external_id = v.external_id and a.identity_id = v.identity_id
      where ${notErasedIdentitySql(sql`a.identity_id`)}
        and not exists (select 1 from activity_attributions aa where aa.activity_event_id = a.id)`);
    if (found.rows.length === 0) continue;
    const attributions = new Map(slice.map((r) => [r.externalId, r.attribution]));
    filled += await recordActivityAttributions(
      tx,
      found.rows.flatMap((row) => {
        const attribution = attributions.get(row.external_id);
        return attribution ? [{ id: row.id, attribution }] : [];
      }),
    );
    await tx.execute(sql`update conversion_attributions set model_version = 0
      where activity_event_id = any(${sql.param(found.rows.map((r) => r.id))}::uuid[])`);
  }
  return filled;
}

/**
 * Erasure (ADR 0016): every field of the erased accounts' activity
 * attributions goes, and the row keeps only its activity id and the moment it
 * was erased. Derived conversion attributions for those activities are dropped;
 * a rebuild would write none for them anyway. Runs as `ocmgr_redactor`.
 */
export async function eraseActivityAttributions(
  tx: TenantTx,
  identityIds: readonly string[],
  now: Date,
): Promise<void> {
  for (const slice of chunk([...identityIds])) {
    const ids = sql`(select id from activity_events where identity_id = any(${sql.param(slice)}::uuid[]))`;
    await tx.execute(sql`update activity_attributions set utm_source = null, utm_medium = null,
      utm_campaign = null, utm_content = null, utm_term = null, click_token = null,
      referrer_host = null, ad_network = null, redacted_at = ${now}::timestamptz
      where redacted_at is null and activity_event_id in ${ids}`);
    await tx.execute(sql`delete from conversion_attributions where activity_event_id in ${ids}`);
  }
}

/**
 * Erasure of the person's tracked-link facts: their minted recipient tokens and
 * their personal clicks keep the row, lose the identity and are stamped. A token
 * minted for them still redirects, as an anonymous click (ADR 0016's tombstone
 * rule, applied to a URL that may still sit in somebody's inbox).
 *
 * Recipients first, then clicks, and that order is what closes the race with a
 * click in flight: the guard trigger on `link_clicks` holds a share lock on the
 * recipient until the click commits. A click already inserted makes the recipient
 * update wait, and is then visible to the clicks update below; a click arriving
 * after the recipient update waits for this transaction and records no identity.
 *
 * `cited` names the conversions credited to one of those clicks. Somebody else's
 * can be among them (a form that reported the click's token, an account since
 * split off) and can still have an answer without it, so the caller resolves
 * them again before it commits: the sweep would not, once they are a week old.
 */
export async function eraseLinkIdentities(
  tx: TenantTx,
  identityIds: readonly string[],
  now: Date,
): Promise<{ recipients: number; clicks: number; cited: string[] }> {
  const cited = new Set<string>();
  let recipients = 0;
  let clicks = 0;
  for (const slice of chunk([...identityIds])) {
    const r =
      await tx.execute(sql`update link_recipients set identity_id = null, redacted_at = ${now}::timestamptz
      where redacted_at is null and identity_id = any(${sql.param(slice)}::uuid[])`);
    recipients += r.rowCount ?? 0;
    const c = await tx.execute<{ id: string }>(sql`
      update link_clicks set identity_id = null, redacted_at = ${now}::timestamptz
      where redacted_at is null and identity_id = any(${sql.param(slice)}::uuid[]) returning id`);
    clicks += c.rows.length;
    for (const erased of chunk(c.rows)) {
      const credited = await tx.execute<{ id: string }>(sql`
        select activity_event_id as id from conversion_attributions
        where click_id = any(${sql.param(erased.map((row) => row.id))}::uuid[])`);
      for (const row of credited.rows) cited.add(row.id);
    }
  }
  return { recipients, clicks, cited: [...cited] };
}
