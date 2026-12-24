import type { SinkMappingId } from '../api/client.js';

export type SinkFamily = 'crm' | 'warehouse' | 'analytics';
export const FAMILY_LABEL: Record<SinkFamily, string> = {
  crm: 'CRM sync',
  warehouse: 'Warehouse sync',
  analytics: 'Analytics',
};

/** The `destination` search value a sink's detail view lives at. */
export const SINK_PREFIX = 'sink:';
export const sinkDestination = (id: string) => `${SINK_PREFIX}${id}`;
/**
 * The `destination` search value that opens a new sink's form through one
 * connection: where "Add a destination through it →" lands after somebody has
 * just connected Amplitude, Snowflake or Salesforce.
 */
export const ADD_SINK_PREFIX = 'add:';

/**
 * What each mapping is, in a sentence somebody who has not read the catalogue
 * can act on. Exhaustive by construction: a new `sinks/*.yaml` fails the build
 * here until it has a line.
 */
export const MAPPINGS: Record<
  SinkMappingId,
  {
    label: string;
    what: string;
    subject: 'member' | 'organisation' | 'activity';
    family: SinkFamily;
  }
> = {
  'postgres-activities': {
    label: 'Postgres activities',
    what: 'one row per activity; titles need personal-data opt-in',
    subject: 'activity',
    family: 'warehouse',
  },
  'snowflake-activities': {
    label: 'Snowflake activities',
    what: 'one row per activity; titles need personal-data opt-in',
    subject: 'activity',
    family: 'warehouse',
  },
  's3-activities': {
    label: 'S3 activities',
    what: 'one row per activity; titles need personal-data opt-in',
    subject: 'activity',
    family: 'warehouse',
  },
  'bigquery-activities': {
    label: 'BigQuery activities',
    what: 'one row per activity; titles need personal-data opt-in',
    subject: 'activity',
    family: 'warehouse',
  },
  bigquery: {
    label: 'BigQuery',
    what: 'one row per member in your dataset',
    subject: 'member',
    family: 'warehouse',
  },
  'bigquery-organisations': {
    label: 'BigQuery organizations',
    what: 'one row per derived organization',
    subject: 'organisation',
    family: 'warehouse',
  },
  amplitude: {
    label: 'Amplitude',
    what: 'community events and user properties, with optional organization groups',
    subject: 'activity',
    family: 'analytics',
  },
  segment: {
    label: 'Segment',
    what: 'community events and user properties, with optional organization groups',
    subject: 'activity',
    family: 'analytics',
  },
  mixpanel: {
    label: 'Mixpanel',
    what: 'community events and user properties, with optional organization groups',
    subject: 'activity',
    family: 'analytics',
  },
  posthog: {
    label: 'PostHog',
    what: 'community events and user properties, with optional organization groups',
    subject: 'activity',
    family: 'analytics',
  },
  hubspot: {
    label: 'HubSpot',
    what: 'a contact per person, upserted on a custom property',
    subject: 'member',
    family: 'crm',
  },
  salesforce: {
    label: 'Salesforce',
    what: 'a Contact, upserted on an external id field',
    subject: 'member',
    family: 'crm',
  },
  snowflake: {
    label: 'Snowflake',
    what: 'a row per person, MERGEd on member_id',
    subject: 'member',
    family: 'warehouse',
  },
  postgres: {
    label: 'Postgres',
    what: 'a row per person, INSERT … ON CONFLICT',
    subject: 'member',
    family: 'warehouse',
  },
  s3: {
    label: 'S3',
    what: 'one gzipped JSONL object per delivery, grouped by day',
    subject: 'member',
    family: 'warehouse',
  },
  'google-sheets': {
    label: 'Google Sheets',
    what: 'a row per person in a tab, found by member_id in column A',
    subject: 'member',
    family: 'warehouse',
  },
  'hubspot-companies': {
    label: 'HubSpot companies',
    what: 'a Company per derived organization, keyed on the organization id — never the domain',
    subject: 'organisation',
    family: 'crm',
  },
  'salesforce-accounts': {
    label: 'Salesforce accounts',
    what: 'an Account per derived organization, upserted on an external id field',
    subject: 'organisation',
    family: 'crm',
  },
  'snowflake-organisations': {
    label: 'Snowflake organizations',
    what: 'a row per organization, MERGEd on organisation_id',
    subject: 'organisation',
    family: 'warehouse',
  },
  'postgres-organisations': {
    label: 'Postgres organizations',
    what: 'a row per organization, INSERT … ON CONFLICT',
    subject: 'organisation',
    family: 'warehouse',
  },
  's3-organisations': {
    label: 'S3 organizations',
    what: 'one gzipped JSONL object per organization update',
    subject: 'organisation',
    family: 'warehouse',
  },
  'google-sheets-organisations': {
    label: 'Google Sheets organizations',
    what: 'a row per organization in its own tab, found by organisation_id in column A',
    subject: 'organisation',
    family: 'warehouse',
  },
};

export const sinkSourceKind = (mapping: string): string =>
  mapping.startsWith('bigquery')
    ? 'bigquery'
    : mapping.endsWith('-activities')
      ? `piece:${mapping.replace(/-activities$/, '')}`
      : mappingSubject(mapping) === 'activity'
        ? mapping === 'posthog'
          ? 'posthog-analytics'
          : mapping
        : `piece:${mapping.replace(/-(companies|accounts|organisations)$/, '')}`;

export const mappingLabel = (id: string): string => MAPPINGS[id as SinkMappingId]?.label ?? id;
export const mappingSubject = (id: string): 'member' | 'organisation' | 'activity' =>
  MAPPINGS[id as SinkMappingId]?.subject ?? 'member';
/** "Snowflake" for `snowflake-organisations`: the subject has its own slot. */
export const vendorOf = (id: string): string =>
  mappingLabel(id).replace(/ (organizations|organisations|companies|accounts|activities)$/, '');
export const mappingsIn = (family: SinkFamily) =>
  (Object.keys(MAPPINGS) as SinkMappingId[]).filter((id) => MAPPINGS[id].family === family);

// One tile per connection kind. Keep every subject in the mapping selector.
export const recordOptions = [...new Set(Object.keys(MAPPINGS).map(sinkSourceKind))].flatMap(
  (kind) => {
    const choices = (Object.keys(MAPPINGS) as SinkMappingId[]).filter(
      (id) => sinkSourceKind(id) === kind,
    );
    const mapping = choices.find((id) => mappingSubject(id) === 'member') ?? choices[0];
    if (!mapping) return [];
    return { kind, mapping, family: MAPPINGS[mapping].family, name: vendorOf(mapping) };
  },
);
