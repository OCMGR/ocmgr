/**
 * Shared SQL for tracked-link reads (ADR 0046).
 */
import type { AdNetwork, ReportedSource } from '@ocmgr/core';
import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { RequestRefusedError } from './errors.js';

/**
 * A timestamp as a keyset cursor must carry it: every microsecond, in UTC. Through
 * a JavaScript `Date` a row keeps only its millisecond, so a cursor taken from one
 * sits before or after its neighbours in that millisecond and a page skips them or
 * repeats them.
 */
export const cursorInstant = (column: SQL): SQL =>
  sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Preserve sub-millisecond ordering, keeping the familiar .sssZ on exact milliseconds. */
export const displayLinkInstant = (at: string) => at.replace(/000Z$/, 'Z');

type Order = 'newest' | 'oldest';

/** Preserve the existing two-field descending cursor. Ascending pages also carry their order. */
export function encodeLinkCursor(at: string, id: string, order: Order = 'newest'): string {
  return Buffer.from(JSON.stringify(order === 'newest' ? [at, id] : [at, id, order])).toString(
    'base64url',
  );
}

const cursorAt = z.iso.datetime().refine((at) => !at.startsWith('0000-'));
const newest = z.tuple([cursorAt, z.uuid()]);
const oldest = z.tuple([cursorAt, z.uuid(), z.literal('oldest')]);

export function decodeLinkCursor(cursor: string, order: Order = 'newest'): [string, string] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const [at, id] = (order === 'newest' ? newest : oldest).parse(value);
    return [at, id];
  } catch {
    throw new RequestRefusedError('USAGE', 'cursor is not one this list returned.');
  }
}

/**
 * `ReportedSource` read off an `activity_attributions` row, `aa`. A click token
 * or a lone `utm_term` says nothing a person could read, so neither counts.
 */
const REPORTED = {
  source: sql`lower(coalesce(aa.utm_source, aa.referrer_host, aa.utm_medium))`,
  campaign: sql`coalesce(aa.utm_campaign, aa.utm_content)`,
};
export const reportedColumns = sql`aa.ad_network as reported_network,
  ${REPORTED.source} as reported_source, ${REPORTED.campaign} as reported_campaign`;
/** Whether the row says where from. Null when `aa` is an outer join's missing row. */
export const reportedKnown = sql`(aa.redacted_at is null
  and coalesce(aa.ad_network, ${REPORTED.source}, ${REPORTED.campaign}) is not null)`;

/**
 * What a conversion happened on, for an identity `i`: its source, or for a
 * mapped or pushed one the connector its connection was created with, so a
 * Calendly booking reads as Calendly and not as a generic push.
 */
export const conversionSource = sql`(case when i.source_kind = 'generic'
  then (select coalesce(nullif(cn.config->>'connector', ''), cn.kind::text)
    from connections cn where cn.id = i.connection_id)
  else i.source_kind::text end)`;

export type ReportedColumns = {
  reported_network: string | null;
  reported_source: string | null;
  reported_campaign: string | null;
};

/** Absent when nothing was reported. */
export function reportedOf(row: ReportedColumns): ReportedSource | undefined {
  if (row.reported_network ?? row.reported_source ?? row.reported_campaign ?? null)
    return {
      // Written only from the closed vocabulary (`AdNetwork`).
      adNetwork: row.reported_network as AdNetwork | null,
      source: row.reported_source,
      campaign: row.reported_campaign,
    };
  return undefined;
}

/** Retention folds only clicks without a recipient. Keep that cohort separate
 * before compaction too, including after a recipient loses its identity through erasure. */
export const previousLinkClick = sql`lag(c.clicked_at) over (
  partition by c.link_id, (c.recipient_id is null), c.visitor_day_hash order by c.clicked_at)`;

/** Whether stale statistics make the planner's joins over these tables worth refusing (ADR 0039). */
export function attributionPlanRecovery(tx: TenantTx): Promise<boolean> {
  return anyEstimateDisproved(
    tx,
    [
      schema.identities,
      schema.activityEvents,
      schema.linkClicks,
      schema.conversionAttributions,
    ].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'attribution_read_sample',
    })),
  );
}
