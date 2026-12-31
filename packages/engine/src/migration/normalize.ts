import { createHash } from 'node:crypto';
import {
  isEmptyValue,
  url as webAddress,
  domain as websiteDomain,
} from '@ocmgr/connector-catalogue';
import { filterInstant, preciseIsoTimestamp } from '@ocmgr/core';
import { z } from 'zod';
import { withoutNul } from '../without-nul.js';
import { type Field, headerInfo, privateColumn, reportColumn, rowReader } from './headers.js';
import { type MigrationDataset, MigrationRecord } from './types.js';

const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const string = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined;
const samePlace = (a: string, b: string) => a.localeCompare(b, 'en', { sensitivity: 'base' }) === 0;

function locationParts(location: unknown, region?: string): Record<string, unknown> {
  if (typeof location !== 'string') return obj(location);
  const parts = location.split(',').map((part) => part.trim());
  const last = parts.at(-1);
  if (parts.length === 2 && region && last && samePlace(last, region))
    return { city: parts[0], region: last };
  return {
    city: parts[0],
    region: parts.slice(1, -1).join(', '),
    country: parts.length > 1 ? last : undefined,
  };
}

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
const platforms = {
  github: ['github.com'],
  twitter: ['twitter.com', 'x.com'],
  linkedin: ['linkedin.com'],
  discord: ['discord.com', 'discord.gg', 'discordapp.com'],
  slack: ['slack.com'],
};
function wrongPlatform(provider: string, host: string, column: boolean) {
  const platform = Object.entries(platforms).find(([, domains]) =>
    domains.some((domain) => host === domain || host.endsWith(`.${domain}`)),
  )?.[0];
  const name = provider.toLowerCase() === 'x' ? 'twitter' : provider.toLowerCase();
  return (column || platform !== undefined) && Object.hasOwn(platforms, name) && name !== platform;
}

