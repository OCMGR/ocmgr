import { createHash } from 'node:crypto';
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
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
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
  const pick = (...keys: string[]) =>
    keys.map((k) => r[k]).find((v) => v !== undefined && v !== null && v !== '');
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
  const tokenKeys = ['contact_token', 'Contact Token', 'contactToken'];
  const tokens = list(pick('contact_tokens', 'contactTokens', 'Contact Tokens', ...tokenKeys));
  const contactId = str('contactId', 'contact_id', 'Contact ID');
  const contactToken = str(...tokenKeys);
  const organizationId = str('organizationId', 'organization_id');
  // A membership's organization is its target. Without a row ID, keep the
  // bundle row key so different contacts can belong to the same organization.
  let vendorId = str('id', 'ID');
  if (ctx.dataset === 'activities') vendorId ??= str('activityId', 'activity_id', 'Activity ID');
  if (ctx.dataset === 'contacts') vendorId ??= contactId;
  if (ctx.dataset === 'organizations') vendorId ??= organizationId;
  // Tokens are a separate namespace; they are never mistaken for API contact IDs.
  const recordId =
    vendorId ?? (ctx.dataset === 'contacts' && tokens[0] ? `token:${tokens[0]}` : ctx.fallbackId);
  if (!vendorId && !(ctx.dataset === 'contacts' && tokens.length))
    warnings.push('No vendor ID; identity is scoped to this immutable bundle row.');
  const emails = list(pick('emails', 'Emails', 'All Emails')).concat(
    str('primaryEmail', 'primary_email', 'Email', 'email') ?? [],
  );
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
  attr('title', 'title', 'job_title', 'Job Title', 'titleAtCompany');
  attr('company', 'companyName', 'organization_name', 'Company', 'Organization', 'company');
  attr('company_domain', 'companyWebsite', 'organization_domain', 'Company Domain');
  attr('avatar_url', 'avatarUrl', 'avatar_url', 'Avatar URL');
  const dateAttr = (key: string, ...keys: string[]) => {
    const raw = pick(...keys);
    if (raw === undefined) return;
    const value = iso(raw);
    if (value) attrs[key] = value;
    else warnings.push(`Invalid ${key} excluded.`);
  };
  dateAttr('joined_at', 'first_activity_date', 'firstActivityDate', 'First Active');
  dateAttr('reported_last_activity', 'last_activity_date', 'lastActivityDate', 'Last Active');
  const location = pick('location', 'Location');
  if (typeof location === 'string') attrs.location = location;
  else
    for (const key of ['city', 'region', 'country']) {
      const v = string(obj(location)[key]);
      if (v) attrs[`location_${key}`] = v;
    }
  const profiles = pick('profiles', 'Profiles', 'Social Profiles');
  const accounts: MigrationRecord['accounts'] = [];
  for (const p of Array.isArray(profiles) ? profiles : list(profiles)) {
    const profile = obj(p),
      value = string(profile.value ?? profile.url ?? p);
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
  for (const provider of ['github', 'slack', 'discord', 'linkedin', 'twitter']) {
    const value = str(provider, provider[0]?.toUpperCase() + provider.slice(1), `${provider}_url`);
    if (value)
      accounts.push({
        provider,
        ...(z.httpUrl().safeParse(value).success ? { url: value } : { handle: value }),
      });
  }
  const custom: Record<string, z.infer<ReturnType<typeof z.json>>> = {};
  for (const [key, value] of Object.entries(obj(pick('customFields', 'custom_fields')))) {
    if (
      ctx.dataset === 'activities' ||
      /content|body|phone|spark|lead.?score|token|secret|password/i.test(key)
    ) {
      warnings.push('Excluded private or sales-specific custom field.');
      continue;
    }
    const parsed = z.json().safeParse(value);
    if (parsed.success) custom[key] = parsed.data;
  }
  if (ctx.dataset !== 'activities')
    for (const key of ctx.customColumns ?? []) {
      if (/content|body|phone|spark|lead.?score|token|secret|password/i.test(key)) {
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
  const timestamp = str(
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
  );
  const activityTime =
    timestamp && /^\d{4}-\d{2}-\d{2}/.test(timestamp) ? iso(timestamp) : undefined;
  const url = str('url', 'URL', 'activity_url', 'Activity URL');
  const domainRaw = str(
    'primaryDomain',
    'organization_domain',
    'domain',
    'companyWebsite',
    'Company Domain',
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
  const record = MigrationRecord.parse({
    version: 1,
    dataset: ctx.dataset,
    id: recordId,
    aliases: ctx.dataset === 'contacts' ? tokens.map((x) => `token:${x}`) : [],
    extractedAt: ctx.extractedAt,
    name: str('fullName', 'full_name', 'Full Name', 'name', 'Name', 'organization_name'),
    emails: validEmails,
    accounts,
    attributes: attrs,
    customFields: ctx.dataset === 'activities' ? {} : custom,
    tags:
      ctx.dialect === 'api' || ctx.dialect === 'cli'
        ? list(pick('tags', 'Tags')).filter((t) => !/^l_/.test(t))
        : list(pick('tags', 'Tags')),
    tagIds:
      ctx.dialect === 'api' || ctx.dialect === 'cli'
        ? list(pick('tags', 'Tags')).filter((t) => /^l_/.test(t))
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
    segments: [
      ...new Set(
        list(pick('segments', 'segment_names', 'Segments', 'Segment Names')).concat(
          ctx.segment ?? [],
        ),
      ),
    ],
    ...(ctx.dataset === 'activities'
      ? {
          contactId: contactId ?? (contactToken ? `token:${contactToken}` : undefined),
          occurredAt: activityTime,
          activityType: str('type', 'activity_type', 'activityType', 'Activity Type', 'Type'),
          provider: str(
            'providerName',
            'service_name',
            'provider',
            'source',
            'serviceName',
            'Service Name',
            'Provider',
            'Source',
          ),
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
  });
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
