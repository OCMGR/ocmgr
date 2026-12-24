/**
 * Destinations, the records half: where this community is written
 * *into* (ADR 0031), and the row layout both halves of the list share.
 *
 * Event destinations deliver *messages*; a sink keeps *state* — a contact in a
 * CRM, a row in a warehouse. Both sit in one list on the Destinations screen,
 * and the three consequences of that difference stay visible:
 *
 * 1. **A sink is created switched off, and the button that turns it on is
 *    Verify.** Without the key property on the far side every delivery makes a
 *    new record instead of updating one, so "Not verified" is the status pill
 *    an unverified sink carries — in place of "Off", which is somebody's choice.
 * 2. **Three actions write into somebody else's database.** Verify creates a
 *    custom property, Test upserts one real person, Backfill walks the whole
 *    filtered community in. Each is behind a `Confirm` naming what lands over
 *    there, on the Merges screen's argument: a button beside the others is one
 *    somebody presses by muscle memory.
 * 3. **Keep skipped deliveries in history.** A later write can restore the
 *    sink's health without repairing a particular record. Keep that record's
 *    reason and delivery ID available for recovery.
 */
import { AnalyticsSinkConfig, isMemberWarehouse } from '@ocmgr/connector-catalogue/browser';
import { ORGANISATION_FIELDS } from '@ocmgr/core/organisation-filter';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type Connection,
  type Sink,
  type SinkMappingId,
  type SinkTopic,
  unwrap,
} from '../api/client.js';
import {
  closeSinkErasure,
  useBackfillSink,
  useConnections,
  useCreateSink,
  useDeleteSink,
  useHeldSinkErasures,
  useRequestedSinkErasures,
  useSendSinkTest,
  useSinkDeliveries,
  useSinks,
  useUpdateSink,
  useVerifySink,
  useWorkspaceSettings,
} from '../api/queries.js';
import { useSegments } from '../api/segments.js';
import { useConnector } from '../api/sources.js';
import { docsUrl } from '../lib/docs.js';
import { dayMonthYear } from '../lib/language.js';
import {
  type BuilderNode,
  filterIsReady,
  type SegmentFieldDescriptor,
  type SegmentFilter,
  toBuilderRoot,
  toFilter,
} from '../lib/segment-filter.js';
import { Confirm } from '../ui/Confirm.js';
import { inputClass } from '../ui/Field.js';
import { IntegrationIcon } from '../ui/IntegrationIcon.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx, Panel, SWITCH_KNOB, SWITCH_TRACK } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';
import { grouped } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { usePopover } from '../ui/usePopover.js';
import { AuthoriseForSinks } from './AuthoriseForSinks.js';
import { FilterBuilder, problemsOffTheRows } from './FilterBuilder.js';
import { HubspotConflictRecovery } from './HubspotConflictRecovery.js';
import { MemberMergeSettings, WarehouseSection } from './WarehouseMemberSettings.js';

const message = (err: unknown): string =>
  err instanceof Error ? err.message : 'That did not go through.';

// ---------------------------------------------------------------------------
// The row layout and menus both kinds of destination share
// ---------------------------------------------------------------------------

export type MenuAction = {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  docsHref?: string;
  /** A small label drawn above this item, to start a group. */
  heading?: string;
};

/**
 * A menu of actions, as opposed to `Menu`'s pick-one list: its rows are
 * `menuitem`s with no tick, because nothing in it is a current choice.
 * Arrow keys move between enabled actions; dismissal restores focus except
 * on an outside click. Tab leaves the menu for the trigger's neighbour.
 */
