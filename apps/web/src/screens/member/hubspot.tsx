import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Json200 } from '../../api/client.js';
import { safeHref } from '../../lib/href.js';
import { Overlay } from '../../ui/Overlay.js';
import { Avatar, ChevronDown, Control, OrgsIcon } from '../../ui/primitives.js';
import { SourceIcon } from '../../ui/SourceIcon.js';
import { ProfileLink, ProfileRow, Sources } from './profile-row.js';

type Assertion = Json200<'list_crm_assertions'>['records'][number];
type Profile = Record<string, string[]>;
type Field = [string, string];
const order = {
  contact: [
    'firstName',
    'lastName',
    'email',
    'title',
    'company',
    'role',
    'subRole',
    'seniority',
    'city',
    'state',
    'country',
    'linkedin',
  ],
  company: [
    'name',
    'domain',
    'industry',
    'employees',
    'city',
    'state',
    'country',
    'website',
    'linkedin',
  ],
};
const labels = new Map(
  Object.entries({
    firstName: 'First name',
    lastName: 'Last name',
    subRole: 'Sub-role',
    state: 'Region',
    linkedin: 'LinkedIn',
  }),
);
const links = new Set(['website', 'linkedin', 'url']);
const heading = 'flex items-center gap-2 text-section font-semibold text-ink';
const divider = 'mt-4 border-t border-rule pt-4';
const icon = <SourceIcon kind="piece:hubspot" decorative size={17} />;
const date = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
function formatted(key: string, value: string) {
  return ['role', 'subRole', 'seniority', 'industry'].includes(key) &&
    /^[A-Za-z_]+$/.test(value) &&
    (value === value.toUpperCase() || value === value.toLowerCase())
    ? capitalize(value.toLowerCase().replaceAll('_', ' '))
    : value;
}

function fields(record: Assertion): Field[] {
  const keys = order[record.objectType];
  const properties = record.data?.properties ?? {};
  return [...keys, ...Object.keys(properties).filter((key) => !keys.includes(key))].flatMap(
    (key): Field[] => {
      const value = properties[key];
      return value?.trim() ? [[key, value]] : [];
    },
  );
}

// Suppress a matching value only in the summary. Keep conflicting facts and
// unknown mapping keys, and never compare a company's fields to a person.
function summary(record: Assertion, all: Field[], profile: Profile): Field[] {
  const p = record.data?.properties ?? {};
  if (record.objectType === 'company') {
    const location = [p.city, p.state].filter(Boolean).join(', ') || p.country;
    return all.flatMap(([key, value]): Field[] => {
      if (
        ['name', 'industry', 'employees', 'website'].includes(key) ||
        !order.company.includes(key)
      )
        return [[key, value]];
      if (key === 'domain' && !p.website) return [[key, value]];
      if (key === (p.city ? 'city' : p.state ? 'state' : 'country') && location)
        return [['location', location]];
      return [];
    });
  }
  const same = (key: string, value: string) =>
    Object.hasOwn(profile, key) && profile[key]?.includes(value);
  const name = [p.firstName, p.lastName].filter(Boolean).join(' ');
  return all.filter(([key, value]) => {
    if (key === 'firstName' || key === 'lastName') return !same('name', name);
    if (key === 'city' || key === 'country')
      return !(
        same(`location_${key}`, value) ||
        profile.location?.some((loc) => loc.split(', ').includes(value))
      );
    if (key === 'email') {
      // A mask keeps only the first character and the domain, so two different
      // addresses can share one. Only a revealed address can be shown to match.
      if (value.includes('***@')) return true;
      const address = value.toLowerCase();
      return ![...(profile.emails ?? []), ...(profile.email ?? [])].some(
        (email) => email.toLowerCase() === address,
      );
    }
    if (links.has(key))
      return (
        !same(key, value) &&
        !profile.links?.some(
          (link) => link === value || (safeHref(value) && safeHref(link) === safeHref(value)),
        )
      );
    return !same(key, value);
  });
}

function Rows({
  fields,
  detail = false,
  revealControl,
}: {
  fields: Field[];
  detail?: boolean;
  revealControl?: ReactNode;
}) {
  return fields.map(([key, value]) => (
    <ProfileRow
      key={key}
      label={labels.get(key) ?? capitalize(key.replaceAll('_', ' '))}
      wide={links.has(key) || key === 'email' || value.includes('@')}
      detail={detail}
    >
      {links.has(key) ? <ProfileLink url={value} /> : <span>{formatted(key, value)}</span>}
      {key === 'email' && revealControl && <span className="ml-2">{revealControl}</span>}
    </ProfileRow>
  ));
}

