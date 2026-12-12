import { type SQL, sql } from 'drizzle-orm';

/** A redactor invalidated these memberships; the app's rebuild replaces them with live evidence. */
export const organisationReadySql = (id: SQL) =>
  sql<boolean>`${id} not in (select organisation_id from analytics_private.organisations_pending_erasure)`;
