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
import { type ReactNode, useMemo, useState } from 'react';
import {
  api,
  type Connection,
  type Sink,
  type SinkMappingId,
  type SinkTopic,
  unwrap,
} from '../api/client.js';
import { isConflict, saveConnectionSettings } from '../api/edit.js';
import { useRecordConnectionSettings } from '../api/queries/connections.js';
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
import { counted, people } from '../lib/counted.js';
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
import {
  FAMILY_LABEL,
  MAPPINGS,
  mappingLabel,
  mappingSubject,
  mappingsIn,
  type SinkFamily,
  sinkDestination,
  sinkSourceKind,
  vendorOf,
} from '../lib/sink-mappings.js';
import { uiErrorText } from '../lib/ui-error-text.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { ActionMenu, type MenuAction } from '../ui/ActionMenu.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Confirm } from '../ui/Confirm.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, Select, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
import { IntegrationIcon } from '../ui/IntegrationIcon.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx, Panel } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';
import { grouped } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import { DotPill, type DotTone } from '../ui/StatusDot.js';
import { Switch } from '../ui/Switch.js';
import { Tile } from '../ui/Tile.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { AuthoriseForSinks } from './AuthoriseForSinks.js';
import { FilterBuilder, problemsOffTheRows } from './FilterBuilder.js';
import { HubspotConflictRecovery } from './HubspotConflictRecovery.js';
import { MemberMergeSettings, WarehouseSection } from './WarehouseMemberSettings.js';

const message = (err: unknown): string =>
  err instanceof Error ? err.message : 'That did not go through.';

// ---------------------------------------------------------------------------
// The row layout and menus both kinds of destination share
// ---------------------------------------------------------------------------

/**
 * A delivery that is failing, in the danger colour: the last-delivery words
 * and the Failing dot. Both files of this screen spend it through here, so
 * the colour rule's allowlist names one file.
 */
export const toneText = (tone: 'muted' | 'danger'): string =>
  tone === 'danger' ? 'text-danger' : 'text-muted';

export type RowStatus = 'active' | 'failing' | 'off' | 'unverified' | 'archived';

const STATUS: Record<RowStatus, { label: string; tone: DotTone }> = {
  active: { label: 'Active', tone: 'healthy' },
  failing: { label: 'Failing', tone: 'danger' },
  off: { label: 'Off', tone: 'quiet' },
  unverified: { label: 'Not verified', tone: 'quiet' },
  archived: { label: 'Archived', tone: 'quiet' },
};