export function ActionMenu({
  label,
  ariaLabel,
  items,
  triggerClassName,
}: {
  label: ReactNode;
  ariaLabel?: string;
  items: MenuAction[];
  triggerClassName: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const position = usePopover(open, trigger, menu, () => setOpen(false), 'right', 'below', {
    anchorParent: true,
    viewport: 'phone',
  });
  useEffect(() => {
    if (open) menu.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus();
  }, [open]);
  return (
    <div className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
          }
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((o) => !o)}
        className={triggerClassName}
      >
        {label}
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            role="menu"
            onKeyDown={(e) => {
              if (e.key === 'Tab') {
                e.stopPropagation();
                // Let the browser's Tab move from the trigger to its neighbour.
                setOpen(false);
                trigger.current?.focus();
                return;
              }
              const items = Array.from(
                menu.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? [],
              );
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const step = e.key === 'ArrowDown' ? 1 : -1;
                items[(index + step + items.length) % items.length]?.focus();
              } else if (e.key === 'Home' || e.key === 'End') {
                e.preventDefault();
                items[e.key === 'Home' ? 0 : items.length - 1]?.focus();
              }
            }}
            style={{ ...position, '--popover-origin': 'top right' } as CSSProperties}
            className="popover-enter floating fixed z-40 max-md:overflow-y-auto flex min-w-[200px] flex-col rounded-panel bg-ground py-1"
          >
            {items.map((item) => {
              const button = (
                <button
                  type="button"
                  role="menuitem"
                  disabled={item.disabled && !item.title}
                  aria-disabled={item.disabled || undefined}
                  onClick={() => {
                    if (item.disabled) return;
                    setOpen(false);
                    trigger.current?.focus();
                    item.onSelect();
                  }}
                  className="px-3 py-1.5 text-left text-base text-ink hover:bg-wash disabled:cursor-not-allowed disabled:text-faint disabled:hover:bg-transparent"
                >
                  {item.label}
                </button>
              );
              return (
                <div key={item.label} className="flex flex-col">
                  {item.heading !== undefined && (
                    <p className="px-3 pt-2 pb-1 text-fine text-muted">{item.heading}</p>
                  )}
                  {item.title ? (
                    <Tooltip
                      content={item.title}
                      docsHref={
                        item.docsHref ?? docsUrl('events/destinations', 'when-delivery-is-off')
                      }
                      list={menu}
                    >
                      {button}
                    </Tooltip>
                  ) : (
                    button
                  )}
                </div>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** The `···` that holds a row's actions. */
export function RowMenu({ name, items }: { name: string; items: MenuAction[] }) {
  return (
    <ActionMenu
      label="···"
      ariaLabel={`Actions for ${name}`}
      items={items}
      triggerClassName="min-h-0! w-6 rounded-control py-0.5 text-center text-row text-muted hover:bg-wash hover:text-ink"
    />
  );
}

/**
 * A delivery that is failing, in the danger colour: the last-delivery words
 * and the Failing dot. Both files of this screen spend it through here, so
 * the colour rule's allowlist names one file.
 */
export const toneText = (tone: 'muted' | 'danger'): string =>
  tone === 'danger' ? 'text-danger' : 'text-muted';

export type RowStatus = 'active' | 'failing' | 'off' | 'unverified' | 'archived';

const STATUS: Record<RowStatus, { label: string; dot: string }> = {
  active: { label: 'Active', dot: 'bg-healthy' },
  failing: { label: 'Failing', dot: 'bg-danger' },
  off: { label: 'Off', dot: 'bg-faint' },
  unverified: { label: 'Not verified', dot: 'bg-faint' },
  archived: { label: 'Archived', dot: 'bg-faint' },
};

export function StatusPill({ status }: { status: RowStatus }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-pill border border-rule px-2 py-0.5 text-fine text-ink">
      <span
        aria-hidden="true"
        className={cx('size-1.5 shrink-0 rounded-[3px]', STATUS[status].dot)}
      />
      {STATUS[status].label}
    </span>
  );
}

const glyph = (children: ReactNode) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.3"
    strokeLinecap="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);
export const WebhookIcon = () =>
  glyph(
    <path d="M6.5 9.5a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-.6.6M9.5 6.5a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l.6-.6" />,
  );
export const CrmIcon = () =>
  glyph(
    <>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <circle cx="6" cy="7.2" r="1.5" />
      <path d="M3.8 11c.4-1.1 1.2-1.6 2.2-1.6s1.8.5 2.2 1.6M10 6.5h2M10 9h2" />
    </>,
  );
export const WarehouseIcon = () =>
  glyph(
    <>
      <ellipse cx="8" cy="4" rx="5" ry="1.8" />
      <path d="M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8" />
    </>,
  );

export function IconTile({ children }: { children: ReactNode }) {
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-control bg-wash text-ink">
      {children}
    </span>
  );
}

/**
 * One destination of either kind: icon, name, a mono line saying what it
 * carries, the last delivery, a status pill and a `···`.
 *
 * The name is the row's link, stretched over the row with a pseudo-element so
 * the whole row opens the detail while the menu button stays a real button —
 * a `<button>` inside an `<a>` is not valid markup.
 */
export function DestinationListRow({
  icon,
  name,
  destination,
  sub,
  detail,
  last,
  lastTone = 'muted',
  status,
  menu,
  children,
}: {
  icon: ReactNode;
  name: string;
  /** The `destination` search value that opens this row's detail view. */
  destination: string;
  sub: string;
  detail?: ReactNode;
  last: string;
  lastTone?: 'muted' | 'danger';
  status: RowStatus;
  menu?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="relative flex items-center gap-3.5 border-b border-rule px-4 py-3.5 last:border-b-0 hover:bg-panel">
      <IconTile>{icon}</IconTile>
      <div className="flex min-w-0 grow flex-col gap-0.5">
        <Link
          to="/destinations"
          search={{ destination }}
          className="truncate text-row leading-5 font-semibold text-ink after:absolute after:inset-0 after:content-['']"
        >
          {name}
        </Link>
        <span className="truncate font-mono text-fine text-muted">{sub}</span>
        {detail}
      </div>
      <span
        className={cx(
          'hidden w-[150px] shrink-0 text-right text-cell sm:block',
          toneText(lastTone),
        )}
      >
        {last}
      </span>
      <span className="flex w-[100px] shrink-0 justify-end">
        <StatusPill status={status} />
      </span>
      <span className="flex w-6 shrink-0 justify-center">{menu}</span>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sinks
// ---------------------------------------------------------------------------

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
const MAPPINGS: Record<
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

/**
 * A mapping has one key, one renderer and one set of actions, so its subject
 * and mapping determine the available topics.
 * `organisation.dissolved` is the one with no member twin: a company that
 * stopped being derived, whose far record has to stop claiming a community
 * that is not there.
 */
const MEMBER_TOPICS: { id: SinkTopic; label: string }[] = [
  { id: 'member.created', label: 'somebody new' },
  { id: 'member.updated', label: 'a changed record' },
  { id: 'member.merged', label: 'a merge' },
  { id: 'member.split', label: 'a split' },
  { id: 'member.redacted', label: 'an erasure' },
];

const ORGANISATION_TOPICS: { id: SinkTopic; label: string }[] = [
  { id: 'organisation.created', label: 'a new organization' },
  { id: 'organisation.updated', label: 'a changed organization' },
  { id: 'organisation.dissolved', label: 'one that stopped being derived' },
];

const ANALYTICS_TOPICS: { id: SinkTopic; label: string }[] = [
  ...MEMBER_TOPICS.filter((t) => t.id !== 'member.split'),
  ...ORGANISATION_TOPICS,
  { id: 'activity.created', label: 'new activity' },
  { id: 'segment.member_entered', label: 'segment entry' },
  { id: 'segment.member_left', label: 'segment departure' },
];
const topicsFor = (subject: 'member' | 'organisation' | 'activity', mapping?: string) =>
  mapping?.endsWith('-activities')
    ? ANALYTICS_TOPICS.filter((t) => ['activity.created', 'member.redacted'].includes(t.id))
    : subject === 'activity'
      ? ANALYTICS_TOPICS
      : subject === 'organisation'
        ? ORGANISATION_TOPICS
        : MEMBER_TOPICS;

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

const mappingLabel = (id: string): string => MAPPINGS[id as SinkMappingId]?.label ?? id;
const mappingSubject = (id: string): 'member' | 'organisation' | 'activity' =>
  MAPPINGS[id as SinkMappingId]?.subject ?? 'member';
/** "Snowflake" for `snowflake-organisations`: the subject has its own slot. */
export const vendorOf = (id: string): string =>
  mappingLabel(id).replace(/ (organizations|organisations|companies|accounts|activities)$/, '');
const mappingsIn = (family: SinkFamily) =>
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

/** A connection that has stopped: every write through it is held until somebody reconnects. */
const stoppedConnection = (connection: Connection | undefined) =>
  connection?.status === 'needs_reauth' || connection?.status === 'disconnected';

/**
 * The connection a sink writes through, by id. A write-only connection has no
 * row under Sources, so its sink is where somebody learns it has stopped.
 */
function useSinkConnection(sink: Sink): Connection | undefined {
  const connections = useConnections();
  return connections.data?.connections.find((c) => c.id === sink.connectionId);
}

/**
 * An audience this form cannot draw, standing in the segment picker.
 *
 * A sink's `filter` is a segment id *or* a saved-filter tree (ADR 0025), and
 * only the first has a control here. The tree still has to be representable,
 * because `update_sink` replaces the audience whole: a picker that reads back
 * as "everybody in the community" would turn a rename into a sink aimed at the
 * whole community, and the next backfill writes every one of them into
 * somebody's CRM. So it is an option of its own, it is what the form starts on,
 * and choosing it sends nothing about the audience at all.
 */
const SAVED_FILTER = '\0saved-filter';

/** What a sink is about, in the three shapes `filter` comes in. */
const audienceOf = (sink: Sink): string =>
  sink.filter.segmentId !== undefined
    ? 'one segment'
    : sink.filter.filter !== undefined
      ? 'a saved filter'
      : sink.subject === 'organisation'
        ? 'every organization'
        : 'the whole community';

/**
 * The mono line: "CRM sync · HubSpot · people · one segment". What a sink writes
 * is on the row rather than behind a click: "Champions → HubSpot" and
 * "Accounts → HubSpot" are the same mapping family and the same
 * connection, and telling them apart by their names is telling them apart by
 * whatever somebody typed.
 */
const sinkSubLine = (sink: Sink): string =>
  [
    FAMILY_LABEL[sink.kind],
    vendorOf(sink.mapping),
    sink.subject === 'organisation'
      ? 'organizations'
      : sink.subject === 'activity'
        ? 'activity'
        : 'people',
    audienceOf(sink),
  ].join(' · ');

/** The field style every Settings form uses; written inline, as they all are. */
const field =
  'rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent';

/**
 * What one sink's row says about its deliveries.
 *
 * The deliveries read is per sink and deliberately so: "this sink has written
 * nothing for a fortnight" is the question somebody has about *one* sink, and a
 * single workspace-wide count would answer it for none of them. Three reads,
 * by status, because the newest 25 of every state let a backfill's queued rows
 * hide every write and cap the skipped count.
 */
function useSinkSummary(sink: Sink) {
  const connection = useSinkConnection(sink);
  const stopped = stoppedConnection(connection);
  const deliveries = useSinkDeliveries(sink.id);
  const wrote = useSinkDeliveries(sink.id, 'sent');
  const sent = wrote.data?.deliveries[0];
  // The stats cover every successful write, including an older job retried
  // after newer jobs. The individual delivery can refresh before the stats.
  const latest = sink.deliveryStats?.lastDeliveredAt;
  const lastSentAt =
    latest && (!sent?.sentAt || Date.parse(latest) > Date.parse(sent.sentAt))
      ? latest
      : sent?.sentAt;
  // With since, the API orders by update time so a late refusal is visible
  // even if that delivery was queued much earlier. History stays unfiltered.
  const refused = useSinkDeliveries(sink.id, 'skipped', 1, lastSentAt);
  const attempted = (deliveries.data?.total ?? 0) > 0;
  const skipped = refused.data?.deliveries[0];
  const skippedAt = skipped?.updatedAt ?? skipped?.createdAt;
  const skippedCount =
    skippedAt && lastSentAt && Date.parse(skippedAt) < Date.parse(lastSentAt)
      ? 0
      : (refused.data?.total ?? 0);
  const verified = sink.verifiedAt != null;
  const failing = skippedCount > 0 || sink.lastError !== undefined || stopped;

  const status: RowStatus = sink.archivedAt
    ? 'archived'
    : !verified
      ? 'unverified'
      : !sink.enabled
        ? 'off'
        : failing
          ? 'failing'
          : 'active';
  /*
   * Use "on" before the date, with or without a company name: "Last wrote
   * Acme on 14 Sep 2026". Without it, the name and date read as one phrase,
   * suggesting a company called "Acme 14 Sep 2026".
   */
  const lastWrote =
    lastSentAt !== undefined
      ? `Last wrote ${
          sent?.sentAt === lastSentAt && sent.organisationName ? `${sent.organisationName} ` : ''
        }on ${dayMonthYear(lastSentAt)}`
      : undefined;
  const last =
    skippedCount > 0
      ? `${grouped(skippedCount)} skipped`
      : (lastWrote ??
        (wrote.data !== undefined && attempted ? 'Nothing written yet' : 'Never sent'));

  const reason = skippedCount > 0 ? skipped?.lastError : undefined;
  const failure = sink.lastError !== reason ? sink.lastError : undefined;
  /*
   * The vendor's own words, on the row: "why is the warehouse empty?" is
   * answered by that sentence and by nothing else on the screen. When the
   * skipped count has the last-delivery slot, the last write moves here so
   * neither fact is behind a click.
   */
  const detail = stopped ? (
    <span className="truncate text-fine text-danger">
      Reconnect {connection?.name ?? 'its connection'}: writes are held until you do.
    </span>
  ) : reason !== undefined || failure !== undefined ? (
    <span className="truncate text-fine text-danger">
      {reason !== undefined && (
        <>
          Refused: <span>{reason}</span>
        </>
      )}
      {reason !== undefined && failure !== undefined && ' · '}
      {failure !== undefined && (
        <>
          Last failure: <span>{failure}</span>
        </>
      )}
      {skippedCount > 0 && lastWrote !== undefined && (
        <span className="text-muted"> · {lastWrote}</span>
      )}
    </span>
  ) : skippedCount > 0 && lastWrote !== undefined ? (
    <span className="truncate text-fine text-muted">{lastWrote}</span>
  ) : undefined;

  return {
    status,
    last,
    failureReason:
      [stopped ? 'Connection needs reconnecting' : undefined, reason, failure]
        .filter(Boolean)
        .join(' · ') || undefined,
    lastTone: (skippedCount > 0 ? 'danger' : 'muted') as 'muted' | 'danger',
    lastWrote,
    detail,
  };
}

/**
 * The far-side actions, each behind its confirmation, for the row's `···` and
 * the detail view's buttons alike.
 */
function useSinkActions(sink: Sink, onArchived?: () => void) {
  const verify = useVerifySink();
  const backfill = useBackfillSink();
  const remove = useDeleteSink();
  const update = useUpdateSink();
  const toast = useToast();
  const [confirming, setConfirming] = useState<'verify' | 'backfill' | 'archive' | 'enable' | null>(
    null,
  );
  const backfillPreview = useQuery({
    queryKey: ['sink-backfill-preview', sink.id, sink.updatedAt],
    enabled: confirming === 'backfill',
    staleTime: 0,
    queryFn: async () =>
      unwrap(
        await api.POST('/v1/sinks/{id}/backfill', {
          params: { path: { id: sink.id } },
          body: { preview: true },
        }),
      ),
  });
  const verified = sink.verifiedAt != null;
  const subject = sink.subject === 'organisation' ? 'organisation' : 'member';

  const markingMerges = sink.kind === 'warehouse' && sink.config?.mark_merges === true;
  const backfillBlocked = !verified
    ? 'Verify it first'
    : !sink.enabled
      ? 'Switch it on first'
      : undefined;
  const actions: MenuAction[] = [
    {
      label: verify.isPending ? 'Verifying…' : 'Verify',
      disabled: verify.isPending,
      onSelect: () => setConfirming('verify'),
    },
    {
      label: backfill.isPending ? 'Starting…' : 'Backfill',
      disabled: backfillBlocked !== undefined || backfill.isPending,
      ...(backfillBlocked ? { title: backfillBlocked } : {}),
      onSelect: () => setConfirming('backfill'),
    },
    {
      label: sink.enabled ? 'Switch off' : 'Switch on',
      disabled: (!verified && !sink.enabled) || update.isPending,
      onSelect: () =>
        sink.enabled
          ? update.mutate(
              { id: sink.id, enabled: !sink.enabled },
              {
                onError: (err) => toast({ message: message(err), tone: 'error' }),
                onSuccess: () =>
                  toast({
                    message: sink.enabled ? 'Switched off.' : 'Switched on.',
                    detail: sink.enabled
                      ? 'What it has already written stays where it is.'
                      : 'Changes from now on are written as they happen.',
                  }),
              },
            )
          : setConfirming('enable'),
    },
    { label: 'Archive', onSelect: () => setConfirming('archive') },
  ];

  const dialogs = (
    <>
      {confirming === 'enable' && (
        <Confirm
          title={`Start writing to ${sink.name}?`}
          action="Switch on"
          busy={update.isPending}
          onClose={() => setConfirming(null)}
          onConfirm={() =>
            update.mutate(
              { id: sink.id, enabled: true },
              {
                onSuccess: () => setConfirming(null),
                onError: (err) => toast({ message: message(err), tone: 'error' }),
              },
            )
          }
        >
          Every change to the {subject === 'organisation' ? 'organizations' : 'people'} in its
          audience is written as it happens.
        </Confirm>
      )}
      {confirming === 'verify' && (
        <Confirm
          title={`Verify ${sink.name}?`}
          action="Verify"
          busy={verify.isPending}
          onClose={() => setConfirming(null)}
          onConfirm={() => {
            setConfirming(null);
            verify.mutate(sink.id, {
              onError: (err) => toast({ message: message(err), tone: 'error' }),
              onSuccess: (result) =>
                toast({
                  message: result.ok ? 'Verified.' : 'Not verified.',
                  detail: result.ok ? result.message : (result.details.hint ?? result.message),
                  ...(result.ok ? {} : { tone: 'error' as const }),
                }),
            });
          }}
        >
          {sink.kind === 'analytics' ? (
            <>
              Checks both project keys against the privacy status endpoint for today. No user is
              created and no deletion is requested.
            </>
          ) : sink.mapping === 'bigquery' ? (
            <>
              Checks the BigQuery schema and creates the table if it is missing. Existing tables
              stay unchanged.{' '}
              {markingMerges && (
                <>
                  The table needs a nullable <code>BOOL</code> column named <code>merged</code>.
                </>
              )}
            </>
          ) : sink.mapping === 's3' ? (
            <>
              Checks the S3 configuration without writing a file. Send a test record to check write
              access.
            </>
          ) : sink.mapping === 'postgres' && !markingMerges ? (
            <>
              Checks the PostgreSQL configuration. Send a test record to check the table and write
              access.
            </>
          ) : sink.mapping === 'postgres' ||
            sink.mapping === 'snowflake' ||
            sink.mapping === 'snowflake-organisations' ? (
            <>
              Checks the target columns and read access without changing the table. Send a test
              record afterward to check writing.
            </>
          ) : sink.mapping === 'salesforce' || sink.mapping === 'salesforce-accounts' ? (
            <>
              Checks the unique External ID and every mapped field without changing Salesforce.
              Create any missing custom fields in Salesforce, then verify again. No records are
              sent.
            </>
          ) : (
            <>
              This asks {mappingLabel(sink.mapping)} whether it holds Datum’s{' '}
              {subject === 'organisation' ? 'organization' : 'member'} id, and creates that property
              if it does not — a change to the schema of your own {mappingLabel(sink.mapping)}{' '}
              account. No people are sent. If the account will not allow it, you get back the step
              to do by hand.
            </>
          )}
        </Confirm>
      )}

      {confirming === 'backfill' && (
        <Confirm
          title={`Backfill ${sink.name}?`}
          action="Start the backfill"
          busy={backfill.isPending || backfillPreview.isPending || !backfillPreview.data?.preview}
          onClose={() => setConfirming(null)}
          onConfirm={() => {
            setConfirming(null);
            backfill.mutate(sink.id, {
              onError: (err) => toast({ message: message(err), tone: 'error' }),
              onSuccess: (result) =>
                toast(
                  result.queued
                    ? {
                        message: 'Walking.',
                        detail:
                          sink.kind === 'warehouse' && sink.subject === 'activity'
                            ? 'One hundred activity rows a page; the row shows what has landed.'
                            : 'Five hundred records a page; the row shows what has landed.',
                      }
                    : {
                        message: 'Nothing is walking it.',
                        detail:
                          'The place was saved, but no worker is running the pieces queue. Start one and press this again.',
                        tone: 'error' as const,
                      },
                ),
            });
          }}
        >
          {backfillPreview.error
            ? `Preview failed: ${message(backfillPreview.error)}`
            : backfillPreview.data?.preview
              ? sink.kind === 'warehouse' && sink.subject === 'activity'
                ? `This will send ${backfillPreview.data.preview.events} activity rows. `
                : sink.subject === 'organisation'
                  ? `This will send ${backfillPreview.data.preview.groups} organizations. `
                  : markingMerges
                    ? `This will send ${backfillPreview.data.preview.users} member rows, including old IDs that still need a merge marker. `
                    : sink.kind !== 'analytics'
                      ? `This will send ${backfillPreview.data.preview.users} people. `
                      : `This will send ${backfillPreview.data.preview.users} users and ${backfillPreview.data.preview.events} events (${backfillPreview.data.preview.groups} groups). `
              : 'Counting users, events and groups… '}
          {markingMerges ? (
            <>
              Current profiles follow the audience you selected. Old IDs previously sent by this
              sink can receive a blank marker even outside that audience. If a backfill is in
              progress, let it finish and run Backfill again to cover earlier IDs.
            </>
          ) : (
            <>
              Every{' '}
              {sink.subject === 'activity'
                ? 'activity by a person'
                : subject === 'organisation'
                  ? 'organization'
                  : 'person'}{' '}
              {sink.filter.segmentId !== undefined
                ? 'in this sink’s segment'
                : sink.filter.filter !== undefined
                  ? 'this sink’s filter selects'
                  : subject === 'organisation'
                    ? 'this community works at'
                    : 'in the community'}{' '}
              is written into {mappingLabel(sink.mapping)},{' '}
              {sink.kind === 'warehouse' && sink.subject === 'activity'
                ? 'one hundred'
                : 'five hundred'}{' '}
              at a time. If this sink has no filter, that is a record over there for every one of
              them. It resumes where it stopped and running it twice writes nothing new.
            </>
          )}
        </Confirm>
      )}

      {confirming === 'archive' && (
        <Confirm
          title={`Archive ${sink.name}?`}
          action="Archive"
          subject={{
            icon: <SourceIcon decorative kind={sinkSourceKind(sink.mapping)} size={18} />,
            label: 'Sink',
            detail: mappingLabel(sink.mapping),
          }}
          busy={remove.isPending}
          onClose={() => setConfirming(null)}
          onConfirm={() => {
            setConfirming(null);
            remove.mutate(sink.id, {
              onError: (err) => toast({ message: message(err), tone: 'error' }),
              onSuccess: () => {
                toast({
                  message: 'Archived.',
                  detail: 'The record of what it wrote, and where, stays.',
                });
                onArchived?.();
              },
            });
          }}
        >
          This sink stops syncing permanently.
          <br />
          Existing {vendorOf(sink.mapping)} records stay. Erasure requests are still sent.
        </Confirm>
      )}
    </>
  );

  return { actions: sink.archivedAt ? [] : actions, dialogs };
}

/** One sink in the Destinations list. */
export function SinkRow({ sink, isOwner }: { sink: Sink; isOwner: boolean }) {
  const { actions, dialogs } = useSinkActions(sink);
  const summary = useSinkSummary(sink);
  const navigate = useNavigate();
  const open = () =>
    void navigate({
      to: '/destinations',
      search: { destination: sinkDestination(sink.id) },
    });
  const toggle = actions.find((a) => a.label === 'Switch on' || a.label === 'Switch off');
  return (
    <DeliveryCard
      name={sink.name}
      status={summary.status}
      sourceKind={sinkSourceKind(sink.mapping)}
      kind={`Sink · ${sink.subject === 'organisation' ? 'organizations' : sink.subject === 'activity' ? 'activity' : 'members'}`}
      destination={sinkDestination(sink.id)}
      topics={sink.topics}
      stats={sink.deliveryStats}
      failureReason={summary.failureReason}
      enabled={sink.enabled}
      disabled={!!sink.archivedAt || !isOwner || toggle?.disabled === true}
      disabledReason={
        sink.archivedAt
          ? 'Archived. Delivery history remains available.'
          : !isOwner
            ? 'Only a workspace owner can change destinations.'
            : !sink.verifiedAt
              ? 'Verify this sink before switching it on, so records are matched on our key property.'
              : undefined
      }
      onToggle={() => toggle?.onSelect()}
      menu={
        isOwner ? (
          <RowMenu
            name={sink.name}
            items={[
              ...actions,
              ...(!sink.archivedAt ? [{ label: 'Edit', onSelect: open }] : []),
              {
                label: 'View history',
                onSelect: () => void navigate({ to: '/outbox', search: { destination: sink.id } }),
              },
            ]}
          />
        ) : undefined
      }
    >
      {!sink.deliveryStats && (
        <>
          <span className="text-fine text-muted">{summary.last}</span>
          {summary.detail}
        </>
      )}
      {sink.deliveryStats && sink.lastError && (
        <Tooltip
          content={sink.lastError}
          docsHref={docsUrl('sinks/crm-and-warehouse', 'skipped-versus-failed-deliveries')}
        >
          <span className="text-fine text-danger">Last failure</span>
        </Tooltip>
      )}
      {dialogs}
    </DeliveryCard>
  );
}

const ERASURE_PAGE_SIZE = 10;

/** A delivered privacy request is not a completed erasure. */
function RequestedAnalyticsErasures({ sinkId }: { sinkId: string }) {
  const [offset, setOffset] = useState(0);
  const page = useRequestedSinkErasures(sinkId, offset, ERASURE_PAGE_SIZE);
  // Most analytics sinks have no requests: show nothing until the first page arrives.
  if (page.isPending) return null;
  if (page.isError)
    return (
      <div role="alert">
        Could not load erasure requests.{' '}
        <Control onClick={() => void page.refetch()}>Try again</Control>
      </div>
    );
  const { deliveries, total } = page.data;
  if (total === 0) return null;
  return (
    <section aria-label="Requested erasures" className="flex flex-col gap-2 text-base">
      <h3 className="text-section font-semibold">Erasure requested</h3>
      <p className="text-fine text-muted">
        Status reflects the vendor’s response at request time. Check with the vendor to confirm
        completed erasure.
      </p>
      <ul className="flex flex-col gap-2">
        {deliveries.map(({ id, memberId, sentAt, vendorStatus, days, references, counts }) => (
          <li key={id} className="break-words text-fine">
            <span className="font-mono">{memberId}</span> · {vendorStatus.replaceAll('_', ' ')}
            {sentAt && (
              <div>
                Sent <time dateTime={sentAt}>{dayMonthYear(sentAt)}</time>
              </div>
            )}
            {days.length > 0 && <div>Scheduled for {days.join(', ')}</div>}
            {!!references?.length && <div>Vendor references {references.join(', ')}</div>}
            {counts &&
              Object.entries(counts).map(([key, value]) => (
                <div key={key}>
                  {value} {key.replaceAll('_', ' ')}
                </div>
              ))}
          </li>
        ))}
      </ul>
      {(offset > 0 || total > ERASURE_PAGE_SIZE) && (
        <nav aria-label="Erasure request pages" className="flex items-center gap-2">
          <Control disabled={offset === 0} onClick={() => setOffset(offset - ERASURE_PAGE_SIZE)}>
            Previous
          </Control>
          <span className="text-fine">
            {deliveries.length
              ? `${offset + 1}–${offset + deliveries.length} of ${total}`
              : 'No more requests'}
          </span>
          <Control
            disabled={offset + ERASURE_PAGE_SIZE >= total}
            onClick={() => setOffset(offset + ERASURE_PAGE_SIZE)}
          >
            Next
          </Control>
        </nav>
      )}
    </section>
  );
}

/** Erasures a vendor refused or a reconnect holds: only an owner can give up on one. */
function HeldErasures({ sinkId, isOwner }: { sinkId: string; isOwner: boolean }) {
  const held = useHeldSinkErasures(sinkId).data;
  const [closing, setClosing] = useState<string>();
  const [action, setAction] = useState<'close' | 'confirm_vendor_deletion'>('close');
  if (!held || held.total === 0) return null;
  return (
    <section aria-label="Held erasures" className="flex flex-col gap-2 text-base">
      <h3 className="text-section font-semibold">Held erasures</h3>
      <p className="text-fine text-muted">
        These erasures wait for admin confirmation, vendor repair or a reconnect. Email and
        custom-field analytics keys need confirmation because deletion includes product data.
      </p>
      <ul className="flex flex-col gap-2">
        {held.deliveries.map((delivery) => (
          <li key={delivery.id} className="border-b border-rule pb-2 text-fine">
            <p className="font-mono break-all">{delivery.id}</p>
            {delivery.lastError && <p className="mt-1 text-muted">{delivery.lastError}</p>}
            {delivery.hint && <p className="mt-1 text-ink">{delivery.hint}</p>}
            {delivery.deletion?.confirmation && (
              <p className="mt-1 break-all">
                User IDs: {(delivery.deletion.confirmation.userIds ?? []).join(', ')}
              </p>
            )}
            {isOwner && (
              <div className="flex gap-2">
                {delivery.lastError === 'awaiting_admin_confirmation' && (
                  <Control
                    className="mt-1"
                    onClick={() => {
                      setAction('confirm_vendor_deletion');
                      setClosing(delivery.id);
                    }}
                  >
                    Confirm vendor deletion…
                  </Control>
                )}
                <Control
                  className="mt-1"
                  onClick={() => {
                    setAction('close');
                    setClosing(delivery.id);
                  }}
                >
                  Close erasure…
                </Control>
              </div>
            )}
          </li>
        ))}
      </ul>
      {closing !== undefined && (
        <CloseErasure
          key={`${closing}:${action}`}
          action={action}
          sinkId={sinkId}
          deliveryId={closing}
          onClose={() => setClosing(undefined)}
        />
      )}
    </section>
  );
}

function CloseErasure({
  action,
  sinkId,
  deliveryId,
  onClose,
}: {
  action: 'close' | 'confirm_vendor_deletion';
  sinkId: string;
  deliveryId: string;
  onClose: () => void;
}) {
  const cache = useQueryClient();
  const [reason, setReason] = useState('');
  const preview = useQuery({
    queryKey: ['close-sink-erasure-preview', deliveryId, action],
    gcTime: 0,
    staleTime: 0,
    retry: false,
    queryFn: () => closeSinkErasure(deliveryId, undefined, action),
  });
  const close = useMutation({
    mutationFn: () => closeSinkErasure(deliveryId, reason.trim(), action),
    onSuccess: async () => {
      await cache.invalidateQueries({ queryKey: ['sink-deliveries', sinkId] });
      onClose();
    },
  });
  return (
    <Overlay
      title={action === 'close' ? 'Close this erasure?' : 'Confirm vendor deletion?'}
      onClose={() => {
        if (!close.isPending) onClose();
      }}
      width="max-w-[560px]"
    >
      <div className="flex flex-col gap-4">
        {preview.isPending && <p role="status">Checking this delivery…</p>}
        {preview.error && <p role="alert">{preview.error.message}</p>}
        {preview.data && <p className="text-base">{preview.data.warning}</p>}
        {preview.data?.delivery.deletion?.confirmation && (
          <p className="text-base break-all">
            User IDs: {(preview.data.delivery.deletion.confirmation.userIds ?? []).join(', ')}
          </p>
        )}
        <label className="flex flex-col gap-1 text-base">
          Request or ticket reference (no personal details)
          <input
            value={reason}
            maxLength={500}
            disabled={close.isPending}
            onChange={(event) => setReason(event.target.value)}
            className="rounded-control border border-input-rule bg-ground px-3 py-2"
          />
        </label>
        {close.error && <p role="alert">{close.error.message}</p>}
        <div className="flex justify-end gap-2">
          <Control variant="ghost" disabled={close.isPending} onClick={onClose}>
            Cancel
          </Control>
          <Control
            variant="solid"
            disabled={!preview.data || !reason.trim() || close.isPending}
            onClick={() => close.mutate()}
          >
            {close.isPending
              ? 'Saving…'
              : action === 'close'
                ? 'Close without erasing'
                : 'Confirm vendor deletion'}
          </Control>
        </div>
      </div>
    </Overlay>
  );
}

/** The shared destination card uses one scale for successful and failed daily deliveries. */
export function DeliveryCard({
  sourceKind,
  name,
  kind,
  destination,
  topics,
  stats,
  failureReason,
  enabled,
  disabled,
  disabledReason,
  onToggle,
  menu,
  subtitle,
  status,
  last,
  children,
}: {
  sourceKind?: string;
  name: string;
  /** A second line under the name, such as a webhook's full address. */
  subtitle?: string | undefined;
  /** The health pill the destination's own page shows. */
  status?: RowStatus | undefined;
  /** The words beside the pill: "Awaiting events", "Delivering", a failure. */
  last?: { text: string; tone: 'muted' | 'danger' } | undefined;
  kind: string;
  destination: string;
  topics: string[];
  stats?: Sink['deliveryStats'] | null | undefined;
  failureReason?: string | undefined;
  enabled: boolean;
  disabled: boolean;
  disabledReason?: string | undefined;
  onToggle: () => void;
  menu?: ReactNode;
  children?: ReactNode;
}) {
  const max = Math.max(1, ...(stats?.days.map((d) => d.delivered + d.failed) ?? []));
  const visible = topics.includes('*') ? ['All topics'] : topics.slice(0, 3);
  const rest = topics.slice(3);
  const prefix = rest[0]?.split('.')[0];
  const overflow =
    prefix && rest.every((t) => t.startsWith(`${prefix}.`)) ? `${prefix}.*` : 'topics';
  return (
    <div className="relative flex min-w-0 flex-col gap-2.5 px-4 py-3.5 xl:grid xl:grid-cols-[minmax(180px,1fr)_minmax(150px,0.7fr)_90px_minmax(168px,0.7fr)_84px] xl:items-center xl:gap-x-5">
      <div className="flex items-start justify-between gap-3 xl:contents">
        <div className="min-w-0 md:relative md:pl-10 xl:col-start-1 xl:row-start-1">
          {sourceKind && (
            <span className="absolute left-0 top-1/2 hidden -translate-y-1/2 md:block">
              <IntegrationIcon kind={sourceKind} size={26} />
            </span>
          )}
          <span className="block text-fine text-muted first-letter:uppercase">{kind}</span>
          <Link
            to="/destinations"
            search={{ destination }}
            className={cx(
              'block truncate text-row font-medium hover:underline',
              kind === 'webhook' && subtitle === undefined && 'font-mono text-cell font-normal',
            )}
            title={name}
          >
            {name}
          </Link>
          {subtitle !== undefined && (
            <span className="block truncate font-mono text-fine text-muted" title={subtitle}>
              {subtitle}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 xl:col-start-5 xl:row-start-1 xl:justify-end">
          <Tooltip
            content={
              disabledReason ??
              (disabled
                ? 'Only a workspace owner can change destinations.'
                : enabled
                  ? 'Stop sending to this destination.'
                  : 'Start sending to this destination.')
            }
            docsHref={docsUrl(
              kind.startsWith('Sink') ? 'sinks/crm-and-warehouse' : 'events/destinations',
              kind.startsWith('Sink') ? 'switching-a-sink-on' : 'when-delivery-is-off',
            )}
            disabledReason={disabled}
          >
            <button
              type="button"
              role="switch"
              aria-label={`Enabled ${name}`}
              aria-checked={enabled}
              disabled={disabled}
              onClick={onToggle}
              className={SWITCH_TRACK(enabled)}
            >
              <span className={SWITCH_KNOB} />
            </button>
          </Tooltip>
          {menu}
        </div>
      </div>
      {status !== undefined && (
        <div className="flex min-w-0 items-center gap-2 xl:col-start-2 xl:row-start-1 xl:items-start xl:flex-col xl:gap-1">
          <StatusPill status={status} />
          {last !== undefined && (
            <span
              className={cx('max-w-full truncate text-fine', toneText(last.tone))}
              title={last.text}
            >
              {last.text}
            </span>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-1.5 xl:col-span-full xl:pl-10 empty:hidden">
        {visible.map((topic) => (
          <span key={topic} className="rounded-chip bg-wash px-1.5 py-0.5 font-mono text-cap">
            {topic}
          </span>
        ))}
        {rest.length > 0 && !topics.includes('*') && (
          <Tooltip content={rest.join(', ')}>
            <span className="rounded-chip bg-wash px-1.5 py-0.5 font-mono text-cap">
              +{rest.length} {overflow}
            </span>
          </Tooltip>
        )}
      </div>
      {stats && (
        <>
          {/* One bar a day, failures stacked on what was delivered, on one
              scale. Highlight the most recent day. */}
          <div
            role="img"
            aria-label={`Delivered and failed, last ${stats.windowDays} days: ${stats.days.map((d) => `${d.date}: ${d.delivered} delivered, ${d.failed} failed`).join('; ')}`}
            className="flex h-7 items-end gap-1 xl:col-start-3 xl:row-start-1"
          >
            {stats.days.map((day, index) => (
              <span key={day.date} className="flex h-full grow flex-col justify-end">
                {day.delivered + day.failed === 0 ? (
                  <span className="h-0.5 rounded-[2px] bg-rule" />
                ) : (
                  <>
                    {day.failed > 0 && (
                      <span
                        className="min-h-0.5 rounded-t-[2px] bg-danger"
                        style={{ height: `${(day.failed / max) * 100}%` }}
                      />
                    )}
                    {day.delivered > 0 && (
                      <span
                        className={cx(
                          'min-h-0.5',
                          day.failed === 0 && 'rounded-t-[2px]',
                          index === stats.days.length - 1 ? 'bg-accent' : 'bg-accent-tint',
                        )}
                        style={{ height: `${(day.delivered / max) * 100}%` }}
                      />
                    )}
                  </>
                )}
              </span>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-base text-muted xl:col-start-4 xl:row-start-1">
            <span>
              <span
                aria-hidden="true"
                className="mr-1.5 inline-block size-2 rounded-[2px] bg-accent-tint"
              />
              {grouped(stats.counts.delivered)} delivered
            </span>
            <span className={stats.counts.failed > 0 ? 'text-danger' : undefined}>
              <span
                aria-hidden="true"
                className="mr-1.5 inline-block size-2 rounded-[2px] bg-danger"
              />
              {grouped(stats.counts.failed)} failed
            </span>
            {(['skipped', 'held'] as const).map(
              (status) =>
                stats.counts[status] > 0 && (
                  <Tooltip
                    key={status}
                    content={
                      status === 'skipped'
                        ? [
                            ...stats.byReason
                              .filter((r) => r.status === 'skipped')
                              .map((r) => `${r.reason} (${r.count})`),
                            failureReason ? `Latest refusal: ${failureReason}` : undefined,
                          ]
                            .filter(Boolean)
                            .join('; ') ||
                          'These deliveries were refused. Inspect the destination for the reason.'
                        : 'These deliveries are waiting for the connection to recover.'
                    }
                    docsHref={docsUrl(
                      'sinks/crm-and-warehouse',
                      'skipped-versus-failed-deliveries',
                    )}
                  >
                    <span className={status === 'skipped' ? 'text-danger' : undefined}>
                      {grouped(stats.counts[status])} {status}
                    </span>
                  </Tooltip>
                ),
            )}
          </div>
        </>
      )}
      <div className="flex flex-wrap gap-2 empty:hidden xl:col-span-full xl:pl-10">{children}</div>
    </div>
  );
}

/** One sink on its own: what it is, its actions, and the edit form. */
export function SinkPage({ id, isOwner }: { id: string; isOwner: boolean }) {
  const sinks = useSinks(true);
  const sink = sinks.data?.sinks.find((s) => s.id === id);
  const warehouse = sink && isMemberWarehouse(sink.mapping);
  return (
    <div className="flex flex-col gap-4">
      <Link
        className={
          warehouse
            ? 'self-start text-base text-muted hover:text-ink'
            : 'text-fine text-accent-text'
        }
        to="/destinations"
      >
        {warehouse ? '← Destinations' : '← All destinations'}
      </Link>
      {sinks.error ? (
        <p role="alert">{message(sinks.error)}</p>
      ) : sinks.isPending ? (
        <p className="text-muted">Checking…</p>
      ) : sink === undefined ? (
        <p className="text-muted">This sink is not in this workspace.</p>
      ) : (
        <SinkDetail key={sink.id} sink={sink} isOwner={isOwner} />
      )}
    </div>
  );
}

function SinkDetail({ sink, isOwner }: { sink: Sink; isOwner: boolean }) {
  const summary = useSinkSummary(sink);
  const connection = useSinkConnection(sink);
  const navigate = useNavigate();
  const back = () => void navigate({ to: '/destinations' });
  const { actions, dialogs } = useSinkActions(sink, back);
  const warehouse = isMemberWarehouse(sink.mapping);
  const through = connection && (
    <>
      <Link
        to={connection.direction === 'sink' ? '/destinations/connections/$id' : '/sources/$id'}
        params={{ id: connection.id }}
        className={warehouse ? 'hover:underline' : 'text-accent-text hover:underline'}
      >
        {connection.name}
      </Link>
      {stoppedConnection(connection) && <span className="text-danger"> · needs reconnecting</span>}
    </>
  );
  const actionButton = (action: MenuAction) => (
    <Control
      key={action.label}
      variant={action.label === 'Archive' ? 'ghost' : 'outline'}
      disabled={action.disabled}
      title={action.title}
      onClick={action.onSelect}
    >
      {action.label}
    </Control>
  );
  return (
    <>
      {warehouse ? (
        <header className="mb-5 flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex min-w-0 flex-[1_1_320px] items-center gap-3.5">
              <span className="flex size-11 shrink-0 items-center justify-center rounded-sheet bg-wash [&>svg]:size-6">
                <WarehouseIcon />
              </span>
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex items-center gap-3">
                  <h2 title={sink.name} className="truncate text-hero font-semibold">
                    {sink.name}
                  </h2>
                  <StatusPill status={summary.status} />
                </div>
                <p className="truncate text-cell text-muted">
                  {mappingLabel(sink.mapping)}
                  {through && <> · {through}</>}
                  {(!isOwner || sink.archivedAt) && <> · {audienceOf(sink)}</>}
                </p>
              </div>
            </div>
            {isOwner && actions.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {actions.filter((action) => action.label !== 'Archive').map(actionButton)}
              </div>
            )}
          </div>
          {summary.detail}
        </header>
      ) : (
        <Panel className="gap-3 p-4">
          <div className="flex items-center gap-3.5">
            <IconTile>
              <SourceIcon
                decorative
                kind={sinkSourceKind(sink.mapping)}
                name={sink.name}
                size={20}
              />
            </IconTile>
            <div className="flex min-w-0 grow flex-col gap-0.5">
              <h3 className="truncate text-row leading-5 font-semibold text-ink">{sink.name}</h3>
              <span className="truncate font-mono text-fine text-muted">{sinkSubLine(sink)}</span>
            </div>
            <StatusPill status={summary.status} />
          </div>
          <p className={cx('text-fine', toneText(summary.lastTone))}>{summary.last}</p>
          {summary.detail}
          {through && <p className="text-fine text-muted">Through {through}</p>}
          {isOwner && <div className="flex flex-wrap gap-2">{actions.map(actionButton)}</div>}
        </Panel>
      )}
      {sink.archivedAt && (
        <p className="text-fine text-muted">
          Archived on {sink.archivedAt.slice(0, 10)}. Delivery history is retained and erasures are
          still owed.
        </p>
      )}
      {sink.kind === 'analytics' && <RequestedAnalyticsErasures key={sink.id} sinkId={sink.id} />}
      <HeldErasures sinkId={sink.id} isOwner={isOwner} />
      <Link to="/outbox" search={{ destination: sink.id }} className="text-accent-text">
        View in Outbox →
      </Link>
      {isOwner && !sink.archivedAt && <SinkForm sink={sink} onClose={back} />}
      {warehouse && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className={cx('text-fine', toneText(summary.lastTone))}>{summary.last}</span>
          {isOwner && actions.filter((action) => action.label === 'Archive').map(actionButton)}
        </div>
      )}
      {isOwner && !sink.archivedAt && sink.mapping === 'hubspot' && (
        <HubspotConflictRecovery key={sink.id} sinkId={sink.id} />
      )}
      {dialogs}
    </>
  );
}

/**
 * Create or edit. One form, because they are the same fields, and the two
 * differences are stated rather than branched around: a mapping and a
 * connection are chosen once and never changed (the far side's records are
 * keyed through them), and a new sink is always created switched off.
 */
const ORGANISATION_FILTER = '__organisation_filter__';
const organisationFields = ORGANISATION_FIELDS.map((field) => ({
  ...field,
  group: 'organisation',
})) as readonly SegmentFieldDescriptor[];

/**
 * The connection kind a mapping writes through: one package per vendor, so the
 * Company and Account mappings share their vendor's connection.
 */
function mappingPiece(id: SinkMappingId): string {
  return sinkSourceKind(id);
}
/** The vendor's own name, for "No HubSpot connection yet". */
function vendorLabel(id: SinkMappingId): string {
  return (
    MAPPINGS[mappingPiece(id).slice('piece:'.length) as SinkMappingId]?.label ?? MAPPINGS[id].label
  );
}

export function SinkForm({
  sink,
  family = 'crm',
  initialMapping,
  onProviderChange,
  initialConnectionId,
  onClose,
  onSaved = onClose,
}: {
  sink?: Sink;
  /** Offer all subject mappings in the selected category. */
  family?: SinkFamily;
  /** A new sink's starting mapping and connection, when opened for one connection. */
  initialMapping?: SinkMappingId;
  onProviderChange?: (kind: string) => void;
  initialConnectionId?: string;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const connections = useConnections();
  const segments = useSegments();
  const settings = useWorkspaceSettings();
  const personal = settings.data?.eventsIncludePersonalData === true;
  const [analytics, setAnalytics] = useState(() =>
    AnalyticsSinkConfig.parse({
      event_format: sink ? 'classic' : 'descriptive',
      ...(sink?.subject === 'activity' ? sink.config : {}),
    }),
  );
  const [markMerges, setMarkMerges] = useState(sink?.config?.mark_merges === true);
  const [connectionDraft, setConnectionDraft] = useState<{
    region?: string;
    host?: string;
    projectId?: string;
    regulationType?: string;
  }>({});
  const { region, host, projectId, regulationType } = connectionDraft;
  const client = useQueryClient();
  const regionWrite = useMutation({
    mutationFn: async ({ id, value }: { id: string; value: Record<string, unknown> }) =>
      unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id } },
          body: { config: value },
        }),
      ),
    onSuccess: (_, { id }) => {
      void client.invalidateQueries({ queryKey: ['connection', id] });
      void client.invalidateQueries({ queryKey: ['connections'] });
      void client.invalidateQueries({ queryKey: ['sinks'] });
    },
  });
  const create = useCreateSink();
  const update = useUpdateSink();
  const test = useSendSinkTest();
  const toast = useToast();

  const offered =
    sink === undefined ? mappingsIn(family) : (Object.keys(MAPPINGS) as SinkMappingId[]);
  const [name, setName] = useState(sink?.name ?? '');
  const [mapping, setMapping] = useState<SinkMappingId>(
    (sink?.mapping as SinkMappingId | undefined) ??
      (initialMapping !== undefined && offered.includes(initialMapping)
        ? initialMapping
        : (offered[0] as SinkMappingId)),
  );
  const [connectionId, setConnectionId] = useState(sink?.connectionId ?? initialConnectionId ?? '');
  const savedFilter = sink?.filter.filter !== undefined;
  const [segmentId, setSegmentId] = useState(
    sink?.filter.segmentId ?? (savedFilter ? SAVED_FILTER : ''),
  );
  const subject = mappingSubject(mapping);
  // Both member and activity sinks select people by segment. A controlled
  // select without a matching option displays its first option (everyone).
  const audienceSegments = subject === 'organisation' ? [] : (segments.data?.segments ?? []);
  const missingSegment =
    subject !== 'organisation' &&
    segmentId !== '' &&
    segmentId !== SAVED_FILTER &&
    !audienceSegments.some((s) => s.id === segmentId);
  const [audienceRoot, setAudienceRoot] = useState<BuilderNode>(() =>
    toBuilderRoot(
      sink?.subject === 'organisation' && sink.filter.filter
        ? (sink.filter.filter as SegmentFilter)
        : { field: 'organisation.key', op: 'any_of', value: [] },
    ),
  );
  const audienceFilter = toFilter(audienceRoot);
  const encodedAudience = JSON.stringify(audienceFilter);
  const filteredOrganisations = subject === 'organisation' && segmentId === ORGANISATION_FILTER;
  const [preview, setPreview] = useState<{ count: number; filter: string }>();
  const previewAudience = useMutation({
    mutationFn: async () => {
      if (!audienceFilter || !filterIsReady(audienceFilter))
        throw new Error('Choose an organization filter.');
      const result = unwrap(
        await api.POST('/v1/organisation-sets/preview', { body: { filter: audienceFilter } }),
      );
      return { ...result, filter: encodedAudience };
    },
    onSuccess: setPreview,
  });
  const previewProblem = problemsOffTheRows(previewAudience.error?.message, audienceRoot);
  const [topics, setTopics] = useState<SinkTopic[]>(
    (sink?.topics as SinkTopic[] | undefined) ??
      topicsFor(mappingSubject(mapping), mapping).map((t) => t.id),
  );
  const [member, setMember] = useState('');
  const [confirmingTest, setConfirmingTest] = useState(false);
  // What the test sends is the saved sink's subject: a Company mapping is
  // tested with an organisation (by id or `domain:` key), never a person.
  const testSubject = sink?.subject === 'organisation' ? 'organisation' : 'member';
  const testOne = testSubject === 'organisation' ? 'one organization' : 'one person';
  const testIdLabel =
    testSubject === 'organisation' ? 'An organization’s id or domain:key' : 'A person’s id';

  // Only offer the connection kind the reviewed mapping writes through:
  // a HubSpot sink cannot write through a Salesforce connection.
  const piece = mappingPiece(mapping);
  const usable = (connections.data?.connections ?? []).filter(
    (c) => (c.connector ?? '') === piece || (sink !== undefined && c.id === sink.connectionId),
  );
  const noConnection = sink === undefined && usable.length === 0 && !connections.isPending;
  // Show any network policy restriction here as well as on the connect form.
  const vendor = useConnector(sink === undefined ? piece : '');
  const unavailable = vendor.data?.availability?.available === false;
  const busy = create.isPending || update.isPending || regionWrite.isPending;
  const analyticsConnection = useQuery({
    queryKey: ['connection', connectionId],
    enabled: mappingSubject(mapping) === 'activity' && connectionId !== '',
    queryFn: async () =>
      unwrap(await api.GET('/v1/connections/{id}', { params: { path: { id: connectionId } } })),
  });
  const connectionRegion = String(analyticsConnection.data?.config.region ?? 'us');
  const isAnalytics = MAPPINGS[mapping].family === 'analytics';
  const memberWarehouse = isMemberWarehouse(mapping);
  const missingMergeTopic = memberWarehouse && markMerges && !topics.includes('member.merged');
  const mergeSettingChanged =
    memberWarehouse && markMerges !== (sink?.config?.mark_merges === true);
  const connectionReady =
    analyticsConnection.isSuccess &&
    analyticsConnection.data.id === connectionId &&
    !analyticsConnection.isFetching;

  // While creating, mapping changes must not remount the focused picker
  // or the audience control. Only the detail page has a fixed destination.
  const warehouseDetail = sink !== undefined && memberWarehouse;
  const title = sink === undefined ? `New ${FAMILY_LABEL[family]}` : 'Edit sink';
  const fieldLayout = warehouseDetail ? 'flex min-w-0 flex-col gap-1.5' : 'flex flex-col gap-1';
  const formField = warehouseDetail ? cx(inputClass, 'min-w-0 w-full disabled:bg-panel') : field;
  const audience = (
    <label className={fieldLayout}>
      <span className="text-fine text-muted">About</span>
      <select
        disabled={busy}
        value={segmentId}
        aria-label="About"
        onChange={(e) => setSegmentId(e.target.value)}
        className={formField}
      >
        {savedFilter && <option value={SAVED_FILTER}>a saved filter</option>}
        <option value="">
          {subject === 'organisation' ? 'every organization' : 'everybody in the community'}
        </option>
        {subject === 'organisation' && (
          <option value={ORGANISATION_FILTER}>organizations matching a filter</option>
        )}
        {missingSegment && (
          <option value={segmentId} disabled>
            {segments.isPending ? 'Loading saved segment…' : 'Saved segment unavailable'}
          </option>
        )}
        {audienceSegments.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </select>
    </label>
  );
  const fields = (
    <div
      className={warehouseDetail ? 'grid gap-4 @min-[480px]:grid-cols-2' : 'flex flex-wrap gap-3'}
    >
      <label className={fieldLayout}>
        <span className="text-fine text-muted">Call it</span>
        <input
          disabled={busy}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={`Champions → ${vendorLabel(mapping)}`}
          aria-label="Call it"
          className={warehouseDetail ? formField : cx(field, 'w-[240px]')}
        />
      </label>

      {warehouseDetail && audience}
      <label className={fieldLayout}>
        <span className="text-fine text-muted">Write to</span>
        <select
          value={mapping}
          aria-label="Write to"
          disabled={busy || sink !== undefined}
          onChange={(e) => {
            const next = e.target.value as SinkMappingId;
            setMapping(next);
            onProviderChange?.(mappingPiece(next));
            setMarkMerges(false);
            setConnectionDraft({});
            /*
             * The topics belong to the subject, so choosing a Company mapping
             * with `member.created` still ticked would create a sink refused
             * at the call — and a form that let somebody build a refusal is a
             * form that made them read an error to find out.
             */
            const to = mappingSubject(next);
            if (
              to !== mappingSubject(mapping) ||
              MAPPINGS[next].family !== MAPPINGS[mapping].family
            )
              setTopics(topicsFor(to, next).map((t) => t.id));
            // A connection to another vendor cannot carry the new mapping.
            if (mappingPiece(next) !== mappingPiece(mapping)) setConnectionId('');
            // A segment is a list of people, so it cannot be an organisation
            // sink's audience.
            if (
              (to === 'organisation') !== (subject === 'organisation') &&
              segmentId !== SAVED_FILTER
            )
              setSegmentId('');
          }}
          className={formField}
        >
          {offered.map((id) => (
            <option key={id} value={id}>
              {MAPPINGS[id].label}
            </option>
          ))}
        </select>
      </label>

      {unavailable ? (
        <div className={fieldLayout}>
          <span className="text-fine text-muted">Through</span>
          <p role="status" className="max-w-[360px] py-2 text-base text-ink">
            {vendorLabel(mapping)} isn’t available on this instance: its network transport isn’t
            allowed by the instance’s security policy.
          </p>
        </div>
      ) : noConnection ? (
        <div className={fieldLayout}>
          <span className="text-fine text-muted">Through</span>
          <p role="status" className="py-2 text-base text-ink">
            No {vendorLabel(mapping)} connection yet.{' '}
            <Link
              to="/destinations/connect/$kind"
              params={{ kind: piece }}
              className="text-accent-text hover:underline"
            >
              Connect {vendorLabel(mapping)} →
            </Link>
          </p>
        </div>
      ) : (
        <label className={fieldLayout}>
          <span className="text-fine text-muted">Through</span>
          <select
            value={connectionId}
            aria-label="Through"
            disabled={busy || sink !== undefined}
            onChange={(e) => {
              setConnectionDraft({});
              setMarkMerges(false);
              setConnectionId(e.target.value);
            }}
            className={formField}
          >
            <option value="">Choose a connection</option>
            {usable.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      )}

      {!warehouseDetail && audience}
    </div>
  );
  const events = (
    <fieldset className="flex flex-col gap-1">
      <legend className="text-fine text-muted">Write when there is</legend>
      <div
        className={warehouseDetail ? 'mt-2 flex flex-wrap gap-x-4 gap-y-3' : 'flex flex-wrap gap-3'}
      >
        {topicsFor(subject, mapping).map((topic) => (
          <label
            key={topic.id}
            className={
              warehouseDetail
                ? 'flex items-center gap-2 text-cell'
                : 'flex items-center gap-1 text-fine text-ink'
            }
          >
            <input
              className={warehouseDetail ? 'size-[15px] shrink-0 accent-accent' : undefined}
              disabled={busy}
              type="checkbox"
              checked={topics.includes(topic.id)}
              onChange={(e) =>
                setTopics((current) =>
                  e.target.checked ? [...current, topic.id] : current.filter((t) => t !== topic.id),
                )
              }
            />
            {topic.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
  const [changed, setChanged] = useState(false);

  return (
    <div
      onChangeCapture={() => setChanged(true)}
      className={
        warehouseDetail
          ? '@container flex min-w-0 flex-col gap-9'
          : 'flex flex-col rounded-panel border border-rule gap-3 px-4 py-4'
      }
    >
      {!sink && <SettingsLeaveGuard pending={busy} dirty={changed} />}
      {warehouseDetail ? (
        <WarehouseSection
          title={title}
          description="Choose which members to send to this destination."
        >
          {fields}
          {segmentId === SAVED_FILTER && (
            <p className="text-fine text-muted">
              The saved filter stays in place unless you choose another audience.
            </p>
          )}
        </WarehouseSection>
      ) : (
        <>
          <h3 className="text-cell font-semibold">{title}</h3>
          {fields}
        </>
      )}
      {filteredOrganisations && (
        <fieldset
          disabled={busy || previewAudience.isPending}
          className="flex flex-col gap-3"
          aria-label="Organization audience"
        >
          <FilterBuilder
            root={audienceRoot}
            fields={organisationFields}
            onChange={(next) => {
              // The answer was about the filter as it stood; this is a new one.
              previewAudience.reset();
              setAudienceRoot(next);
            }}
            error={previewAudience.error?.message}
          />
          <Control
            disabled={
              !audienceFilter || !filterIsReady(audienceFilter) || previewAudience.isPending
            }
            onClick={() => previewAudience.mutate()}
          >
            {previewAudience.isPending ? 'Checking…' : 'Preview audience'}
          </Control>
          {preview?.filter === encodedAudience && (
            <p role="status" className="text-fine text-muted">
              {preview.count === 1
                ? '1 organization matches.'
                : `${grouped(preview.count)} organizations match.`}
            </p>
          )}
          {previewProblem && <p role="alert">{previewProblem}</p>}
        </fieldset>
      )}

      {!warehouseDetail && (
        <Tooltip
          content={`Writes ${MAPPINGS[mapping].what}.${segmentId === SAVED_FILTER ? ' The saved filter is preserved when you change other settings. Choose another audience to replace it.' : ''}`}
          docsHref={docsUrl('sinks/crm-and-warehouse')}
        >
          <span className="text-fine text-muted">{mappingLabel(mapping)}</span>
        </Tooltip>
      )}

      {(mapping === 'google-sheets' || mapping === 'google-sheets-organisations') && (
        <p className="text-fine text-muted">
          Keep IDs in column A and leave the columns in order. Use a separate tab for sorting.
          Moving rows during a write can update the wrong record.
        </p>
      )}

      {mapping.endsWith('-activities') && (
        <label className="text-cell">
          <input
            type="checkbox"
            checked={analytics.include_titles}
            disabled={busy || !personal}
            onChange={(e) => setAnalytics((a) => ({ ...a, include_titles: e.target.checked }))}
          />{' '}
          Include activity titles
          <p className="text-muted">
            Titles travel only when this option and Include personal data in events are on. Message
            text never travels.
          </p>
        </label>
      )}
      {isAnalytics && (
        <fieldset className="flex flex-col gap-3 text-fine">
          <legend>{mappingLabel(mapping)} settings</legend>
          <label>
            Project region{' '}
            <select
              aria-label={`${mappingLabel(mapping)} region`}
              value={region ?? connectionRegion}
              disabled={busy || !connectionReady}
              onChange={(e) => setConnectionDraft({ ...connectionDraft, region: e.target.value })}
              className={field}
            >
              <option value="us">United States</option>
              <option value="eu">European Union</option>
              {mapping === 'mixpanel' && <option value="in">India</option>}
              {mapping === 'posthog' && <option value="custom">Self-hosted</option>}
            </select>
          </label>
          {mapping === 'posthog' && (
            <>
              {(region ?? connectionRegion) === 'custom' && (
                <label>
                  Custom HTTPS origin{' '}
                  <input
                    className={field}
                    aria-label="PostHog host"
                    value={host ?? String(analyticsConnection.data?.config.host ?? '')}
                    disabled={busy || !connectionReady}
                    onChange={(e) =>
                      setConnectionDraft({ ...connectionDraft, host: e.target.value })
                    }
                    placeholder="https://posthog.example.com"
                  />
                </label>
              )}
              <label>
                Project ID{' '}
                <input
                  className={field}
                  aria-label="PostHog project ID"
                  value={projectId ?? String(analyticsConnection.data?.config.projectId ?? '')}
                  disabled={busy || !connectionReady}
                  onChange={(e) =>
                    setConnectionDraft({ ...connectionDraft, projectId: e.target.value })
                  }
                />
              </label>
            </>
          )}
          {mapping === 'segment' && (
            <label>
              Deletion scope{' '}
              <select
                className={field}
                value={
                  regulationType ??
                  String(analyticsConnection.data?.config.regulationType ?? 'DELETE_ONLY')
                }
                disabled={busy || !connectionReady}
                onChange={(e) =>
                  setConnectionDraft({ ...connectionDraft, regulationType: e.target.value })
                }
              >
                <option value="DELETE_ONLY">Segment and supported destinations</option>
                <option value="DELETE_INTERNAL">Segment only</option>
              </select>
            </label>
          )}
          <p className="text-muted">
            Region belongs to the connection. Changing it requires verification again for sinks
            using that connection.
          </p>
          {connectionId && analyticsConnection.isError && (
            <p role="alert">
              Could not load the connection settings.{' '}
              <Control onClick={() => void analyticsConnection.refetch()}>Try again</Control>
            </p>
          )}
          <label>
            User ID{' '}
            <select
              aria-label={`${mappingLabel(mapping)} user key`}
              value={analytics.user_key.startsWith('custom_field:') ? 'custom' : analytics.user_key}
              onChange={(e) =>
                setAnalytics((a) => ({
                  ...a,
                  user_key:
                    e.target.value === 'custom' ? 'custom_field:product_id' : e.target.value,
                }))
              }
              className={field}
            >
              <option value="verified_email">Verified primary email</option>
              <option value="member_id">Datum member ID</option>
              <option value="custom">Custom field</option>
            </select>
          </label>
          {analytics.user_key.startsWith('custom_field:') && (
            <label>
              Custom field key{' '}
              <input
                className={field}
                value={analytics.user_key.slice(13)}
                onChange={(e) =>
                  setAnalytics((a) => ({ ...a, user_key: `custom_field:${e.target.value}` }))
                }
              />
            </label>
          )}
          {analytics.user_key === 'verified_email' && (
            <p className="text-muted">
              {mappingLabel(mapping)} will receive each member’s verified email address as their
              user ID. This needs “Include personal data in events” to be on. Members without a
              verified email are skipped by default.
            </p>
          )}
          {analytics.user_key !== 'member_id' && (
            <p className="text-muted">
              Erasures for email and custom-field keys (every key except member ID) wait for an
              admin. Confirming asks {mappingLabel(mapping)} to delete everything it holds for this
              user ID, including your own product data that Datum never sent. Close instead if you
              only want Datum to stop sending.
            </p>
          )}
          <p className="text-muted">Member ID erasures run automatically.</p>
          <p className="text-muted">
            {mapping === 'segment'
              ? 'Verification checks the Public API token only. The write key cannot be verified without sending data. A receipt means Segment accepted the request, not that each event was ingested.'
              : mapping === 'mixpanel'
                ? 'Verification checks GDPR endpoint access; it does not test ingestion. Register the group key in project settings before enabling groups. Group Analytics is a paid add-on.'
                : mapping === 'posthog'
                  ? 'Verification checks the personal key and project access; it does not test capture. Group Analytics is a paid add-on. Custom hosts must be HTTPS origins; hosted egress refuses private destinations.'
                  : 'Groups require the paid Accounts add-on.'}
          </p>
          <label>
            Event format{' '}
            <select
              className={field}
              value={analytics.event_format}
              disabled={busy}
              onChange={(e) =>
                setAnalytics((a) => ({
                  ...a,
                  event_format: e.target.value as 'classic' | 'descriptive',
                }))
              }
            >
              <option value="descriptive">Descriptive</option>
              <option value="classic">Classic</option>
            </select>
          </label>
          <p className="text-muted">
            {analytics.event_format === 'descriptive' ? (
              <>
                Choose{' '}
                <code>
                  {mapping === 'posthog' ? 'community_message_sent' : 'Community: Message Sent'}
                </code>{' '}
                and break it down by{' '}
                <code>
                  {mapping === 'posthog' || mapping === 'segment'
                    ? 'community_source'
                    : 'Community Source'}
                </code>{' '}
                to compare Slack and Discord. Unrecognized activity types share one event.
              </>
            ) : (
              <>
                Keep original event and property names such as <code>Community: Message</code> and{' '}
                <code>source</code>.
              </>
            )}
          </p>
          {sink && analytics.event_format !== (sink.config?.event_format ?? 'classic') && (
            <p role="alert">
              Changing the format affects newly queued events only. Update saved charts to include
              both sets of names.
            </p>
          )}
          <label>
            Missing user ID{' '}
            <select
              className={field}
              value={analytics.missing_key}
              onChange={(e) =>
                setAnalytics((a) => ({ ...a, missing_key: e.target.value as 'skip' | 'member_id' }))
              }
            >
              <option value="skip">Skip the member</option>
              <option value="member_id">Use Datum member ID</option>
            </select>
          </label>
          {(
            [
              ['lowercase_email', 'Lowercase email IDs'],
              ['include_titles', 'Include activity titles'],
              ['groups', 'Send organization groups'],
              ['segment_events', 'Track segment entries and departures'],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="flex gap-2">
              <input
                type="checkbox"
                checked={analytics[key]}
                disabled={busy || (key === 'include_titles' && !personal)}
                onChange={(e) => setAnalytics((a) => ({ ...a, [key]: e.target.checked }))}
              />
              {label}
            </label>
          ))}
          {!personal && (
            <p className="text-muted">
              Personal data in events is off. Choose member ID or turn it on in Destinations to use
              verified email.
            </p>
          )}
        </fieldset>
      )}

      {memberWarehouse ? (
        <>
          <WarehouseSection
            title="Events"
            description={`Choose when to update ${mappingLabel(mapping)}.`}
          >
            {events}
          </WarehouseSection>
          <MemberMergeSettings
            mapping={mapping}
            checked={markMerges}
            disabled={busy}
            missingTopic={missingMergeTopic}
            enabled={sink?.enabled}
            changed={mergeSettingChanged}
            onChange={setMarkMerges}
          />
        </>
      ) : (
        events
      )}

      {piece === 'piece:hubspot' && connectionId !== '' && (
        <div className="flex flex-col gap-2">
          <p className="text-fine text-muted">
            A HubSpot connection made as a source can only read. Authorise it for sinks to grant the
            write access this sink needs; HubSpot asks you to approve, then returns you to Sources.
          </p>
          <AuthoriseForSinks connectionId={connectionId} />
        </div>
      )}

      {topics.length === 0 && <p className="text-fine text-muted">Pick at least one.</p>}

      <div
        className={cx(
          'flex flex-wrap items-center gap-2',
          warehouseDetail && '@min-[720px]:pl-[272px]',
        )}
      >
        <Control
          variant={warehouseDetail ? 'bare' : 'accent'}
          className={
            warehouseDetail
              ? 'h-control bg-ink px-3 font-medium text-ground hover:opacity-90'
              : undefined
          }
          disabled={
            busy ||
            (isAnalytics && !connectionReady) ||
            (MAPPINGS[mapping].family === 'analytics' &&
              !personal &&
              (analytics.user_key === 'verified_email' || analytics.include_titles)) ||
            (filteredOrganisations &&
              (!audienceFilter ||
                !filterIsReady(audienceFilter) ||
                preview?.filter !== encodedAudience)) ||
            name === '' ||
            missingMergeTopic ||
            topics.length === 0 ||
            (sink === undefined && connectionId === '')
          }
          onClick={async () => {
            if (isAnalytics && Object.keys(connectionDraft).length) {
              try {
                await regionWrite.mutateAsync({
                  id: connectionId,
                  value: {
                    ...connectionDraft,
                    ...(mapping === 'posthog' && region && region !== 'custom'
                      ? { host: null }
                      : {}),
                  },
                });
              } catch (err) {
                toast({ message: message(err), tone: 'error' });
                return;
              }
            }
            // PATCH replaces the whole filter. Leave an unavailable saved
            // segment or custom filter alone unless the user replaces it.
            const draft = {
              ...(mergeSettingChanged ? { config: { mark_merges: markMerges } } : {}),
              ...(mappingSubject(mapping) === 'activity'
                ? {
                    config:
                      MAPPINGS[mapping].family === 'warehouse'
                        ? { include_titles: analytics.include_titles }
                        : analytics,
                  }
                : {}),
              name,
              topics,
              ...(filteredOrganisations && audienceFilter
                ? { audienceFilter }
                : segmentId === SAVED_FILTER ||
                    (missingSegment && segmentId === sink?.filter.segmentId)
                  ? {}
                  : { segmentId }),
            };
            const done = {
              onError: (err: unknown) => toast({ message: message(err), tone: 'error' as const }),
              onSuccess: () => {
                // A changed merge projection invalidates verification. Keep the
                // owner beside Verify and Backfill, both still explicit actions.
                if (!warehouseDetail || !mergeSettingChanged) onSaved();
                toast(
                  sink === undefined
                    ? {
                        message: 'Created, switched off.',
                        detail:
                          'Verify it next: that is what proves it will update records rather than make new ones.',
                      }
                    : mergeSettingChanged
                      ? {
                          message: sink.enabled
                            ? 'Saved. Verify the sink to resume regular writes.'
                            : 'Saved. Verify the sink before switching it on.',
                        }
                      : { message: 'Saved.' },
                );
              },
            };
            if (sink === undefined) {
              create.mutate({ ...draft, mapping, connectionId }, done);
            } else {
              update.mutate({ id: sink.id, ...draft }, done);
            }
          }}
        >
          {busy ? 'Saving…' : sink === undefined ? 'Create it' : 'Save'}
        </Control>
        <Control variant="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </Control>
        {sink === undefined && <span className="text-fine text-muted">Created switched off.</span>}
      </div>

      {sink !== undefined && !sink.mapping.endsWith('-activities') && (
        <div
          className={cx(
            'flex flex-col gap-2 border-t border-rule pt-3',
            warehouseDetail && '@min-[720px]:pl-[272px]',
          )}
        >
          <Tooltip
            content={`This writes a real record in ${mappingLabel(sink.mapping)}. One test a minute.`}
            docsHref={docsUrl('sinks/crm-and-warehouse')}
          >
            <span className="text-fine text-muted">Test delivery</span>
          </Tooltip>
          <div className="flex flex-wrap items-center gap-2">
            <input
              disabled={busy}
              value={member}
              onChange={(e) => setMember(e.target.value)}
              placeholder={testIdLabel}
              aria-label={testIdLabel}
              className={warehouseDetail ? cx(formField, 'max-w-[280px]') : cx(field, 'w-[280px]')}
            />
            <Control
              disabled={member === '' || test.isPending}
              onClick={() => setConfirmingTest(true)}
            >
              {test.isPending ? 'Sending…' : `Send ${testOne}`}
            </Control>
          </div>

          {/*
           * Behind a confirmation like Verify and Backfill, and for the same
           * reason: this one is the only button on the screen that puts a named
           * person into somebody else's CRM, and it sits in a form where every
           * other control is a draft nothing has acted on yet.
           */}
          {confirmingTest && (
            <Confirm
              title={`Send ${testOne} to ${sink.name}?`}
              action="Send it"
              busy={test.isPending}
              onClose={() => setConfirmingTest(false)}
              onConfirm={() => {
                setConfirmingTest(false);
                test.mutate(
                  { id: sink.id, subject: testSubject, subjectId: member },
                  {
                    onError: (err) => toast({ message: message(err), tone: 'error' }),
                    onSuccess: (result) =>
                      toast({
                        message:
                          result.status === 'sent'
                            ? result.farId
                              ? `Written to record ${result.farId}.`
                              : 'Record written.'
                            : 'Not written.',
                        detail:
                          result.reason ??
                          `${Object.keys(result.properties ?? {}).length} properties left this instance.`,
                        ...(result.status === 'sent' ? {} : { tone: 'error' as const }),
                      }),
                  },
                );
              }}
            >
              This writes a <em>real record</em> in {mappingLabel(sink.mapping)} for this one{' '}
              {testSubject === 'organisation' ? 'organization' : 'person'}, now — whether or not the
              sink is switched on. It is not a preview; what comes back is what was sent. One test a
              minute.
            </Confirm>
          )}
        </div>
      )}
    </div>
  );
}
