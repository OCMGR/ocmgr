import { createHash } from 'node:crypto';
import { foldHeader, url as webAddress } from '@ocmgr/connector-catalogue';
import { filterInstant, preciseIsoTimestamp } from '@ocmgr/core';
import { z } from 'zod';
import { withoutNul } from '../without-nul.js';
import { type MigrationDataset, MigrationRecord } from './types.js';

const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const string = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined;
/** Read as UTC when the export names no zone, never as the importing machine's. */
const iso = (v: unknown): string | undefined => {
  const s = string(v);
  const instant = filterInstant(s);
  if (!instant || instant.at.getUTCFullYear() < 1 || instant.at.getUTCFullYear() > 9999)
    return undefined;
  return preciseIsoTimestamp(instant.text, instant.at.toISOString());
};
/** `github.com/ada` is an address written without its scheme, not a handle. */
const withScheme = (value: string) =>
  /^(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S/i.test(value) ? `https://${value}` : value;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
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
/** Below `MigrationRecord.warnings`' own limit, which would reject the record. */
const MAX_COLUMN_WARNINGS = 50;
/** A file repeats its headers on every row, so each is folded once. */
const folded = new Map<string, string>();
const fold = (header: string): string => {
  let value = folded.get(header);
  if (value === undefined) {
    if (folded.size >= 10_000) folded.clear();
    value = foldHeader(header);
    folded.set(header, value);
  }
  return value;
};
/** A blank cell is an empty one, and must not hide another spelling of its column. */
const present = (v: unknown) =>
  v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
export interface NormalizeContext {
  dataset: MigrationDataset;
  dialect: 's3' | 'product' | 'api' | 'cli';
  extractedAt: string;
  fallbackId: string;
  segment?: string;
  customColumns?: string[];
}
/** Vendor data is never spread into stored records: bodies and sales output are excluded. */
export function normalizeMigrationRecord(raw: unknown, ctx: NormalizeContext): MigrationRecord {
  const r = obj(withoutNul(raw));
  /*
   * Exports spell one column several ways (`Primary Email`, `primary_email`,
   * `primaryEmail`), so a header is compared folded, as the CSV importer does.
   * An exact spelling wins over a folded one.
   */
  const byFold = new Map<string, unknown[]>();
  for (const [header, value] of Object.entries(r))
    if (present(value)) byFold.set(fold(header), [...(byFold.get(fold(header)) ?? []), value]);
  const read = new Set<string>();
  /** Every value under these headers, for a column that may repeat. */
  const every = (...keys: string[]) => {
    const names = new Set(keys.map(fold));
    for (const name of names) read.add(name);
    return [...names].flatMap((name) => byFold.get(name) ?? []);
  };
  const pick = (...keys: string[]) => {
    const values = every(...keys);
    return keys.map((k) => r[k]).find(present) ?? values[0];
  };
  const str = (...keys: string[]) => string(pick(...keys));
  const list = (v: unknown): string[] => {
    if (v === undefined || v === null || v === '') return [];
    if (Array.isArray(v)) return v.flatMap((x) => string(obj(x).name ?? obj(x).value ?? x) ?? []);
    return (string(v) ?? '')
      .split(ctx.dialect === 's3' ? ',' : ';')
      .map((x) => x.trim())
      .filter(Boolean);
  };
  const warnings: string[] = [];
  const isContact = ctx.dataset === 'contacts';
  const isActivity = ctx.dataset === 'activities';
  const tokens = list(pick('contact_tokens', 'contact_token'));
  const contactId = str('contact_id');
  const contactToken = str('contact_token');
  const organizationId = str('organization_id');
  // A membership's organization is its target. Without a row ID, keep the
  // bundle row key so different contacts can belong to the same organization.
  let vendorId = str('id');
  if (ctx.dataset === 'activities') vendorId ??= str('activity_id');
  if (ctx.dataset === 'contacts') vendorId ??= contactId;
  if (ctx.dataset === 'organizations') vendorId ??= organizationId;
  // Tokens are a separate namespace; they are never mistaken for API contact IDs.
  const recordId =
    vendorId ?? (ctx.dataset === 'contacts' && tokens[0] ? `token:${tokens[0]}` : ctx.fallbackId);
  if (!vendorId && !(ctx.dataset === 'contacts' && tokens.length))
    warnings.push('No vendor ID; identity is scoped to this immutable bundle row.');
  const emails = every('emails', 'all_emails', 'other_emails', 'additional_emails')
    .flatMap(list)
    .concat(every('primary_email', 'email', 'email_address').flatMap((v) => string(v) ?? []));
  const validEmails = [
    ...new Set(emails.flatMap((x) => (z.email().safeParse(x).success ? [x.toLowerCase()] : []))),
  ];
  // Counted case-insensitively, as the kept addresses are: `Ada@x` in the list
  // beside a primary `ada@x` is one address kept, not one excluded, and every
  // record warning reaches the cutover report as a discrepancy to accept.
  if (validEmails.length < new Set(emails.map((x) => x.toLowerCase())).size)
    warnings.push('Invalid email values excluded.');
  const attrs: Record<string, string> = {};
  const attr = (key: string, ...keys: string[]) => {
    const v = str(...keys);
    if (v) attrs[key] = v;
  };
  // An activity's own title can hold message text, so only a contact has these.
  if (isContact) {
    attr('title', 'title', 'job_title', 'title_at_company', 'role', 'role_at_company');
    const bio = str('bio', 'about', 'description');
    if (bio && bio.length > 16_384) warnings.push('Bio over the length limit excluded.');
    else if (bio) attrs.bio = bio;
    const website = str('website', 'website_url', 'personal_website');
    if (website) {
      const address = z.httpUrl().safeParse(webAddress(website));
      if (address.success) attrs.website = address.data;
      else warnings.push('Invalid website excluded.');
    }
  }
  attr('company', 'companyName', 'organization_name', 'Company', 'Organization', 'company');
  attr('company_domain', 'companyWebsite', 'organization_domain', 'company_domain');
  attr('avatar_url', 'avatar_url', 'avatar');
  const dateAttr = (key: string, ...keys: string[]) => {
    const raw = pick(...keys);
    if (raw === undefined) return;
    const value = iso(raw);
    if (value) attrs[key] = value;
    else warnings.push(`Invalid ${key} excluded.`);
  };
  const contactOnly = (...keys: string[]) => (isContact ? keys : []);
  dateAttr(
    'joined_at',
    'first_activity_date',
    'first_active',
    ...contactOnly('first_seen', 'joined', 'joined_at', 'signed_up_at', 'created_at'),
  );
  dateAttr(
    'reported_last_activity',
    'last_activity_date',
    'last_active',
    ...contactOnly('last_seen'),
  );
  if (isContact) {
    attr('location_city', 'city');
    attr('location_region', 'region', 'state');
    attr('location_country', 'country');
  }
  const location = pick('location', 'raw_location');
  if (typeof location === 'string') {
    // Both are read as the city, and a column of its own is the exact one.
    if (!attrs.location_city) attrs.location = location;
  } else
    for (const key of ['city', 'region', 'country']) {
      const v = string(obj(location)[key]);
      if (v) attrs[`location_${key}`] = v;
    }
  const profiles = pick('profiles', 'social_profiles', 'external_profiles');
  const accounts: MigrationRecord['accounts'] = [];
  for (const p of Array.isArray(profiles) ? profiles : list(profiles)) {
    const profile = obj(p),
      raw = string(profile.value ?? profile.url ?? p);
    const value = raw && withScheme(raw);
    const provider = string(profile.type ?? profile.provider);
    if (!value) continue;
    const url = z.httpUrl().safeParse(value);
    if (url.success) {
      const host = new URL(value).hostname.toLowerCase().replace(/^www\./, '');
      accounts.push({
        provider: provider ?? host,
        url: value,
        ...(string(profile.id) ? { id: string(profile.id) } : {}),
      });
    } else if (provider) accounts.push({ provider, handle: value });
    else warnings.push('Unrecognized account reference excluded.');
  }
  for (const [provider, ...names] of [
    ['github', 'GitHub'],
    ['slack'],
    ['discord'],
    ['linkedin', 'LinkedIn'],
    ['twitter', 'x'],
  ] as const) {
    const raw = str(
      ...[provider, ...names].flatMap((name) => [
        name,
        `${name} URL`,
        `${name} Handle`,
        `${name} Username`,
        `${name} URL/Handle`,
      ]),
    );
    if (!raw) continue;
    const value = withScheme(raw);
    accounts.push({
      provider,
      ...(z.httpUrl().safeParse(value).success ? { url: value } : { handle: raw }),
    });
  }
  const custom: Record<string, z.infer<ReturnType<typeof z.json>>> = {};
  for (const [key, value] of Object.entries(obj(pick('custom_fields')))) {
    if (isActivity || PRIVATE_COLUMN.test(key)) {
      warnings.push('Excluded private or sales-specific custom field.');
      continue;
    }
    const parsed = z.json().safeParse(value);
    if (parsed.success) custom[key] = parsed.data;
  }
  if (ctx.dataset !== 'activities')
    for (const key of ctx.customColumns ?? []) {
      if (PRIVATE_COLUMN.test(key)) {
        warnings.push('Excluded private or sales-specific custom column.');
        continue;
      }
      const value = z.json().safeParse(r[key]);
      if (value.success) custom[key] = value.data;
    }
  if (Array.isArray(r.jobHistory))
    custom.reported_job_history = r.jobHistory.map((x) => {
      const job = obj(x);
      return Object.fromEntries(
        ['company', 'title', 'startDate', 'endDate'].flatMap((k) =>
          string(job[k]) ? [[k, string(job[k]) as string]] : [],
        ),
      );
    });
  // S3 custom columns are opt-in via the manifest/contract. Common raw activity
  // fields (including content) cannot accidentally become custom fields.
  if (ctx.dataset === 'organizations') {
    for (const key of ['employee_count', 'contact_count', 'employees', 'contactsCount']) {
      const v = pick(key);
      if (typeof v === 'number' || typeof v === 'string') custom[`reported_${key}`] = v;
    }
  }
  const timestamp = isActivity
    ? str(
        'activityTime',
        'activity_timestamp',
        'occurredAt',
        'timestamp',
        'Date',
        'activity_time',
        'occurred_at',
      )
    : undefined;
  const activityTime =
    timestamp && /^\d{4}-\d{2}-\d{2}/.test(timestamp) ? iso(timestamp) : undefined;
  const url = isActivity ? str('url', 'activity_url', 'link', 'permalink') : undefined;
  const domainRaw = str(
    'primaryDomain',
    'organization_domain',
    'domain',
    'companyWebsite',
    'company_domain',
    ...(ctx.dataset === 'organizations' ? ['website', 'website_url'] : []),
  );
  let domain: string | undefined;
  if (domainRaw) {
    try {
      domain = new URL(domainRaw.includes('://') ? domainRaw : `https://${domainRaw}`).hostname
        .toLowerCase()
        .replace(/^www\./, '');
    } catch {
      warnings.push('Invalid organization domain.');
    }
  }
  // A company is never the name of the person who works there.
  const name = isContact
    ? (str('fullName', 'name', 'contact', 'contact_name', 'member') ??
      ([str('first_name', 'given_name'), str('last_name', 'surname', 'family_name')]
        .filter(Boolean)
        .join(' ') ||
        undefined))
    : str('fullName', 'name', 'organization_name', 'company_name');
  const fields = {
    version: 1,
    dataset: ctx.dataset,
    id: recordId,
    aliases: ctx.dataset === 'contacts' ? tokens.map((x) => `token:${x}`) : [],
    extractedAt: ctx.extractedAt,
    name,
    emails: validEmails,
    accounts,
    attributes: attrs,
    customFields: ctx.dataset === 'activities' ? {} : custom,
    tags:
      ctx.dialect === 'api' || ctx.dialect === 'cli'
        ? list(pick('tags')).filter((t) => !/^l_/.test(t))
        : list(pick('tags')),
    tagIds:
      ctx.dialect === 'api' || ctx.dialect === 'cli'
        ? list(pick('tags')).filter((t) => /^l_/.test(t))
        : [],
    segmentIds: Array.isArray(r.segments) ? r.segments.flatMap((v) => string(obj(v).id) ?? []) : [],
    ...(['customFields', 'segments'].includes(ctx.dataset)
      ? {
          definition: {
            entityTypes: list(r.entityTypes ?? r.entityType).filter((t) =>
              ['contact', 'organization', 'object'].includes(t),
            ),
            ...(str('valueType') ? { valueType: str('valueType') } : {}),
            ...(str('description') ? { description: str('description') } : {}),
            dynamic: r.filter !== undefined || r.filters !== undefined || r.isDynamic === true,
          },
        }
      : {}),
    segments: [...new Set(list(pick('segments', 'segment_names')).concat(ctx.segment ?? []))],
    ...(ctx.dataset === 'activities'
      ? {
          contactId: contactId ?? (contactToken ? `token:${contactToken}` : undefined),
          occurredAt: activityTime,
          activityType: str('type', 'activity_type'),
          provider: str('providerName', 'service_name', 'provider', 'source'),
          sourceEventId: str('sourceEventId', 'source_event_id'),
          sourceContainer: str('sourceContainer', 'source_container', 'providerId'),
          subSources: list(r.subSourceNames),
          ...(url && z.httpUrl().safeParse(url).success ? { url } : {}),
        }
      : {}),
    ...(domain ? { domain } : {}),
    organizationId,
    ...(ctx.dataset === 'memberships'
      ? {
          contactId: contactId ?? (contactToken ? `token:${contactToken}` : undefined),
          membership: r.membership,
        }
      : {}),
    warnings,
  };
  // A file's own columns are kept only when its manifest names them, so say
  // which were not. An API object has fields of its own that nobody chose.
  if (
    (isContact || ctx.dataset === 'organizations') &&
    (ctx.dialect === 's3' || ctx.dialect === 'product')
  ) {
    const kept = new Set(ctx.customColumns);
    const unread = Object.keys(r).filter(
      (header) =>
        header.trim() &&
        present(r[header]) &&
        !kept.has(header) &&
        !read.has(fold(header)) &&
        !LEFT_OUT.has(fold(header)) &&
        !PRIVATE_COLUMN.test(header) &&
        header !== 'jobHistory',
    );
    for (const header of unread.slice(0, MAX_COLUMN_WARNINGS))
      warnings.push(
        `Column not imported: ${header.slice(0, 100)}. Add it to customColumns in manifest.json to keep it.`,
      );
    if (unread.length > MAX_COLUMN_WARNINGS)
      warnings.push('More columns were not imported. Check the file against customColumns.');
  }
  const record = MigrationRecord.parse(fields);
  if (
    ctx.dataset === 'activities' &&
    (!record.occurredAt || !record.contactId || !record.activityType)
  )
    throw new Error('Activity requires a timestamp, contact reference and type.');
  return record;
}
export function migrationAccountKey(
  contactId: string,
  account: MigrationRecord['accounts'][number],
) {
  return (
    'account:' +
    hash(JSON.stringify([contactId, account.provider, account.id ?? account.url ?? account.handle]))
  );
}
