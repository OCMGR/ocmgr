import { isDeepStrictEqual } from 'node:util';
import { foldHeader } from '@ocmgr/connector-catalogue';

// API and CLI keys come first. Files also accept the export catalogue's labels.
function column(keys: string[], ...extra: string[]) {
  const file = keys.concat(extra);
  return { keys, file, folded: [...new Set(file.map(foldHeader))] };
}
const id = ['id', 'ID'];
// Objects try the row ID separately before falling back to a dataset key.
function rowId(keys: string[], ...extra: string[]) {
  return { ...column([...id, ...keys], ...extra), keys };
}
const contactId = ['contactId', 'contact_id', 'Contact ID'];
const organizationId = ['organizationId', 'organization_id'];
const token = ['contact_token', 'Contact Token', 'contactToken'];
const name = ['fullName', 'full_name', 'Full Name', 'name', 'Name'];
const actorTitle = ['job_title', 'Job Title', 'titleAtCompany'];
const title = ['title', ...actorTitle];
const first = ['first_activity_date', 'firstActivityDate', 'First Active'];
const last = ['last_activity_date', 'lastActivityDate', 'Last Active'];
const companyDomains = ['companyWebsite', 'organization_domain', 'Company Domain'];
const domainLabels = [
  'Organization Domain',
  'organizationDomain',
  'company_domain',
  'companyDomain',
  'Company Website',
];

export const columns = {
  id: column(id),
  contact: rowId(contactId, 'api_contact_id'),
  api_contact_id: column(contactId, 'api_contact_id'),
  organization: rowId(organizationId),
  organizationId: column(organizationId),
  activity_id: rowId(['activityId', 'activity_id', 'Activity ID']),
  contact_token: column(['contact_tokens', 'contactTokens', 'Contact Tokens', ...token]),
  actorToken: column(token),
  objectName: column([...name, 'organization_name']),
  name: column(name),
  full_name: column(name, 'Contact', 'Contact Name', 'Member'),
  first_name: column([], 'first_name', 'First Name', 'firstName', 'Given Name'),
  last_name: column([], 'last_name', 'Last Name', 'lastName', 'Surname', 'Family Name'),
  primary_email: column(
    ['primaryEmail', 'primary_email', 'Email', 'email'],
    'Primary Email',
    'Email Address',
  ),
  emails: column(
    ['emails', 'Emails', 'All Emails'],
    'Other Emails',
    'additional_emails',
    'Additional Emails',
  ),
  profiles: column(
    ['profiles', 'Profiles', 'Social Profiles'],
    'socialProfiles',
    'externalProfiles',
    'External Profiles',
  ),
  github: column(
    ['github', 'Github', 'github_url'],
    'GitHub',
    'GitHub Handle',
    'GitHub URL',
    'GitHub Username',
    'github_handle',
    'GitHub URL/Handle',
  ),
  slack: column(['slack', 'Slack', 'slack_url']),
  discord: column(
    ['discord', 'Discord', 'discord_url'],
    'Discord Username',
    'discord_username',
    'discordUsername',
  ),
  linkedin: column(
    ['linkedin', 'Linkedin', 'linkedin_url'],
    'LinkedIn',
    'LinkedIn Handle',
    'LinkedIn URL',
    'LinkedIn URL/Handle',
  ),
  twitter: column(
    ['twitter', 'Twitter', 'twitter_url'],
    'X',
    'Twitter Handle',
    'Twitter URL',
    'twitter_handle',
    'Twitter URL/Handle',
  ),
  website: column(
    [],
    'website',
    'Website',
    'Website URL',
    'website_url',
    'personal_website',
    'Personal Website',
  ),
  avatar_url: column(['avatarUrl', 'avatar_url', 'Avatar URL'], 'avatar', 'Avatar'),
  bio: column([], 'bio', 'Bio', 'About', 'description', 'Description'),
  title: column(title),
  actorTitle: column(actorTitle),
  job_title: column(title, 'Title', 'Title at Company', 'role', 'Role', 'roleAtCompany'),
  organization_name: column(
    ['companyName', 'organization_name', 'Company', 'Organization', 'company'],
    'Organization Name',
    'organizationName',
    'company_name',
    'Company Name',
  ),
  companyName: column(
    ['organization_name'],
    'Organization Name',
    'organizationName',
    'company_name',
    'Company Name',
    'companyName',
  ),
  organization_domain: column(companyDomains, ...domainLabels),
  domain: column(
    ['primaryDomain', 'organization_domain', 'domain', 'companyWebsite', 'Company Domain'],
    ...domainLabels,
  ),
  location: column(['location', 'Location'], 'rawLocation', 'Raw Location'),
  city: column([], 'city', 'City'),
  country: column([], 'country', 'Country'),
  region: column([], 'region', 'Region', 'state', 'State'),
  first_activity_date: column(
    first,
    'First Activity Date',
    'first_active',
    'First Seen',
    'first_seen',
    'Joined',
    'joined_at',
    'signed_up_at',
    'Created At',
  ),
  actorJoined: column(first, 'First Activity Date'),
  last_activity_date: column(last, 'Last Activity Date', 'last_active', 'Last Seen', 'last_seen'),
  actorLast: column(last),
  tags: column(['tags', 'Tags']),
  segment_names: column(['segments', 'segment_names', 'Segments', 'Segment Names'], 'segmentNames'),
  activity_timestamp: column([
    'activityTime',
    'activity_timestamp',
    'occurredAt',
    'timestamp',
    'Date',
    'Activity Timestamp',
    'activityTimestamp',
    'activity_time',
    'Timestamp',
    'occurred_at',
  ]),
  activity_type: column(['type', 'activity_type', 'activityType', 'Activity Type', 'Type']),
  service_name: column([
    'providerName',
    'service_name',
    'provider',
    'source',
    'serviceName',
    'Service Name',
    'Provider',
    'Source',
  ]),
  url: column(['url', 'URL', 'activity_url', 'Activity URL'], 'link', 'Link', 'Permalink'),
  sourceEventId: column(['sourceEventId', 'source_event_id']),
  sourceContainer: column(['sourceContainer', 'source_container', 'providerId']),
  valueType: column(['valueType']),
  description: column(['description']),
  employee_count: column(['employee_count']),
  contact_count: column(['contact_count']),
  employees: column(['employees']),
  contactsCount: column(['contactsCount']),
  customFields: column(['customFields', 'custom_fields']),
};
export type Field = keyof typeof columns;
export const activityHeaders = ['activity_timestamp', 'activity_time', 'occurred_at'];