export function DestinationStatus({ status }: { status: RowStatus }) {
  return <DotPill tone={STATUS[status].tone}>{STATUS[status].label}</DotPill>;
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
      <Tile>{icon}</Tile>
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
        <DestinationStatus status={status} />
      </span>
      <span className="flex w-6 shrink-0 justify-center">{menu}</span>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sinks
// ---------------------------------------------------------------------------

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
    retry: false,
    staleTime: 0,
    queryFn: async () =>
      unwrap(
        await api.POST('/v1/sinks/{id}/backfill', {
          params: { path: { id: sink.id } },
          body: { preview: true },
        }),
      ),
  });
  // Query data survives a refetch and even a failed refresh. Only offer the
  // count and version together once the current request has succeeded.
  const review =
    backfillPreview.isSuccess && backfillPreview.fetchStatus === 'idle'
      ? backfillPreview.data
      : undefined;
  const verified = sink.verifiedAt != null;
  const subject = sink.subject === 'organisation' ? 'organisation' : 'member';

  const markingMerges = sink.kind === 'warehouse' && sink.config?.mark_merges === true;
  const backfillBlocked = !verified
    ? 'Verify it first'
    : !sink.enabled
      ? 'Switch it on first'
      : undefined;
  const setupDocs = docsUrl('sinks/crm-and-warehouse', 'switching-a-sink-on');
  const actions: MenuAction[] = [
    {
      label: verify.isPending ? 'Verifying…' : 'Verify',
      disabled: verify.isPending,
      onSelect: () => setConfirming('verify'),
    },
    {
      label: backfill.isPending ? 'Starting…' : 'Backfill',
      disabled: backfillBlocked !== undefined || backfill.isPending,
      ...(backfillBlocked ? { title: backfillBlocked, docsHref: setupDocs } : {}),
      onSelect: () => {
        backfill.reset();
        setConfirming('backfill');
      },
    },
    {
      label: sink.enabled ? 'Switch off' : 'Switch on',
      disabled: (!verified && !sink.enabled) || update.isPending,
      ...(!verified && !sink.enabled ? { title: 'Verify it first', docsHref: setupDocs } : {}),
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
                  detail: result.ok
                    ? result.message
                    : uiErrorText(result.details.hint ?? result.message),
                  ...(result.ok ? {} : { tone: 'error' as const }),
                }),
            });
          }}
        >
          {sink.kind === 'analytics' ? (
            <>
              {sink.mapping === 'segment'
                ? 'Checks the Public API token, if there is one.'
                : sink.mapping === 'mixpanel'
                  ? 'Checks the GDPR token.'
                  : sink.mapping === 'posthog'
                    ? 'Checks the personal API key.'
                    : 'Checks the API key and the secret key.'}{' '}
              No user is created and no deletion is requested.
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
          busy={backfill.isPending}
          hold={backfill.isPending}
          disabled={!review?.preview || !review.scopeVersion}
          onClose={() => setConfirming(null)}
          onConfirm={() => {
            if (!review?.preview || !review.scopeVersion) return;
            backfill.mutate(
              { id: sink.id, scopeVersion: review.scopeVersion },
              {
                onError: (err) => {
                  if (isConflict(err)) {
                    void backfillPreview.refetch();
                    return;
                  }
                  setConfirming(null);
                  toast({ message: message(err), tone: 'error' });
                },
                onSuccess: (result) => {
                  setConfirming(null);
                  toast(
                    result.queued
                      ? {
                          message: 'Backfill queued.',
                          detail:
                            sink.kind === 'warehouse' && sink.subject === 'activity'
                              ? 'Check progress here as each batch of 100 activities finishes.'
                              : 'Check progress here as each batch of 500 records finishes.',
                        }
                      : {
                          message: 'Backfill could not start.',
                          detail:
                            'Your place was saved. Start a worker for the pieces queue, then press Backfill again.',
                          tone: 'error' as const,
                        },
                  );
                },
              },
            );
          }}
        >
          {isConflict(backfill.error) && (
            <ErrorLine as="span" className="mb-2 block">
              The audience or settings changed since the last count. Review the new count before
              starting.
            </ErrorLine>
          )}
          {backfillPreview.isError && !backfillPreview.isFetching ? (
            <ErrorLine
              as="span"
              className="mb-2 block"
              onRetry={() => void backfillPreview.refetch()}
            >
              Could not count the records. {message(backfillPreview.error)}
            </ErrorLine>
          ) : review?.preview ? (
            sink.kind === 'warehouse' && sink.subject === 'activity' ? (
              `This will send ${review.preview.events} activity rows. `
            ) : sink.subject === 'organisation' ? (
              `This will send ${counted(review.preview.groups, 'organization')}. `
            ) : markingMerges ? (
              `This will send ${counted(review.preview.users, 'member row')}, including old IDs that still need a merge marker. `
            ) : sink.kind !== 'analytics' ? (
              `This will send ${people(review.preview.users)}. `
            ) : (
              `This will send ${counted(review.preview.users, 'user')} and ${counted(review.preview.events, 'event')} (${counted(review.preview.groups, 'group')}). `
            )
          ) : (
            'Counting users, events and groups… '
          )}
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
              them. It resumes where it stopped and checks the current audience on each page.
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
              : toggle?.disabled
                ? 'Saving the last change.'
                : undefined
      }
      onToggle={() => toggle?.onSelect()}
      menu={
        isOwner ? (
          <ActionMenu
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
/** A vendor's own count names, such as `persons_found`: "1 person found". */
const vendorCount = (key: string, value: number) => {
  const words = key.replaceAll('_', ' ');
  return `${value} ${value === 1 ? words.replace(/^(\w+)s\b/, '$1') : words}`;
};

/** A delivered privacy request is not a completed erasure. */
function RequestedAnalyticsErasures({ sinkId }: { sinkId: string }) {
  const [offset, setOffset] = useState(0);
  const page = useRequestedSinkErasures(sinkId, offset, ERASURE_PAGE_SIZE);
  // Most analytics sinks have no requests: show nothing until the first page arrives.
  if (page.isPending) return null;
  if (page.isError)
    return (
      <ErrorLine onRetry={() => void page.refetch()}>Could not load erasure requests.</ErrorLine>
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
                <div key={key}>{vendorCount(key, Number(value))}</div>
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
        <ErrorLine>{preview.error?.message}</ErrorLine>
        {preview.data && <p className="text-base">{preview.data.warning}</p>}
        {preview.data?.delivery.deletion?.confirmation && (
          <p className="text-base break-all">
            User IDs: {(preview.data.delivery.deletion.confirmation.userIds ?? []).join(', ')}
          </p>
        )}
        <Field label="Request or ticket reference (no personal details)">
          <TextInput
            value={reason}
            maxLength={500}
            disabled={close.isPending}
            onChange={(event) => setReason(event.target.value)}
          />
        </Field>
        <ErrorLine>{close.error?.message}</ErrorLine>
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
        <div className="flex shrink-0 items-center gap-2 max-md:-my-[5px] xl:col-start-5 xl:row-start-1 xl:justify-end">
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
            <Switch
              on={enabled}
              aria-label={`Enabled ${name}`}
              disabled={disabled}
              onChange={onToggle}
            />
          </Tooltip>
          {menu}
        </div>
      </div>
      {status !== undefined && (
        <div className="flex min-w-0 items-center gap-2 xl:col-start-2 xl:row-start-1 xl:items-start xl:flex-col xl:gap-1">
          <DestinationStatus status={status} />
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
        <ErrorLine>{message(sinks.error)}</ErrorLine>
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
  const actionButton = (action: MenuAction) => {
    const button = (
      <Control
        key={action.label}
        variant={action.label === 'Archive' ? 'ghost' : 'outline'}
        disabled={action.disabled}
        onClick={action.onSelect}
      >
        {action.label}
      </Control>
    );
    return action.title ? (
      <Tooltip
        key={action.label}
        content={action.title}
        disabledReason={!!action.disabled}
        {...(action.docsHref && { docsHref: action.docsHref })}
      >
        {button}
      </Tooltip>
    ) : (
      button
    );
  };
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
                  <DestinationStatus status={summary.status} />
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
            <Tile>
              <SourceIcon
                decorative
                kind={sinkSourceKind(sink.mapping)}
                name={sink.name}
                size={20}
              />
            </Tile>
            <div className="flex min-w-0 grow flex-col gap-0.5">
              <h3 className="truncate text-row leading-5 font-semibold text-ink">{sink.name}</h3>
              <span className="truncate font-mono text-fine text-muted">{sinkSubLine(sink)}</span>
            </div>
            <DestinationStatus status={summary.status} />
          </div>
          <p className={cx('text-fine', toneText(summary.lastTone))}>{summary.last}</p>
          {summary.detail}
          {through && <p className="text-fine text-muted">Through {through}</p>}
          {isOwner && <div className="flex flex-wrap gap-2">{actions.map(actionButton)}</div>}
        </Panel>
      )}
      {sink.archivedAt && (
        <p className="text-fine text-muted">
          Archived on {dayMonthYear(sink.archivedAt)}. Delivery history is retained and erasures are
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

const WORKFLOW_BACKFILL = 'A backfill includes all past outreach, and runs from the last 14 days.';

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
  const id = sink?.id ?? 'new';
  const client = useQueryClient();
  const record = useRecordConnectionSettings();
  const regionWrite = useMutation({
    mutationFn: async ({
      id,
      value,
      base,
    }: {
      id: string;
      value: Record<string, unknown>;
      base: Record<string, unknown>;
    }) =>
      saveConnectionSettings(
        client,
        id,
        base,
        value,
        value.host !== undefined ? { dependencies: ['region'] } : {},
      ),
    onSuccess: (updated, { id }) => {
      record(updated, id);
      void client.invalidateQueries({ queryKey: ['connections'] });
      void client.invalidateQueries({ queryKey: ['sinks'] });
    },
  });
  const create = useCreateSink();
  const update = useUpdateSink();
  const test = useSendSinkTest();
  const toast = useToast();

  const busy = create.isPending || update.isPending || regionWrite.isPending;
  const activity = useEditForm(
    id,
    AnalyticsSinkConfig.parse({
      event_format: sink ? 'classic' : 'descriptive',
      ...(sink?.subject === 'activity' ? sink.config : {}),
    }),
    { pending: busy },
  );
  const analytics = activity.values;
  const offered =
    sink === undefined ? mappingsIn(family) : (Object.keys(MAPPINGS) as SinkMappingId[]);
  // A mapping change updates the catalogue URL in place. Compare against
  // the original selection when deciding whether to warn before leaving.
  const [initial] = useState(() => ({
    mapping:
      (sink?.mapping as SinkMappingId | undefined) ??
      (initialMapping !== undefined && offered.includes(initialMapping)
        ? initialMapping
        : (offered[0] as SinkMappingId)),
    connectionId: sink?.connectionId ?? initialConnectionId ?? '',
  }));
  const [chosenMapping, setMapping] = useState(initial.mapping);
  const mapping = (sink?.mapping as SinkMappingId | undefined) ?? chosenMapping;
  const [chosenConnection, setConnectionId] = useState(initial.connectionId);
  const connectionId = sink?.connectionId ?? chosenConnection;
  const savedFilter = sink?.filter.filter !== undefined;
  const savedAudience = sink?.subject === 'organisation' ? sink.filter.filter : undefined;
  const root = useMemo<BuilderNode>(
    () =>
      toBuilderRoot(
        savedAudience
          ? (savedAudience as SegmentFilter)
          : { field: 'organisation.key', op: 'any_of', value: [] },
      ),
    [savedAudience],
  );
  const saved = {
    audienceRoot: root,
    name: sink?.name ?? '',
    segmentId: sink?.filter.segmentId ?? (savedFilter ? SAVED_FILTER : ''),
    markMerges: sink?.config?.mark_merges === true,
    topics:
      (sink?.topics as SinkTopic[] | undefined) ??
      topicsFor(mappingSubject(initial.mapping), initial.mapping).map((t) => t.id),
  };
  const form = useEditForm(id, saved, {
    pending: busy,
    equal: {
      audienceRoot: (a, b) => JSON.stringify(toFilter(a)) === JSON.stringify(toFilter(b)),
      topics: (a, b) => a.length === b.length && a.every((t) => b.includes(t)),
    },
  });
  const { name, segmentId, markMerges, topics, audienceRoot } = form.values;
  const subject = mappingSubject(mapping);
  // Both member and activity sinks select people by segment. A controlled
  // select without a matching option displays its first option (everyone).
  const audienceSegments = subject === 'organisation' ? [] : (segments.data?.segments ?? []);
  const missingSegment =
    subject !== 'organisation' &&
    segmentId !== '' &&
    segmentId !== SAVED_FILTER &&
    !audienceSegments.some((s) => s.id === segmentId);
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
  const noConnection =
    sink === undefined && usable.length === 0 && !connectionId && connections.isSuccess;
  // Show any network policy restriction here as well as on the connect form.
  const vendor = useConnector(sink === undefined ? piece : '');
  const unavailable = vendor.data?.availability?.available === false;
  const analyticsConnection = useQuery({
    queryKey: ['connection', connectionId],
    enabled: mappingSubject(mapping) === 'activity' && connectionId !== '',
    queryFn: async () =>
      unwrap(await api.GET('/v1/connections/{id}', { params: { path: { id: connectionId } } })),
  });
  const project = useEditForm(
    connectionId,
    {
      region: String(analyticsConnection.data?.config.region ?? 'us'),
      host: String(analyticsConnection.data?.config.host ?? ''),
      projectId: String(analyticsConnection.data?.config.projectId ?? ''),
      regulationType: String(analyticsConnection.data?.config.regulationType ?? 'DELETE_ONLY'),
    },
    { pending: busy },
  );
  // Keep a custom host draft while switching regions, but never send the
  // hidden field. Switching away from a saved custom region clears its host.
  const projectPatch: Record<string, unknown> = { ...project.patch };
  const hostHidden = mapping === 'posthog' && project.values.region !== 'custom';
  if (hostHidden) {
    if (project.patch.region) projectPatch.host = null;
    else delete projectPatch.host;
  }
  const projectChanged = Object.keys(projectPatch).length > 0;
  // A hidden host is never sent, so a change to it elsewhere (or our own save
  // clearing it) is nothing to resolve.
  const conflicts = [
    ...form.conflicts.filter((field) => field !== 'audienceRoot' || filteredOrganisations),
    ...activity.conflicts,
    ...project.conflicts.filter((field) => !(hostHidden && field === 'host')),
  ];
  const conflict = conflicts.length > 0;
  const isAnalytics = MAPPINGS[mapping].family === 'analytics';
  const memberWarehouse = isMemberWarehouse(mapping);
  const missingMergeTopic = memberWarehouse && markMerges && !topics.includes('member.merged');
  const mergeSettingChanged = memberWarehouse && form.patch.markMerges !== undefined;
  const connectionReady =
    analyticsConnection.isSuccess &&
    analyticsConnection.data.id === connectionId &&
    !analyticsConnection.isFetching;

  // While creating, mapping changes must not remount the focused picker
  // or the audience control. Only the detail page has a fixed destination.
  const warehouseDetail = sink !== undefined && memberWarehouse;
  const title = sink === undefined ? `New ${FAMILY_LABEL[family]}` : 'Edit sink';
  const audience = (
    <Field label="About">
      <Select
        disabled={busy}
        value={segmentId}
        aria-label="About"
        onChange={(e) => form.change('segmentId', e.target.value)}
      >
        {savedFilter && <option value={SAVED_FILTER}>a saved filter</option>}
        <option value="">
          {subject === 'organisation' ? 'every organization' : 'everybody in the community'}
        </option>
        {subject === 'organisation' && (
          <option value={ORGANISATION_FILTER}>organizations matching a filter</option>
        )}
        <HeldOption
          value={missingSegment ? segmentId : ''}
          choices={audienceSegments.map((s) => s.id)}
          loaded={segments.isSuccess}
          unavailable="Saved segment unavailable"
        />
        {audienceSegments.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </Select>
    </Field>
  );
  const fields = (
    <div
      className={warehouseDetail ? 'grid gap-4 @min-[480px]:grid-cols-2' : 'flex flex-wrap gap-3'}
    >
      <Field label="Call it">
        <TextInput
          disabled={busy}
          value={name}
          onChange={(e) => form.change('name', e.target.value)}
          placeholder={`Champions → ${vendorLabel(mapping)}`}
          aria-label="Call it"
          className={warehouseDetail ? undefined : 'w-[240px]'}
        />
      </Field>

      {warehouseDetail && audience}
      <Field label="Write to">
        <Select
          value={mapping}
          aria-label="Write to"
          disabled={busy || sink !== undefined}
          onChange={(e) => {
            const next = e.target.value as SinkMappingId;
            setMapping(next);
            onProviderChange?.(mappingPiece(next));
            form.change('markMerges', false);
            project.reset();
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
              form.change(
                'topics',
                topicsFor(to, next).map((t) => t.id),
              );
            // A connection to another vendor cannot carry the new mapping.
            if (mappingPiece(next) !== mappingPiece(mapping)) setConnectionId('');
            // A segment is a list of people, so it cannot be an organisation
            // sink's audience.
            if (
              (to === 'organisation') !== (subject === 'organisation') &&
              segmentId !== SAVED_FILTER
            )
              form.change('segmentId', '');
          }}
        >
          {offered.map((id) => (
            <option key={id} value={id}>
              {MAPPINGS[id].label}
            </option>
          ))}
        </Select>
      </Field>

      {unavailable ? (
        <Field label="Through" as="div">
          <p role="status" className="max-w-[360px] py-2 text-base text-ink">
            {vendorLabel(mapping)} isn’t available on this instance: its network transport isn’t
            allowed by the instance’s security policy.
          </p>
        </Field>
      ) : noConnection ? (
        <Field label="Through" as="div">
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
        </Field>
      ) : (
        <Field label="Through">
          <Select
            value={connectionId}
            aria-label="Through"
            disabled={busy || sink !== undefined}
            onChange={(e) => {
              form.change('markMerges', false);
              setConnectionId(e.target.value);
            }}
          >
            <option value="">Choose a connection</option>
            <HeldOption
              value={connectionId}
              choices={usable.map((c) => c.id)}
              loaded={connections.isSuccess}
              unavailable="Saved connection unavailable"
            />
            {usable.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        </Field>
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
          <Checkbox
            key={topic.id}
            label={topic.label}
            disabled={busy}
            checked={topics.includes(topic.id)}
            onChange={({ target: { checked } }) =>
              form.change('topics', (current) =>
                checked ? [...current, topic.id] : current.filter((t) => t !== topic.id),
              )
            }
          />
        ))}
      </div>
    </fieldset>
  );
  const changed =
    form.dirty ||
    mapping !== initial.mapping ||
    connectionId !== initial.connectionId ||
    (subject === 'activity' && activity.dirty) ||
    projectChanged;

  return (
    <div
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
              form.change('audienceRoot', next);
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
                : `${counted(preview.count, 'organization')} match.`}
            </p>
          )}
          {previewProblem && <ErrorLine>{previewProblem}</ErrorLine>}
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
        <Checkbox
          label="Send workflow runs and outreach"
          description={WORKFLOW_BACKFILL}
          checked={analytics.workflow_events}
          disabled={busy}
          onChange={(e) => activity.change('workflow_events', e.target.checked)}
        />
      )}
      {mapping.endsWith('-activities') && (
        <Checkbox
          label="Include activity titles"
          description="Titles travel only when this option and Include personal data in events are on. Message text never travels."
          checked={analytics.include_titles}
          disabled={busy || !personal}
          onChange={(e) => activity.change('include_titles', e.target.checked)}
        />
      )}
      {isAnalytics && (
        <fieldset className="flex flex-col gap-3 text-fine">
          <legend>{mappingLabel(mapping)} settings</legend>
          <Field label="Project region">
            <Select
              aria-label={`${mappingLabel(mapping)} region`}
              value={project.values.region}
              disabled={busy || !connectionReady}
              onChange={(e) => project.change('region', e.target.value)}
            >
              <option value="us">United States</option>
              <option value="eu">European Union</option>
              {mapping === 'mixpanel' && <option value="in">India</option>}
              {mapping === 'posthog' && <option value="custom">Self-hosted</option>}
            </Select>
          </Field>
          {mapping === 'posthog' && (
            <>
              {project.values.region === 'custom' && (
                <Field
                  label="Custom HTTPS origin"
                  hint="Use an HTTPS origin. Private addresses are blocked by default."
                >
                  <TextInput
                    aria-label="PostHog host"
                    value={project.values.host}
                    disabled={busy || !connectionReady}
                    onChange={(e) => project.change('host', e.target.value)}
                    placeholder="https://posthog.example.com"
                  />
                </Field>
              )}
              <Field label="Project ID">
                <TextInput
                  aria-label="PostHog project ID"
                  value={project.values.projectId}
                  disabled={busy || !connectionReady}
                  onChange={(e) => project.change('projectId', e.target.value)}
                />
              </Field>
            </>
          )}
          {mapping === 'segment' && (
            <Field label="Deletion scope">
              <Select
                value={project.values.regulationType}
                disabled={busy || !connectionReady}
                onChange={(e) => project.change('regulationType', e.target.value)}
              >
                <option value="DELETE_ONLY">Segment and supported destinations</option>
                <option value="DELETE_INTERNAL">Segment only</option>
              </Select>
            </Field>
          )}
          <p className="text-muted">
            Region belongs to the connection. Changing it requires verification again for sinks
            using that connection.
          </p>
          {connectionId && analyticsConnection.isError && (
            <ErrorLine onRetry={() => void analyticsConnection.refetch()}>
              Could not load the connection settings.
            </ErrorLine>
          )}
          <Field label="User ID">
            <Select
              disabled={busy}
              aria-label={`${mappingLabel(mapping)} user key`}
              value={analytics.user_key.startsWith('custom_field:') ? 'custom' : analytics.user_key}
              onChange={(e) =>
                activity.change(
                  'user_key',
                  e.target.value === 'custom' ? 'custom_field:product_id' : e.target.value,
                )
              }
            >
              <option value="verified_email">Verified primary email</option>
              <option value="member_id">Datum member ID</option>
              <option value="custom">Custom field</option>
            </Select>
          </Field>
          {analytics.user_key.startsWith('custom_field:') && (
            <Field label="Custom field key">
              <TextInput
                disabled={busy}
                value={analytics.user_key.slice(13)}
                onChange={(e) => activity.change('user_key', `custom_field:${e.target.value}`)}
              />
            </Field>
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
              ? 'Verify does not check the write key. Erasures wait until the connection has a Public API token. A receipt means Segment accepted the request, not that it ingested each event.'
              : mapping === 'mixpanel'
                ? 'Verify does not test event import. Groups require the paid Group Analytics add-on. Register the group key in project settings first.'
                : mapping === 'posthog'
                  ? 'Verify does not check the project API key. Groups require the paid Group Analytics add-on.'
                  : 'Groups require the paid Accounts add-on.'}
          </p>
          <Field label="Event format">
            <Select
              value={analytics.event_format}
              disabled={busy}
              onChange={(e) =>
                activity.change('event_format', e.target.value as 'classic' | 'descriptive')
              }
            >
              <option value="descriptive">Descriptive</option>
              <option value="classic">Classic</option>
            </Select>
          </Field>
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
            <ErrorLine>
              Changing the format affects newly queued events only. Update saved charts to include
              both sets of names.
            </ErrorLine>
          )}
          <Field label="Missing user ID">
            <Select
              disabled={busy}
              value={analytics.missing_key}
              onChange={(e) =>
                activity.change('missing_key', e.target.value as 'skip' | 'member_id')
              }
            >
              <option value="skip">Skip the member</option>
              <option value="member_id">Use Datum member ID</option>
            </Select>
          </Field>
          {(
            [
              ['lowercase_email', 'Lowercase email IDs'],
              ['include_titles', 'Include activity titles'],
              ['groups', 'Send organization groups'],
              ['segment_events', 'Track segment entries and departures'],
              ['outcome_tests', 'Send Outcomes test groups and results'],
              ['workflow_events', 'Send workflow runs and outreach', WORKFLOW_BACKFILL],
            ] as const
          ).map(([key, label, description]) => (
            <Checkbox
              key={key}
              label={label}
              description={description}
              checked={analytics[key]}
              disabled={busy || (key === 'include_titles' && !personal)}
              onChange={(e) => activity.change(key, e.target.checked)}
            />
          ))}
          {analytics.outcome_tests && (
            <p className="text-muted">
              Run a backfill to include people who already joined a test.
              {segmentId !== '' &&
                ' This sink selects an audience. If a test changes who is in it, the results are wrong.'}
            </p>
          )}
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
            onChange={(checked) => form.change('markMerges', checked)}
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

      {conflict && (
        <div className="flex flex-col items-start gap-2">
          <EditConflicts
            conflicts={conflicts}
            labels={{
              name: 'Name',
              audienceRoot: 'Audience',
              segmentId: 'Audience',
              markMerges: 'Mark merged records',
              topics: 'Topics',
              projectId: 'Project ID',
              host: 'Project host',
              region: 'Project region',
              user_key: 'User ID',
              lowercase_email: 'Lowercase email IDs',
              groups: 'Send organization groups',
              group_type: 'Group type',
              segment_events: 'Track segment entries and departures',
              outcome_tests: 'Send Outcomes test groups and results',
              missing_key: 'Missing user ID',
              event_format: 'Event format',
              workflow_events: 'Send workflow runs and outreach',
              include_titles: 'Include activity titles',
              regulationType: 'Deletion policy',
            }}
            disabled={busy}
            reset={() => {
              form.resetConflicts();
              activity.resetConflicts();
              project.resetConflicts();
            }}
          />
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
            conflict ||
            (missingSegment && segmentId !== saved.segmentId) ||
            (isAnalytics && !connectionReady) ||
            (isAnalytics &&
              !personal &&
              (analytics.user_key === 'verified_email' || analytics.include_titles)) ||
            (filteredOrganisations &&
              (!audienceFilter ||
                !filterIsReady(audienceFilter) ||
                preview?.filter !== encodedAudience)) ||
            name === '' ||
            missingMergeTopic ||
            topics.length === 0 ||
            (sink === undefined && !usable.some((c) => c.id === connectionId))
          }
          onClick={async () => {
            if (isAnalytics && projectChanged) {
              try {
                await regionWrite.mutateAsync({
                  id: connectionId,
                  value: projectPatch,
                  base: analyticsConnection.data?.config ?? {},
                });
                project.clearSubmitted();
              } catch (err) {
                toast({ message: message(err), tone: 'error' });
                return;
              }
            }
            // PATCH replaces config, topics and audience wholesale. Submit
            // edited groups only, with untouched settings from the latest read.
            const draft = {
              ...(mergeSettingChanged ? { config: { mark_merges: markMerges } } : {}),
              ...(subject === 'activity' && (!sink || activity.dirty)
                ? {
                    config:
                      MAPPINGS[mapping].family === 'warehouse'
                        ? {
                            include_titles: analytics.include_titles,
                            workflow_events: analytics.workflow_events,
                          }
                        : analytics,
                  }
                : {}),
              ...(!sink || form.patch.topics ? { topics } : {}),
              ...(filteredOrganisations && audienceFilter
                ? { audienceFilter }
                : segmentId === SAVED_FILTER || (sink && segmentId === saved.segmentId)
                  ? {}
                  : { segmentId }),
            };
            const done = {
              onError: (err: unknown) => toast({ message: message(err), tone: 'error' as const }),
              onSuccess: () => {
                form.clearSubmitted();
                activity.clearSubmitted();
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
              create.mutate({ ...draft, name, mapping, connectionId }, done);
            } else {
              update.mutate(
                { id: sink.id, saved: sink, ...(name !== saved.name ? { name } : {}), ...draft },
                done,
              );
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
            <TextInput
              disabled={busy}
              value={member}
              onChange={(e) => setMember(e.target.value)}
              placeholder={testIdLabel}
              aria-label={testIdLabel}
              className="w-[280px] max-w-full"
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