export interface NormalizeContext {
  dataset: MigrationDataset;
  dialect: 's3' | 'product' | 'api' | 'cli';
  extractedAt: string;
  fallbackId: string;
  segment?: string;
  customColumns?: string[];
  columnWarnings?: Set<string>;
}
/** Vendor data is never spread into stored records: bodies and sales output are excluded. */
export function normalizeMigrationRecord(raw: unknown, ctx: NormalizeContext): MigrationRecord {
  const r = obj(withoutNul(raw));
  const file = ctx.dialect === 's3' || ctx.dialect === 'product';
  const { pick, every, headers, read, unread, present, activity } = rowReader(r, file);
  const str = (field: Field) => string(pick(field));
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
  const isOrganization = ctx.dataset === 'organizations';
  const misplaced = isContact && activity;
  const tokens = isContact ? every('contact_token').flatMap(list) : [];
  const actor = isActivity || ctx.dataset === 'memberships';
  const contactId = actor ? str('api_contact_id') : undefined;
  const contactToken = actor ? str('actorToken') : undefined;
  const organizationId = str('organizationId');
  // A membership's organization is its target, not its row ID.
  const idField = isContact
    ? 'contact'
    : isActivity
      ? 'activity_id'
      : isOrganization
        ? 'organization'
        : 'id';
  const vendorId = file ? str(idField) : (str('id') ?? str(idField));
  // Tokens are a separate namespace; they are never mistaken for API contact IDs.
  const recordId =
    vendorId ?? (ctx.dataset === 'contacts' && tokens[0] ? `token:${tokens[0]}` : ctx.fallbackId);
  if (!vendorId && !(ctx.dataset === 'contacts' && tokens.length))
    warnings.push('No vendor ID; identity is scoped to this immutable bundle row.');
  const emails = every('emails')
    .flatMap(list)
    .concat(every('primary_email').flatMap((v) => string(v) ?? []));
  const validEmails = [
    ...new Set(emails.flatMap((x) => (z.email().safeParse(x).success ? [x.toLowerCase()] : []))),
  ];
  // Counted case-insensitively, as the kept addresses are: `Ada@x` in the list
  // beside a primary `ada@x` is one address kept, not one excluded, and every
  // record warning reaches the cutover report as a discrepancy to accept.
  if (validEmails.length < new Set(emails.map((x) => x.toLowerCase())).size)
    warnings.push('Invalid email values excluded.');
  const attrs: Record<string, string> = {};
  const attr = (key: string, field: Field) => {
    const v = str(field);
    if (v) attrs[key] = v;
  };
  if (misplaced)
    warnings.push('Activity timestamp in contacts. Profile text and custom fields excluded.');
  else attr('title', isContact ? 'job_title' : isActivity ? 'actorTitle' : 'title');
  if (file && isContact) {
    const bio = misplaced ? undefined : str('bio');
    if (bio && bio.length > 16_384) warnings.push('Bio over the length limit excluded.');
    else if (bio) attrs.bio = bio;
    const website = str('website');
    if (website) {
      const address = z.httpUrl().safeParse(webAddress(website));
      if (address.success) attrs.website = address.data;
      else warnings.push('Invalid website excluded.');
    }
    attr('location_city', 'city');
    attr('location_region', 'region');
    attr('location_country', 'country');
  }
  attr('company', 'organization_name');
  attr('company_domain', 'organization_domain');
  const avatar = str('avatar_url');
  if (avatar) {
    const address = file && !/^https?:\/\//i.test(avatar) ? webAddress(avatar) : avatar;
    if (address) attrs.avatar_url = address;
    else warnings.push('Invalid avatar excluded.');
  }
  const dateAttr = (key: string, field: Field) => {
    const raw = pick(field);
    if (raw === undefined) return;
    const value = iso(raw);
    if (value) attrs[key] = value;
    else warnings.push(`Invalid ${key} excluded.`);
  };
  dateAttr('joined_at', isContact ? 'first_activity_date' : 'actorJoined');
  dateAttr('reported_last_activity', isContact ? 'last_activity_date' : 'actorLast');
  const location = pick('location');
  if (typeof location === 'string' && !attrs.location_city) attrs.location = location;
  else if (location !== undefined) {
    const parts = locationParts(location, attrs.location_region);
    const keys = ['city', 'region', 'country'];
    const conflict =
      attrs.location_city &&
      keys.some((key) => {
        const value = string(parts[key]);
        const explicit = attrs[`location_${key}`];
        if (!value) return key === 'city';
        return explicit && !samePlace(value, explicit);
      });
    if (conflict) unread('location');
    else
      for (const key of keys) {
        const value = string(parts[key]);
        if (value) attrs[`location_${key}`] ??= value;
      }
  }
  const profiles = pick('profiles');
  const accounts: MigrationRecord['accounts'] = [];
  function account(raw: string, provider?: string, profile?: Record<string, unknown>) {
    const column = file && !profile;
    const value = file ? withScheme(raw) : raw;
    if (z.httpUrl().safeParse(value).success) {
      const host = new URL(value).hostname.toLowerCase().replace(/^www\./, '');
      if (file && provider && wrongPlatform(provider, host, column)) {
        warnings.push('Account URL belongs to another platform and was excluded.');
        return;
      }
      const id = string(profile?.id);
      accounts.push({ provider: provider ?? host, url: value, ...(id ? { id } : {}) });
      return;
    }
    const invalidHandle =
      column &&
      (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(raw) ||
        ((provider === 'github' || provider === 'twitter') && /\s/.test(raw)));
    if (
      !provider ||
      invalidHandle ||
      (file && (isEmptyValue(raw) || /^[^@\s]+@[^@\s]+$/.test(raw)))
    )
      warnings.push('Unrecognized account reference excluded.');
    else accounts.push({ provider, handle: raw });
  }
  for (const p of Array.isArray(profiles) ? profiles : list(profiles)) {
    const profile = obj(p);
    const value = string(profile.value ?? profile.url ?? p);
    if (value) account(value, string(profile.type ?? profile.provider), profile);
  }
  for (const provider of ['github', 'slack', 'discord', 'linkedin', 'twitter'] as const) {
    const value = str(provider);
    if (value) account(value, provider);
  }
  const custom: Record<string, z.infer<ReturnType<typeof z.json>>> = {};
  const container = misplaced ? undefined : pick('customFields');
  for (const [key, value] of Object.entries(obj(container))) {
    if (isActivity || privateColumn(key, file)) {
      warnings.push('Excluded private or sales-specific custom field.');
      continue;
    }
    const parsed = z.json().safeParse(value);
    if (parsed.success) custom[key] = parsed.data;
  }
  if (!isActivity && !misplaced)
    for (const key of ctx.customColumns ?? []) {
      if (privateColumn(key, file)) {
        warnings.push('Excluded private or sales-specific custom column.');
        continue;
      }
      // A manifest cannot opt the unfiltered container back in.
      if (file && headerInfo(key).folded === 'custom fields' && typeof r[key] === 'object')
        continue;
      const value = z.json().safeParse(r[key]);
      if (value.success) {
        read.add(key);
        custom[key] = value.data;
      }
    }
  if (!misplaced && Array.isArray(r.jobHistory)) {
    read.add('jobHistory');
    custom.reported_job_history = r.jobHistory.map((x) => {
      const job = obj(x);
      return Object.fromEntries(
        ['company', 'title', 'startDate', 'endDate'].flatMap((k) =>
          string(job[k]) ? [[k, string(job[k]) as string]] : [],
        ),
      );
    });
  }
  if (file && isContact && !misplaced && attrs.location_region) {
    if (!Object.hasOwn(custom, 'region')) custom.region = attrs.location_region;
    else if (custom.region !== attrs.location_region)
      warnings.push('Custom region differs from the location region. Both values kept.');
  }
  if (isOrganization) {
    for (const key of ['employee_count', 'contact_count', 'employees', 'contactsCount'] as const) {
      const v = pick(key);
      if (typeof v === 'number' || typeof v === 'string') custom[`reported_${key}`] = v;
    }
  }
  const timestamp = isActivity ? str('activity_timestamp') : undefined;
  const activityTime =
    timestamp && /^\d{4}-\d{2}-\d{2}/.test(timestamp) ? iso(timestamp) : undefined;
  const url = isActivity ? str('url') : undefined;
  const domainRaw = str('domain');
  let domain: string | undefined;
  if (domainRaw) {
    try {
      domain = new URL(domainRaw.includes('://') ? domainRaw : `https://${domainRaw}`).hostname
        .toLowerCase()
        .replace(/^www\./, '');
    } catch {
      warnings.push('Invalid organization domain.');
    }
  } else if (file && isOrganization) {
    const website = str('website');
    if (website) {
      domain = websiteDomain(website) ?? undefined;
      if (!domain) warnings.push('Invalid organization domain.');
    }
  }
  // A contact without a name is never named after their company.
  let name = str(isContact ? (file ? 'full_name' : 'name') : file ? 'name' : 'objectName');
  if (file && isContact) {
    if (name) {
      every('first_name');
      every('last_name');
    } else name = [str('first_name'), str('last_name')].filter(Boolean).join(' ') || undefined;
  }
  if (file && !isContact)
    name ??= isOrganization ? str('companyName') : string(r.organization_name);
  const tags = list(pick('tags'));
  const fields = {
    version: 1,
    dataset: ctx.dataset,
    id: recordId,
    aliases: (file ? [...new Set(tokens)] : tokens).map((x) => `token:${x}`),
    extractedAt: ctx.extractedAt,
    name,
    emails: validEmails,
    accounts,
    attributes: attrs,
    customFields: ctx.dataset === 'activities' ? {} : custom,
    tags: file ? tags : tags.filter((t) => !/^l_/.test(t)),
    tagIds: file ? [] : tags.filter((t) => /^l_/.test(t)),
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
        every('segment_names')
          .flatMap(list)
          .concat(ctx.segment ?? []),
      ),
    ],
    ...(ctx.dataset === 'activities'
      ? {
          contactId: contactId ?? (contactToken ? `token:${contactToken}` : undefined),
          occurredAt: activityTime,
          activityType: str('activity_type'),
          provider: str('service_name'),
          sourceEventId: str('sourceEventId'),
          sourceContainer: str('sourceContainer'),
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
    warnings: file && warnings.length > 100 ? [...new Set(warnings)].slice(0, 100) : warnings,
  };
  const record = MigrationRecord.parse(fields);
  if (ctx.columnWarnings && !misplaced && (isContact || isOrganization)) {
    for (const key of headers) {
      if (read.has(key) || !key.trim() || !present(key)) continue;
      const info = headerInfo(key);
      if (info.private || info.leftOut) continue;
      reportColumn(ctx.columnWarnings, key);
    }
  }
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