function RecordDetail({
  record,
  fields,
  revealControl,
}: {
  record: Assertion;
  fields: Field[];
  revealControl: ReactNode;
}) {
  const { objectType, externalId, data, sourceUpdatedAt, fetchedAt } = record;
  const contact = objectType === 'contact';
  const p = data?.properties;
  const name = [p?.firstName, p?.lastName].filter(Boolean).join(' ') || p?.name || 'Contact';
  const portal = data?.hubspotPortalId;
  const href =
    portal && /^\d+$/.test(portal) && /^\d+$/.test(externalId ?? '')
      ? `https://app.hubspot.com/contacts/${portal}/record/${contact ? '0-1' : '0-2'}/${externalId}`
      : undefined;
  return (
    <article className="border-t border-rule pt-4 pb-1 [overflow-wrap:anywhere]">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={heading}>
          {contact ? (
            <>
              <Avatar name={name} size={26} />
              {name}
            </>
          ) : (
            <>
              <OrgsIcon />
              Associated company
            </>
          )}
        </h3>
        {href && (
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            className="text-cell text-accent-text hover:underline"
          >
            Open {objectType} <span aria-hidden="true">↗</span>
          </a>
        )}
      </header>
      <p className="mt-1 mb-2 text-cell text-muted">
        {capitalize(objectType)} {externalId}
        {sourceUpdatedAt && <> · Updated {date(sourceUpdatedAt)}</>}
        {data?.archived && ' · Archived at source'}
      </p>
      <Rows fields={fields} detail revealControl={revealControl} />
      <Sources label="Property names and sources">
        <p>Collected {date(fetchedAt)}</p>
        {fields.map(([key, value]) => {
          const source = data?.propertySources[key];
          return (
            <div key={key}>
              <strong className="font-medium text-ink">
                {labels.get(key) ?? capitalize(key.replaceAll('_', ' '))}
              </strong>{' '}
              · {source?.property ?? key}
              {formatted(key, value) !== value && <> · {value}</>}
              {source?.sourceType && <> · {source.sourceType}</>} ·{' '}
              {date(source?.updatedAt ?? sourceUpdatedAt ?? fetchedAt)}
            </div>
          );
        })}
        {Object.entries(data?.fieldStates ?? {})
          .filter(([, state]) => state.state !== 'VALUE')
          .map(([key, state]) => (
            <p key={key}>
              {state.property} · {state.state === 'CLEARED' ? 'Cleared' : 'Unavailable'}
              {state.propertyUpdatedAt && <> · {date(state.propertyUpdatedAt)}</>}
            </p>
          ))}
        {!!data?.companyIds.length && <p>Associated company IDs: {data.companyIds.join(', ')}</p>}
        {!!data?.missingProperties.length && (
          <p>Unavailable properties: {data.missingProperties.join(', ')}</p>
        )}
      </Sources>
    </article>
  );
}

export function MemberHubSpot({
  records,
  profile,
  revealControl,
  open,
  onLoad,
  sheet,
  setSheet,
  more,
  status,
  pending,
}: {
  records: Assertion[];
  profile: Profile;
  revealControl: ReactNode;
  open: boolean;
  onLoad: () => void;
  sheet: boolean;
  setSheet: (value: boolean) => void;
  more: boolean;
  status: ReactNode;
  pending: boolean;
}) {
  const groups = records
    .map((record) => ({ record, values: fields(record) }))
    .sort((a, b) => b.record.objectType.localeCompare(a.record.objectType));
  const count = groups.reduce((n, g) => n + g.values.length, 0);
  const total = `${count}${more ? '+' : ''}`;
  const plural = count !== 1 || more ? 'fields' : 'field';
  const collected = new Set(records.map((r) => date(r.fetchedAt)));
  const multiple = records.filter((r) => r.objectType === 'contact').length > 1;
  return (
    <div className={divider}>
      <header className="flex items-center justify-between gap-2">
        <h2 className={heading}>{icon}HubSpot</h2>
        {records.length > 0 && (
          <span className="text-cell text-muted">
            {total} {plural}
          </span>
        )}
      </header>
      {!open ? (
        <>
          <p className="my-2 text-cell text-muted">
            View this contact’s role, seniority and associated company details.
          </p>
          <Control className="w-full justify-center gap-2" onClick={onLoad}>
            Show HubSpot fields <ChevronDown />
          </Control>
        </>
      ) : (
        <>
          {groups.map(({ record, values }) => {
            const company = record.objectType === 'company';
            return (
              <article key={record.id} className={company ? divider : 'mt-1'}>
                {company ? (
                  <h3 className={`${heading} mb-3`}>
                    <OrgsIcon />
                    Associated company
                  </h3>
                ) : (
                  <p className="mb-2 text-cell text-muted">
                    Contact {multiple && record.externalId && `${record.externalId} `}
                    {record.sourceUpdatedAt
                      ? `updated ${date(record.sourceUpdatedAt)}`
                      : `collected ${date(record.fetchedAt)}`}
                  </p>
                )}
                {record.data?.archived && (
                  <p className="text-cell text-muted">Archived at source</p>
                )}
                <Rows fields={summary(record, values, profile)} />
              </article>
            );
          })}
          {!sheet && status}
          {(!!records.length || sheet) && (
            <button
              type="button"
              className="mt-3 flex w-full items-center justify-between border-t border-rule pt-3 text-nav text-accent-text hover:underline"
              onClick={() => setSheet(true)}
              aria-haspopup="dialog"
            >
              {more
                ? 'View HubSpot fields'
                : count === 1
                  ? 'View 1 HubSpot field'
                  : count === 0
                    ? 'View HubSpot details'
                    : `View all ${count} HubSpot fields`}
              <span className="-rotate-90 text-muted">
                <ChevronDown />
              </span>
            </button>
          )}
          {sheet &&
            createPortal(
              <Overlay
                side
                mobile="fullscreen"
                title="HubSpot fields"
                heading={
                  <div>
                    <h2 className={heading}>{icon}HubSpot fields</h2>
                    {!pending && !!records.length && (
                      <p className="mt-1 text-cell font-normal text-muted">
                        {total} {plural}
                        {collected.size === 1 && <> · Collected {[...collected][0]}</>}
                      </p>
                    )}
                  </div>
                }
                onClose={() => setSheet(false)}
              >
                {groups.map(({ record, values }) => (
                  <RecordDetail
                    key={record.id}
                    record={record}
                    fields={values}
                    revealControl={revealControl}
                  />
                ))}
                {!groups.some((g) => g.record.data?.properties.email) && revealControl}
                {status}
              </Overlay>,
              document.body,
            )}
        </>
      )}
    </div>
  );
}