const strongTimestamps = activityHeaders.map(foldHeader);

/** Columns that are never stored: message text, contact numbers and sales output. */
const PRIVATE_COLUMN = /content|body|phone|spark|lead.?score|token|secret|password/i;
/** Columns left out on purpose: Common Room's own links and derived figures. */
const LEFT_OUT = new Set(
  [
    'url',
    'common_room_url',
    'common_room_member_url',
    'first_activity_source',
    'last_activity_source',
    'activity_count',
    'activity_count_all',
    'activity_level',
  ].map(foldHeader),
);
const messageColumn = /^(?:(?:first|last|latest|recent) )?messages?(?: text| preview| snippet)?$/;
const cache = new Map<
  string,
  { folded: string; lossy: boolean; private: boolean; leftOut: boolean }
>();

export function headerInfo(key: string) {
  const cached = cache.get(key);
  if (cached) return cached;
  const name = foldHeader(key);
  // A lossy fold can still flag private text, but cannot identify a column.
  const lossy = /[\p{L}\p{N}]/u.test(key.normalize('NFKD').replace(/[a-zA-Z0-9]/g, ''));
  const info = {
    folded: name,
    lossy,
    private:
      PRIVATE_COLUMN.test(key) ||
      PRIVATE_COLUMN.test(name) ||
      PRIVATE_COLUMN.test(name.replaceAll(' ', '')) ||
      name === 'text' ||
      messageColumn.test(name),
    leftOut: !lossy && LEFT_OUT.has(name),
  };
  if (key.length <= 2048) {
    if (cache.size >= 1024) cache.clear();
    cache.set(key, info);
  }
  return info;
}

export function privateColumn(key: string, file: boolean) {
  return file ? headerInfo(key).private : PRIVATE_COLUMN.test(key);
}

export function rowReader(row: Record<string, unknown>, file: boolean) {
  const read = new Set<string>();
  const folded = new Map<string, string[]>();
  const headers = file ? Object.keys(row).sort() : [];
  for (const header of headers) {
    const { folded: key, lossy } = headerInfo(header);
    if (lossy) continue;
    const matches = folded.get(key);
    if (matches) matches.push(header);
    else folded.set(key, [header]);
  }
  const present = (key: string) => {
    const value = row[key];
    return value != null && value !== '' && !(file && typeof value === 'string' && !value.trim());
  };
  function matches(field: Field) {
    const { file: aliases, folded: names } = columns[field];
    return new Set(aliases.concat(names.flatMap((name) => folded.get(name) ?? [])));
  }
  function values(field: Field, multiple = false) {
    if (!file) {
      const key = columns[field].keys.find(present);
      return key ? [row[key]] : [];
    }
    // Exact spellings first, then folded matches in the same preference order.
    const result: unknown[] = [];
    for (const key of matches(field)) {
      if (!present(key)) continue;
      if (multiple || !result.length || isDeepStrictEqual(row[key], result[0])) {
        if (field !== 'customFields' || (typeof row[key] === 'object' && !Array.isArray(row[key])))
          read.add(key);
        result.push(row[key]);
      }
    }
    return result;
  }
  const pick = (field: Field) => values(field)[0];
  const every = (field: Field) => values(field, true);
  return {
    pick,
    every,
    read,
    headers,
    present,
    unread(field: Field) {
      for (const key of matches(field)) read.delete(key);
    },
    activity:
      strongTimestamps.some((key) => folded.has(key)) ||
      ((folded.has('date') || folded.has('timestamp')) &&
        (folded.has('activity type') || folded.has('activity id') || folded.has('activity url'))),
  };
}

const prefix = 'Column not imported: ';
const suffix = '. Add it to customColumns in manifest.json to keep it.';
const more = 'More columns were not imported. Check the file against customColumns.';
export function streamWarnings(warnings: Set<string>) {
  const ordinary: string[] = [];
  const names: string[] = [];
  for (const warning of warnings) {
    if (warning === more) continue;
    if (warning.startsWith(prefix) && warning.endsWith(suffix)) names.push(warning);
    else ordinary.push(warning);
  }
  const ordered = ordinary.concat(names);
  if (warnings.has(more) || (names.length && ordered.length > 100))
    return ordered.slice(0, 99).concat(more);
  return ordered.slice(0, 100);
}

export function reportColumn(warnings: Set<string>, header: string) {
  if (warnings.size > 50) return;
  const name =
    header.length <= 200 ? header : Array.from(header.slice(0, 400)).slice(0, 200).join('');
  const warning = prefix + name + suffix;
  if (!warnings.has(warning)) warnings.add(warnings.size < 50 ? warning : more);
}
