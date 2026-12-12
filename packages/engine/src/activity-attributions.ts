import { ActivityAttribution, hasAttribution } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { chunk } from './chunk.js';

/**
 * Persist source-reported attribution beside newly inserted activities (ADR
 * 0046), the twin of `recordActivityContexts`. Only pass rows the activity
 * INSERT returned: a replay never retrofits an existing activity, and turning
 * `OCMGR_LINKS` on later captures new activity only. The caller decides the
 * switch; with it off, nothing reaches this function.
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
      },
    ];
  });
  for (const slice of chunk(values))
    await tx.insert(schema.activityAttributions).values(slice).onConflictDoNothing();
  return values.length;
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
      referrer_host = null, redacted_at = ${now}::timestamptz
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
 */
export async function eraseLinkIdentities(
  tx: TenantTx,
  identityIds: readonly string[],
  now: Date,
): Promise<{ recipients: number; clicks: number }> {
  let recipients = 0;
  let clicks = 0;
  for (const slice of chunk([...identityIds])) {
    // A conversion inferred from one of their personal clicks is theirs too.
    await tx.execute(sql`delete from conversion_attributions where click_id in
      (select id from link_clicks where identity_id = any(${sql.param(slice)}::uuid[]))`);
    const r =
      await tx.execute(sql`update link_recipients set identity_id = null, redacted_at = ${now}::timestamptz
      where redacted_at is null and identity_id = any(${sql.param(slice)}::uuid[])`);
    recipients += r.rowCount ?? 0;
    const c =
      await tx.execute(sql`update link_clicks set identity_id = null, redacted_at = ${now}::timestamptz
      where redacted_at is null and identity_id = any(${sql.param(slice)}::uuid[])`);
    clicks += c.rowCount ?? 0;
  }
  return { recipients, clicks };
}
