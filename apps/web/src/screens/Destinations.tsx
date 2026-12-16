/**
 * Settings → Destinations: one list of everywhere this community is sent.
 *
 * Event destinations (webhooks and queues through the delivery service, ADR
 * 0017) and sinks (CRM and warehouse records, ADR 0031) are different machines
 * and the same question to the person reading — "where does our data go, and
 * is it getting there?" — so they share one list, one row shape and one "Add
 * destination" menu. Each row opens its own detail view.
 *
 * Credentials live only in the current form or a one-time result.
 */

import { isMemberWarehouse } from '@ocmgr/connector-catalogue/browser';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { ApiError, api, type Json200, type SinkMappingId, unwrap } from '../api/client.js';
import {
  changeDestination,
  type DestinationDetail,
  retryDelivery,
  useAttempts,
  useDestination,
} from '../api/destinations.js';
import { useEventSubscriptions } from '../api/event-subscriptions.js';
import {
  useDeliveryEvents,
  useDeliveryStatus,
  useScreenAttempts,
  useScreenSinkDeliveries,
} from '../api/queries/delivery-screen.js';
import {
  useConnections,
  useDestinations,
  useEvents,
  useSetWorkspaceSettings,
  useSinks,
  useWorkspaceSettings,
} from '../api/queries.js';
import { useScreenRequest, useScreenScope } from '../api/screen-request.js';
import { useCopyText } from '../lib/clipboard.js';
import { docsUrl } from '../lib/docs.js';
import { webHref } from '../lib/href.js';
import { dayMonthYear } from '../lib/language.js';
import { ago } from '../lib/since.js';
import { Confirm } from '../ui/Confirm.js';
import { LogCell, LogRow, LogTable, ResultDot, Segmented } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import { ChevronDown, Control, cx, Panel, SWITCH_KNOB, SWITCH_TRACK } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';
import { grouped, usePhone } from '../ui/Shell.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { DestinationForm, RoutineHelp } from './DestinationForm.js';
import {
  ActionMenu,
  ADD_SINK_PREFIX,
  DeliveryCard,
  FAMILY_LABEL,
  IconTile,
  type MenuAction,
  mappingForConnectionKind,
  RowMenu,
  type RowStatus,
  SINK_PREFIX,
  type SinkFamily,
  SinkForm,
  SinkPage,
  SinkRow,
  StatusPill,
  sinkDestination,
  toneText,
  WebhookIcon,
} from './Sinks.js';
import './plumbing-mobile.css';
import { EventSubscriptions } from './settings/event-subscriptions.js';

const message = (err: unknown): string =>
  err instanceof Error ? err.message : 'That did not go through.';
const inputClass =
  'w-full rounded-control border border-rule bg-ground px-3 py-2 text-cell text-ink';
const EVENTS_DOCS = docsUrl('self-hosting/profiles', 'event-delivery');

type Destination = NonNullable<ReturnType<typeof useDestinations>['data']>['destinations'][number];
type CatalogueTopic = NonNullable<Parameters<typeof useDeliveryEvents>[0]['topic']>;
type Adding =
  | { kind: 'event'; type: string }
  | { kind: 'sink'; family: SinkFamily; mapping?: SinkMappingId; connectionId?: string }
  | null;

export function Destinations({ isOwner }: { isOwner: boolean }) {
  const [attemptsSince] = useState(() => new Date(Date.now() - 7 * 86400000).toISOString());
  const destinations = useDestinations();
  const agentSubscriptions = useEventSubscriptions();
  const sinks = useSinks(true);
  const [topic, setTopic] = useState('');
  const events = useDeliveryEvents({
    limit: 5,
    ...(topic.endsWith('.*')
      ? { topic_prefix: topic.slice(0, -1) }
      : topic
        ? { topic: topic as CatalogueTopic }
        : {}),
  });
  const topics = useEvents(5);
  const search = useSearch({ from: '/settings' });
  const [adding, setAdding] = useState<Adding>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const cache = useQueryClient();
  const portal = useScreenRequest(async () => {
    const { url } = unwrap(await api.POST('/v1/destinations/portal', { body: {} }));
    const href = webHref(url);
    if (!href) throw new Error('The delivery portal returned an invalid URL.');
    return { url: href };
  });
  const refresh = () => {
    void cache.invalidateQueries({ queryKey: ['destinations'] });
  };
  const configured = destinations.data?.configured === true;
  const hosted = destinations.data?.hosted === true;
  /*
   * The queue and stream types the menu may offer. `useDestinationTypes`'s own
   * key, read here only once delivery is on: an instance without the events
   * profile has no types to offer and nothing to ask.
   */
  const types = useQuery({
    queryKey: ['destination-types'],
    retry: false,
    queryFn: async () => unwrap(await api.GET('/v1/destinations/types', {})),
  });
  /*
   * `?destination=add:<connectionId>` is where "Add a destination through it →"
   * lands after somebody connects Amplitude, Snowflake or Salesforce: the sink
   * form opens on that connection, and the URL goes back to the list.
   */
  const addThrough = search.destination?.startsWith(ADD_SINK_PREFIX)
    ? search.destination.slice(ADD_SINK_PREFIX.length)
    : undefined;
  const detail = addThrough === undefined ? search.destination : undefined;
  const memberWarehouseDetail =
    detail?.startsWith(SINK_PREFIX) &&
    sinks.data?.sinks.some(
      (sink) => detail === sinkDestination(sink.id) && isMemberWarehouse(sink.mapping),
    );
  const connections = useConnections();
  const navigate = useNavigate();
  useEffect(() => {
    if (addThrough === undefined || !connections.data) return;
    const connection = connections.data.connections.find((c) => c.id === addThrough);
    const start = connection && mappingForConnectionKind(connection.connector ?? connection.kind);
    if (start)
      setAdding({
        kind: 'sink',
        family: start.family,
        mapping: start.mapping,
        connectionId: addThrough,
      });
    void navigate({ to: '/settings', search: { section: 'destinations' }, replace: true });
  }, [addThrough, connections.data, navigate]);

  const eventTypes: MenuAction[] = [
    {
      heading: 'Events',
      label: 'Webhook',
      disabled: !configured || secret !== null || adding !== null,
      ...(configured ? {} : { title: "Delivery isn't switched on yet." }),
      onSelect: () => setAdding({ kind: 'event', type: 'webhook' }),
    },
    {
      label: 'Claude routine',
      disabled: secret !== null || adding !== null,
      onSelect: () => setAdding({ kind: 'event', type: 'claude_routine' }),
    },
    // Under deny the service lists only the transports the egress boundary
    // covers; of those, Hookdeck stays off the menu (CLI and API only).
    ...(configured && types.data
      ? types.data.types
          .filter(
            (t) =>
              t.type !== 'webhook' &&
              t.type !== 'claude_routine' &&
              (types.data.webhooksOnly === false || t.type !== 'hookdeck'),
          )
          .map((t) => ({
            label: t.label,
            disabled: secret !== null || adding !== null,
            onSelect: () => setAdding({ kind: 'event', type: t.type }),
          }))
      : []),
  ];
  const addItems: MenuAction[] = [
    ...eventTypes,
    {
      heading: 'Records',
      label: FAMILY_LABEL.crm,
      disabled: adding !== null,
      onSelect: () => setAdding({ kind: 'sink', family: 'crm' }),
    },
    {
      label: FAMILY_LABEL.warehouse,
      disabled: adding !== null,
      onSelect: () => setAdding({ kind: 'sink', family: 'warehouse' }),
    },
    {
      label: FAMILY_LABEL.analytics,
      disabled: adding !== null,
      onSelect: () => setAdding({ kind: 'sink', family: 'analytics' }),
    },
    ...(configured && !hosted
      ? [
          {
            heading: 'Delivery',
            label: 'Open delivery portal',
            disabled: portal.isPending,
            onSelect: () => void portal.run(undefined),
          },
        ]
      : []),
  ];

  // Archived destinations keep their history, so they stay readable, but apart
  // from the live ones.
  const archivedDestinations = (destinations.data?.destinations ?? []).filter(isArchived);
  const archivedSinks = (sinks.data?.sinks ?? []).filter((s) => s.archivedAt);
  const rows = [
    ...(destinations.data?.destinations ?? [])
      .filter((d) => !isArchived(d))
      .map((d) => ({ kind: 'event' as const, d })),
    ...(sinks.data?.sinks ?? [])
      .filter((s) => !s.archivedAt)
      .map((s) => ({ kind: 'sink' as const, s })),
  ];

  return (
    <section className="plumbing-settings-page flex flex-col gap-6">
      <SettingsLeaveGuard dirty={false} secret={secret !== null || portal.data !== undefined} />
      {!memberWarehouseDetail && (
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="flex flex-col gap-1.5">
            <h2 className="text-title-m font-semibold md:text-section md:tracking-normal">
              Destinations
            </h2>
            <Tooltip
              content="Send community events and records to your own tools."
              docsHref={docsUrl('events/destinations')}
            >
              <span>
                <span className="hidden md:inline text-fine text-muted">Events and records</span>
                <span className="text-base text-muted md:hidden">
                  Where member and activity changes are sent
                </span>
              </span>
            </Tooltip>
          </div>
          {isOwner && detail === undefined && (
            <ActionMenu
              label={
                <>
                  Add destination
                  <ChevronDown />
                </>
              }
              items={addItems}
              triggerClassName="pressable inline-flex h-8 min-h-0! items-center gap-1.5 rounded-control bg-accent px-3 text-base font-semibold text-on-accent hover:opacity-90"
            />
          )}
        </div>
      )}

      {portal.data && (
        <a
          href={portal.data.url}
          target="_blank"
          rel="noreferrer"
          className="text-cell text-accent-text hover:underline"
        >
          Continue to delivery portal ↗
        </a>
      )}
      {portal.error && (
        <p role="alert" className="text-cell">
          {message(portal.error)} {portal.error instanceof ApiError ? portal.error.hint : null}
        </p>
      )}

      {detail === undefined && (
        <DeliveryStatus
          isOwner={isOwner}
          destinations={destinations}
          events={events}
          sinks={sinks}
          since={attemptsSince}
        />
      )}

      {secret !== null && <Secret value={secret} dismiss={() => setSecret(null)} />}

      {detail?.startsWith(SINK_PREFIX) ? (
        <SinkPage id={detail.slice(SINK_PREFIX.length)} isOwner={isOwner} />
      ) : detail !== undefined && destinations.isPending ? (
        <p className="text-cell text-muted">Checking…</p>
      ) : detail !== undefined && (configured || detail.startsWith('cr_')) ? (
        <DestinationPage
          key={detail}
          id={detail}
          isOwner={isOwner}
          onSecret={setSecret}
          secretPending={secret !== null}
        />
      ) : (
        <>
          {adding?.kind === 'event' && (
            <DestinationForm
              key={adding.type}
              type={adding.type}
              onClose={() => setAdding(null)}
              onSaved={(value) => {
                if (value !== undefined) setSecret(value);
                setAdding(null);
                refresh();
              }}
            />
          )}
          {adding?.kind === 'sink' && (
            <SinkForm
              key={`${adding.family}:${adding.connectionId ?? ''}`}
              family={adding.family}
              {...(adding.mapping ? { initialMapping: adding.mapping } : {})}
              {...(adding.connectionId ? { initialConnectionId: adding.connectionId } : {})}
              onClose={() => setAdding(null)}
            />
          )}

          {destinations.error && (
            <Panel className="flex-row items-center justify-between gap-3 px-4 py-3">
              <p role="alert" className="text-cell">
                {message(destinations.error)}
              </p>
              <Control onClick={() => void destinations.refetch()}>Try again</Control>
            </Panel>
          )}
          {sinks.error && (
            <p role="alert" className="text-cell">
              {message(sinks.error)}
            </p>
          )}

          <div className="flex flex-col gap-2.5">
            <div className="flex items-baseline justify-between gap-3">
              <h3 className="text-section font-semibold">
                Connected{' '}
                <span className="text-base font-normal text-muted">
                  ·{' '}
                  {destinations.isPending || sinks.isPending
                    ? '—'
                    : rows.length + (agentSubscriptions.data?.subscriptions.length ?? 0)}
                </span>
              </h3>
              <span className="hidden md:inline text-fine text-muted">
                Delivered vs failed, last 7 days
              </span>
            </div>
            <div className="plumbing-destination-rows grid grid-cols-1 gap-0 md:gap-4 xl:grid-cols-2">
              {rows.map((row) =>
                row.kind === 'event' ? (
                  <EventDestinationRow
                    key={`event-${row.d.id}`}
                    destination={row.d}
                    isOwner={isOwner}
                    onSecret={setSecret}
                    secretPending={secret !== null}
                  />
                ) : (
                  <SinkRow key={`sink-${row.s.id}`} sink={row.s} isOwner={isOwner} />
                ),
              )}
              {(destinations.isPending || sinks.isPending) && (
                <>
                  <DeliverySkeleton label="Loading destinations" />
                  <DeliverySkeleton label="Loading destination cards" />
                </>
              )}
            </div>
            {!destinations.isPending &&
              !sinks.isPending &&
              !destinations.error &&
              !sinks.error &&
              (agentSubscriptions.data?.subscriptions.length ?? 0) === 0 &&
              rows.length === 0 && <p className="text-cell text-muted">No destinations yet.</p>}
            {archivedDestinations.length + archivedSinks.length > 0 && (
              <details className="flex flex-col gap-2.5">
                <summary className="cursor-pointer text-fine text-muted">
                  Archived · {archivedDestinations.length + archivedSinks.length}
                </summary>
                <div className="mt-2.5 grid grid-cols-1 gap-4 xl:grid-cols-2">
                  {archivedSinks.map((s) => (
                    <SinkRow key={`sink-${s.id}`} sink={s} isOwner={isOwner} />
                  ))}
                  {archivedDestinations.map((d) => (
                    <EventDestinationRow
                      key={`event-${d.id}`}
                      destination={d}
                      isOwner={isOwner}
                      onSecret={setSecret}
                      secretPending={secret !== null}
                    />
                  ))}
                </div>
              </details>
            )}
          </div>
          {(configured || rows.length > 0) && (
            <FailedAttempts
              since={attemptsSince}
              isOwner={isOwner}
              destinations={destinations.data?.destinations ?? []}
              sinks={sinks.data?.sinks ?? []}
              configured={configured}
            />
          )}
          <EventSubscriptions owner={isOwner} view="destinations" />
          <RecentEvents
            events={events}
            topics={topics.data?.events.map((e) => e.topic) ?? []}
            topic={topic}
            onTopic={setTopic}
          />
          <PersonalData isOwner={isOwner} />
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Event destinations
// ---------------------------------------------------------------------------

/** "hooks.lattice.dev" for a row's name, "hooks.lattice.dev/ocmgr" for its line. */
const host = (target: string | null): string | undefined => {
  if (target === null) return undefined;
  try {
    return new URL(target).host || undefined;
  } catch {
    return undefined;
  }
};
const isArchived = (d: Pick<Destination, 'archivedAt'>): boolean =>
  d.archivedAt !== null && d.archivedAt !== undefined;
const destinationStatus = (d: DestinationDetail): RowStatus =>
  isArchived(d)
    ? 'archived'
    : d.disabledAt !== null
      ? 'off'
      : (d.recentFailures ?? 0) > 0 || d.lastAttemptStatus === 'failed'
        ? 'failing'
        : 'active';

const destinationLast = (d: DestinationDetail): { text: string; tone: 'muted' | 'danger' } =>
  isArchived(d)
    ? { text: 'Archived. Enable it to deliver again.', tone: 'muted' }
    : d.disabledAt !== null
      ? {
          text: d.held
            ? `Disabled. Up to ${d.held.count} events held. Events older than 72 hours won't be kept.`
            : 'Disabled. No new deliveries will be sent.',
          tone: 'muted',
        }
      : destinationHealth(d);
const destinationHealth = (d: DestinationDetail): { text: string; tone: 'muted' | 'danger' } =>
  d.deliveryDegraded
    ? { text: 'Delivery history is temporarily unavailable.', tone: 'muted' }
    : d.failureReason
      ? { text: d.failureReason, tone: 'danger' }
      : d.lastDeliveredAt
        ? { text: `Last delivered ${ago(d.lastDeliveredAt)}`, tone: 'muted' }
        : (d.recentFailures ?? 0) > 0
          ? {
              text: `${d.recentFailures} recent failure${d.recentFailures === 1 ? '' : 's'}`,
              tone: 'danger',
            }
          : d.lastAttemptStatus === 'failed'
            ? { text: 'Last attempt failed', tone: 'danger' }
            : d.lastAttemptStatus === 'success'
              ? { text: 'Delivering', tone: 'muted' }
              : { text: 'Awaiting events', tone: 'muted' };

/**
 * Enable, disable, rotate and archive — the same four for the row's `···` and
 * the detail view's buttons. Archive and rotate go through `Confirm`.
 */
function useDestinationActions(
  d: Pick<Destination, 'id' | 'type' | 'disabledAt' | 'archivedAt' | 'held'> | undefined,
  {
    onSecret,
    secretPending,
    onChanged,
  }: { onSecret: (value: string) => void; secretPending: boolean; onChanged?: () => void },
) {
  const cache = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<'delete' | 'rotate' | 'enable' | null>(null);
  const [archived, setArchived] = useState(false);
  const currentScreen = useScreenScope();
  const act = async (
    action: 'enable' | 'disable' | 'delete' | 'rotate',
    held?: 'deliver' | 'skip',
  ) => {
    if (d === undefined) return;
    setBusy(true);
    try {
      const result = await changeDestination(d.id, action, held);
      if (!currentScreen()) return;
      if ('signingSecret' in result) onSecret(result.signingSecret);
      void cache.invalidateQueries({ queryKey: ['destinations'] });
      onChanged?.();
      setConfirm(null);
      if (action === 'delete') setArchived(true);
    } catch (err) {
      if (currentScreen()) toast({ message: message(err), tone: 'error' });
    } finally {
      if (currentScreen()) setBusy(false);
    }
  };
  const actions: MenuAction[] =
    d === undefined
      ? []
      : [
          {
            label: d.disabledAt ? 'Enable' : 'Disable',
            disabled: busy,
            onSelect: () =>
              d.disabledAt && d.type !== 'claude_routine'
                ? setConfirm('enable')
                : void act(d.disabledAt ? 'enable' : 'disable'),
          },
          ...(d.type === 'webhook'
            ? [
                {
                  label: 'Rotate signing secret',
                  disabled: busy || secretPending,
                  onSelect: () => setConfirm('rotate'),
                },
              ]
            : []),
          // Already archived: Enable is the way back, and archiving twice is nothing.
          ...(isArchived(d)
            ? []
            : [
                {
                  label: 'Archive destination',
                  disabled: busy,
                  onSelect: () => setConfirm('delete' as const),
                },
              ]),
        ];
  const dialogs =
    confirm === 'enable' ? (
      <Overlay title="Deliver held events?" onClose={() => setConfirm(null)} width="max-w-[480px]">
        <p className="text-base leading-5 text-muted">
          Up to {d?.held?.count ?? 0} events were held while this destination was off
          {d?.held?.oldestAt ? ` (oldest ${ago(d.held.oldestAt)})` : ''}. Deliver them, or skip?
          Events older than 72 hours won't be kept. Events already attempted are excluded before
          sending. Skip: events created while it was disabled are never delivered to it. A retry of
          an earlier event, already scheduled before you disabled it, may still complete. Skip is
          final.
        </p>
        <div className="flex justify-end gap-2">
          <Control variant="ghost" disabled={busy} onClick={() => setConfirm(null)}>
            Cancel
          </Control>
          <Control disabled={busy} onClick={() => void act('enable', 'skip')}>
            Skip held events
          </Control>
          <Control variant="solid" disabled={busy} onClick={() => void act('enable', 'deliver')}>
            Deliver held events
          </Control>
        </div>
      </Overlay>
    ) : (
      confirm && (
        <Confirm
          title={confirm === 'delete' ? 'Archive this destination?' : 'Rotate the signing secret?'}
          action={confirm === 'delete' ? 'Archive and keep history' : 'Rotate secret'}
          busy={busy}
          onClose={() => setConfirm(null)}
          onConfirm={() => void act(confirm)}
        >
          {confirm === 'delete'
            ? 'Delivery will stop. The destination and its history remain available, and you can enable it again.'
            : 'The next delivery uses the new key. Save the new secret into your receiver, then retry deliveries that failed during the change.'}
        </Confirm>
      )
    );
  return { actions, dialogs, busy, setBusy, archived };
}

function EventDestinationRow({
  destination: d,
  isOwner,
  onSecret,
  secretPending,
}: {
  destination: Destination;
  isOwner: boolean;
  onSecret: (value: string) => void;
  secretPending: boolean;
}) {
  const { actions, dialogs, busy } = useDestinationActions(d, { onSecret, secretPending });
  return (
    <DeliveryCard
      name={host(d.target) ?? d.target ?? d.id}
      {...(host(d.target) !== undefined && d.target !== null ? { subtitle: d.target } : {})}
      status={destinationStatus(d)}
      last={destinationLast(d)}
      destination={d.id}
      kind={d.type === 'claude_routine' ? 'Claude routine' : d.type}
      topics={d.topics}
      stats={d.deliveryStats}
      enabled={d.disabledAt === null}
      disabled={!isOwner || busy}
      onToggle={() => actions[0]?.onSelect()}
      menu={isOwner ? <RowMenu name={host(d.target) ?? d.id} items={actions} /> : undefined}
    >
      <SettingsLeaveGuard dirty={false} pending={busy} />
      {d.type === 'claude_routine' && (
        <p className="text-fine text-muted">Datum starts runs in Claude</p>
      )}
      {dialogs}
    </DeliveryCard>
  );
}

function Secret({ value, dismiss }: { value: string; dismiss: () => void }) {
  const copy = useCopyText();
  return (
    <Panel className="gap-3 p-4">
      <Tooltip
        content="Shown once. Store it in your receiver’s secret settings before dismissing."
        docsHref={docsUrl('events/destinations')}
      >
        <h3 className="text-cell font-semibold">Save your signing secret</h3>
      </Tooltip>
      <code className="break-all rounded-control bg-wash p-3 font-mono text-fine">{value}</code>
      <div className="flex gap-2">
        <Control
          onClick={() => copy(value, 'Copy failed. Select the secret and copy it manually.')}
        >
          Copy secret
        </Control>
        <Control variant="ghost" onClick={dismiss}>
          I’ve saved it
        </Control>
      </div>
    </Panel>
  );
}

function DestinationPage({
  id,
  isOwner,
  onSecret,
  secretPending,
}: {
  id: string;
  isOwner: boolean;
  onSecret: (value: string) => void;
  secretPending: boolean;
}) {
  const phone = usePhone();
  const destination = useDestination(id);
  const navigate = useNavigate();
  const [cursor, setCursor] = useState<string>();
  const attempts = useAttempts(id, cursor);
  const cache = useQueryClient();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const d = destination.data;
  const refresh = () => {
    void cache.invalidateQueries({ queryKey: ['destinations'] });
    void destination.refetch();
    void attempts.refetch();
  };
  const { actions, dialogs, busy, setBusy, archived } = useDestinationActions(d, {
    onSecret,
    secretPending,
    onChanged: refresh,
  });
  /*
   * Archiving returns to the list, where the destination waits under Archived
   * with its history. Leaving is an effect rather
   * than a line in `act` because `SettingsLeaveGuard` blocks every navigation
   * while `pending` is true, and `busy` is still true inside the call: the
   * navigation would be silently swallowed by the guard that exists to protect
   * an unfinished request.
   */
  useEffect(() => {
    if (archived && !busy) void navigate({ to: '/settings', search: { section: 'destinations' } });
  }, [archived, busy, navigate]);
  const [failedOnly, setFailedOnly] = useState(false);
  const [open, setOpen] = useState<string>();
  const rows = (attempts.data?.attempts ?? []).filter(
    (a) => !failedOnly || (a.deliveryStatus ?? a.status) === 'failed',
  );
  const opened = attempts.data?.attempts.find((a) => a.id === open);
  // The single read carries no statistics; the list read beside it does.
  const listed = useDestinations().data?.destinations.find((row) => row.id === id);
  const stats = listed?.deliveryStats;
  const retryButton = (a: Attempt, sheet = false) =>
    isOwner &&
    !a.memberId &&
    !a.organisationId &&
    (!a.deliveryStatus ||
      a.deliveryStatus === 'failed' ||
      (a.id.startsWith('held_') && d?.disabledAt === null)) && (
      <Control
        variant={phone && sheet ? 'accent' : 'outline'}
        className={
          sheet
            ? 'max-md:w-full max-md:min-h-topbar-m max-md:justify-center max-md:rounded-sheet'
            : undefined
        }
        disabled={busy}
        onClick={(e) => {
          e.stopPropagation();
          setBusy(true);
          void retryDelivery(a.eventId, id)
            .then(() => {
              toast({ message: 'Retry requested.' });
              refresh();
            })
            .catch((err) => toast({ message: message(err), tone: 'error' }))
            .finally(() => setBusy(false));
        }}
      >
        {phone && sheet ? 'Retry now' : 'Retry'}
      </Control>
    );
  return (
    <div className="flex flex-col gap-7">
      <SettingsLeaveGuard dirty={false} pending={busy} />
      <div className="flex flex-col gap-3.5">
        <Link
          className="w-fit text-base text-muted hover:text-ink"
          to="/settings"
          search={{ section: 'destinations' }}
        >
          ← Destinations
        </Link>
        {destination.error && <p role="alert">{message(destination.error)}</p>}
        {d && (
          <div className="flex flex-wrap items-center gap-4">
            <IconTile>
              <WebhookIcon />
            </IconTile>
            <div className="flex min-w-0 grow flex-col gap-1">
              <div className="flex min-w-0 items-center gap-2.5">
                <h3 className="truncate text-hero font-semibold text-ink">
                  {host(d.target) ?? d.target ?? d.id}
                </h3>
                <StatusPill status={destinationStatus(d)} />
              </div>
              <span className="truncate text-base text-muted">
                {TYPE_LABEL[d.type] ?? d.type}
                {d.target ? (
                  <>
                    {' · '}
                    <span className="font-mono text-fine">{d.target}</span>
                  </>
                ) : null}
              </span>
            </div>
            {isOwner && (
              <div className="flex flex-wrap items-center gap-2">
                <Control disabled={busy} onClick={() => setEditing(true)}>
                  Edit
                </Control>
                {d.type === 'claude_routine' && (
                  <>
                    <Control
                      disabled={busy || d.disabledAt !== null}
                      onClick={() => {
                        setBusy(true);
                        void api
                          .POST('/v1/destinations/{id}/test', {
                            params: { path: { id } },
                            body: {},
                          })
                          .then(unwrap)
                          .then(() => {
                            toast({
                              message:
                                'Test queued. Open the session from delivery history when it arrives.',
                            });
                            refresh();
                          })
                          .catch((err) => toast({ message: message(err), tone: 'error' }))
                          .finally(() => setBusy(false));
                      }}
                    >
                      Send test
                    </Control>
                    <RoutineHelp label="About sending a test">
                      Starts one labelled test run against your Claude plan. A successful delivery
                      means the run started; open it to check the result.
                    </RoutineHelp>
                  </>
                )}
                {actions.map((action) => (
                  <Control
                    key={action.label}
                    variant={action.label === 'Archive destination' ? 'ghost' : 'outline'}
                    disabled={action.disabled}
                    onClick={action.onSelect}
                  >
                    {action.label}
                  </Control>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      {d && (
        <dl
          aria-label="Key facts"
          className="grid grid-cols-2 overflow-hidden rounded-sheet border border-rule md:grid-cols-4"
        >
          <KeyFact label={stats ? `Delivered, ${stats.windowDays} days` : 'Delivered'}>
            {stats ? grouped(stats.counts.delivered) : '—'}
          </KeyFact>
          <KeyFact label={stats ? `Failed, ${stats.windowDays} days` : 'Recent failures'}>
            {stats
              ? grouped(stats.counts.failed)
              : d.recentFailures === null
                ? '—'
                : grouped(d.recentFailures)}
          </KeyFact>
          <KeyFact label="Last delivered">
            {d.lastDeliveredAt ? ago(d.lastDeliveredAt) : 'Not yet'}
          </KeyFact>
          <KeyFact label="Events">
            {d.topics.includes('*') ? 'All topics' : grouped(d.topics.length)}
          </KeyFact>
        </dl>
      )}
      {d && (
        <p className={cx('-mt-4 text-fine', toneText(destinationLast(d).tone))}>
          {destinationLast(d).text}
        </p>
      )}
      {editing && d && (
        <DestinationForm
          existing={d}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            refresh();
          }}
        />
      )}
      <section aria-label="Deliveries" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h3 className="text-section font-semibold text-ink">Deliveries</h3>
            <Segmented
              label="Show"
              value={failedOnly ? 'failed' : 'all'}
              options={[
                { value: 'all', label: 'All' },
                { value: 'failed', label: 'Failed' },
              ]}
              onChange={(value) => setFailedOnly(value === 'failed')}
            />
          </div>
          <Control disabled={attempts.isFetching} onClick={() => void attempts.refetch()}>
            Refresh
          </Control>
        </div>
        {attempts.error && <p role="alert">{message(attempts.error)}</p>}
        <LogTable
          label="Delivery attempts"
          columns={[
            { label: 'Time', className: 'w-32' },
            { label: 'Event' },
            { label: 'Result', className: 'w-36' },
            { label: 'Response', className: 'w-24' },
            { label: '', className: 'w-40', align: 'right' },
          ]}
          empty={
            attempts.data && rows.length === 0
              ? failedOnly
                ? 'No failed attempts on this page.'
                : 'No attempts yet.'
              : undefined
          }
          footer={
            attempts.data && attempts.data.attempts.length > 0 ? (
              <>
                <span>
                  {rows.length} {rows.length === 1 ? 'attempt' : 'attempts'}
                  {cursor ? ', older page' : ', most recent first'}
                </span>
                <span className="flex gap-4">
                  {cursor && (
                    <button
                      type="button"
                      className="text-accent-text hover:underline"
                      onClick={() => setCursor(undefined)}
                    >
                      Most recent
                    </button>
                  )}
                  {attempts.data.nextCursor && (
                    <button
                      type="button"
                      className="text-accent-text hover:underline"
                      onClick={() => setCursor(attempts.data?.nextCursor)}
                    >
                      Older attempts
                    </button>
                  )}
                </span>
              </>
            ) : undefined
          }
        >
          {rows.map((a) => {
            const sessionUrl = webHref(a.sessionUrl);
            const status = a.deliveryStatus ?? a.status;
            return (
              <LogRow key={a.id} selected={open === a.id} onOpen={() => setOpen(a.id)}>
                <LogCell mono muted>
                  {a.time ? clock(a.time) : 'Pending'}
                </LogCell>
                <LogCell>
                  <button
                    type="button"
                    aria-label={`Inspect attempt ${a.eventId}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpen(a.id);
                    }}
                    className="block max-w-full truncate text-left font-mono text-fine hover:underline"
                  >
                    {a.topic ?? a.eventId}
                  </button>
                  {(a.memberId || a.organisationId || a.manual || a.reason) && (
                    <span className="block truncate text-fine text-muted">
                      {a.memberId || a.organisationId
                        ? 'Sent by hand'
                        : a.manual
                          ? 'Manual retry'
                          : a.reason}
                    </span>
                  )}
                  {a.nextAttemptAt && (
                    <span className="block truncate text-fine text-muted">
                      Next retry: {new Date(a.nextAttemptAt).toLocaleString('en-GB')}
                    </span>
                  )}
                </LogCell>
                <LogCell>
                  <ResultDot
                    tone={
                      status === 'failed'
                        ? 'attention'
                        : status === 'success'
                          ? 'healthy'
                          : 'waiting'
                    }
                  >
                    {capital(status)}
                  </ResultDot>
                </LogCell>
                <LogCell mono muted>
                  {a.code ?? '—'}
                </LogCell>
                <LogCell align="right" className="overflow-visible">
                  <span className="inline-flex items-center gap-3">
                    {sessionUrl && (
                      <a
                        href={sessionUrl}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="text-fine text-accent-text hover:underline"
                      >
                        Open run ↗
                      </a>
                    )}
                    {a.memberId && (
                      <Link
                        to="/members/$id"
                        params={{ id: a.memberId }}
                        onClick={(e) => e.stopPropagation()}
                        className="text-fine text-accent-text hover:underline"
                      >
                        View member
                      </Link>
                    )}
                    {a.organisationId && (
                      <Link
                        to="/organisations/$key"
                        params={{ key: a.organisationId }}
                        onClick={(e) => e.stopPropagation()}
                        className="text-fine text-accent-text hover:underline"
                      >
                        View organization
                      </Link>
                    )}
                    {retryButton(a)}
                  </span>
                </LogCell>
              </LogRow>
            );
          })}
        </LogTable>
      </section>
      {d && (
        <section aria-label="Setup" className="flex flex-col gap-2">
          <h3 className="text-section font-semibold text-ink">Setup</h3>
          <dl className="grid grid-cols-[140px_1fr] gap-x-4 text-base">
            <dt className="border-t border-rule py-2.5 text-fine text-muted">Events</dt>
            <dd className="flex flex-wrap gap-1 border-t border-rule py-2">
              {d.topics.length === 0
                ? 'None'
                : d.topics.map((topic) => (
                    <span
                      key={topic}
                      className="rounded-chip bg-wash px-1.5 py-0.5 font-mono text-fine text-ink"
                    >
                      {topic === '*' ? 'All topics' : topic}
                    </span>
                  ))}
            </dd>
            <dt className="border-t border-rule py-2.5 text-fine text-muted">Delivers to</dt>
            <dd className="break-all border-t border-rule py-2.5 font-mono text-fine">
              {d.target ?? '—'}
            </dd>
            <dt className="border-t border-rule py-2.5 text-fine text-muted">Destination id</dt>
            <dd className="break-all border-t border-rule py-2.5 font-mono text-fine text-muted">
              {d.id}
            </dd>
          </dl>
        </section>
      )}
      {opened && (
        <Overlay
          side
          hideMobileHeading
          title={opened.topic ?? 'Delivery attempt'}
          onClose={() => setOpen(undefined)}
        >
          <section aria-label="Attempt detail" className="flex flex-col gap-4 md:gap-6">
            {phone && (
              <div>
                <h2 className="break-all font-mono text-title">
                  {opened.topic ?? 'Delivery attempt'}
                </h2>
                <p className="mt-1 text-row text-muted">
                  To {d?.target ?? id} · {tries(opened.attemptNumber)}
                  {opened.time ? ` · last ${ago(opened.time)}` : ''}
                </p>
              </div>
            )}
            {(opened.deliveryStatus ?? opened.status) === 'failed' && (
              <div className="flex flex-col gap-1 rounded-sheet md:rounded-panel border border-rule bg-accent-wash md:bg-panel px-4 py-3">
                <span className="text-base font-medium text-ink">This attempt failed</span>
                <span className="text-base text-muted">
                  {opened.reason ?? `Response ${opened.code ?? 'unavailable'}`}
                  {opened.nextAttemptAt
                    ? `. Next retry ${new Date(opened.nextAttemptAt).toLocaleString('en-GB')}.`
                    : ''}
                </span>
              </div>
            )}
            {phone && (
              <div>
                <p className="mb-1.5 text-fine text-muted">Response</p>
                <div className="break-all rounded-panel bg-wash px-3 py-2.5 font-mono text-fine">
                  {opened.code ?? 'unavailable'}
                  <br />
                  {d?.target}
                </div>
              </div>
            )}
            <dl className="hidden md:grid grid-cols-[110px_1fr] gap-x-4 gap-y-2.5 text-base">
              <dt className="text-fine text-muted">Event</dt>
              <dd className="font-mono text-fine">{opened.topic ?? 'No longer in the log'}</dd>
              <dt className="text-fine text-muted">Event id</dt>
              <dd className="break-all font-mono text-fine">{opened.eventId}</dd>
              {opened.attemptNumber !== null && (
                <>
                  <dt className="text-fine text-muted">Attempt</dt>
                  <dd>{opened.attemptNumber}</dd>
                </>
              )}
              <dt className="text-fine text-muted">Result</dt>
              <dd>{capital(opened.deliveryStatus ?? opened.status)}</dd>
              <dt className="text-fine text-muted">Time</dt>
              <dd>{opened.time ? new Date(opened.time).toLocaleString('en-GB') : 'Pending'}</dd>
              <dt className="text-fine text-muted">Response</dt>
              <dd className="font-mono text-fine">{opened.code ?? 'unavailable'}</dd>
              {opened.nextAttemptAt && (
                <>
                  <dt className="text-fine text-muted">Next retry</dt>
                  <dd>{new Date(opened.nextAttemptAt).toLocaleString('en-GB')}</dd>
                </>
              )}
            </dl>
            <div className="flex flex-wrap items-center gap-3">{retryButton(opened, true)}</div>
            {phone && isOwner && d && (
              <Control
                className="w-full min-h-topbar-m justify-center rounded-sheet"
                onClick={() => {
                  setOpen(undefined);
                  setEditing(true);
                }}
              >
                Edit address
              </Control>
            )}
          </section>
        </Overlay>
      )}
      {dialogs}
    </div>
  );
}

const TYPE_LABEL: Record<string, string> = {
  webhook: 'Webhook',
  claude_routine: 'Claude routine',
};

const capital = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

/** One cell of the key facts strip (DESIGN.md rule 6): label above value. */
function KeyFact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 border-rule px-4 py-3 not-last:border-r max-md:even:border-r-0">
      <dt className="text-fine text-muted">{label}</dt>
      <dd className="text-fact font-semibold text-ink">{children}</dd>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Recent events
// ---------------------------------------------------------------------------

const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

/**
 * A sentence for an event, from fields its payload actually carries — a
 * display name, a segment's name, an organisation's name. Nothing is invented:
 * a payload with none of them gets no sentence, and the topic stands alone.
 */
export function eventSummary(topic: string, payload: Record<string, unknown>): string | undefined {
  const profile = (payload.profile ?? {}) as Record<string, unknown>;
  const who = text(profile.name);
  const changed = Array.isArray(payload.changed)
    ? payload.changed.filter((c): c is string => typeof c === 'string').join(', ')
    : '';
  const segment = text(payload.segment_name);
  const org = text(payload.name);
  switch (topic) {
    case 'member.created':
      return who && `${who} joined`;
    case 'member.merged':
      return who && `${who} merged`;
    case 'member.updated':
      return who ? `${who} changed ${changed || 'their record'}` : changed && `Changed ${changed}`;
    case 'segment.member_entered':
      return segment && (who ? `${who} entered ${segment}` : `Entered ${segment}`);
    case 'segment.member_left':
      return segment && (who ? `${who} left ${segment}` : `Left ${segment}`);
    case 'organisation.created':
      return org && `${org} appeared`;
    case 'organisation.updated':
      return org && `${org} changed${changed ? ` ${changed}` : ''}`;
    case 'organisation.dissolved':
      return org && `${org} dissolved`;
    case 'member.tagged':
      return text(payload.tag_name) && `Tagged ${text(payload.tag_name)}`;
    case 'member.untagged':
      return text(payload.tag_name) && `Untagged ${text(payload.tag_name)}`;
    case 'identity.created':
      return text(payload.source) && `New ${text(payload.source)} account`;
    case 'activity.created':
      return text(payload.ref);
    case 'connection.unhealthy':
      return text(payload.reason);
    default:
      return undefined;
  }
}

const clock = (iso: string): string => {
  const at = new Date(iso);
  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    : dayMonthYear(iso);
};

const backlogAge = (seconds: number): string => {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
};

function DeliverySkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      className="flex h-40 flex-col justify-between rounded-panel border border-rule p-4"
    >
      <span className="h-4 w-2/3 bg-wash" />
      <span className="h-8 w-full bg-wash" />
      <span className="h-3 w-1/2 bg-wash" />
    </div>
  );
}
function DeliveryStatus({
  isOwner,
  destinations,
  events,
  sinks,
  since,
}: {
  since: string;
  sinks: ReturnType<typeof useSinks>;
  isOwner: boolean;
  destinations: ReturnType<typeof useDestinations>;
  events: ReturnType<typeof useDeliveryEvents>;
}) {
  const phone = usePhone();
  const failures = useScreenAttempts(
    since,
    true,
    phone &&
      (destinations.data?.configured === true ||
        destinations.data?.destinations.some((d) => d.type === 'claude_routine') === true),
  );
  const sinkFailures = useScreenSinkDeliveries(
    since,
    true,
    phone && (sinks.data?.sinks.length ?? 0) > 0,
  );
  const failureCount =
    (failures.data?.attempts.length ?? 0) + (sinkFailures.data?.deliveries.length ?? 0);
  const failureUnknown =
    destinations.isPending ||
    destinations.isError ||
    sinks.isPending ||
    sinks.isError ||
    ((destinations.data?.configured ||
      destinations.data?.destinations.some((d) => d.type === 'claude_routine')) &&
      (failures.isPending || failures.isError)) ||
    ((sinks.data?.sinks.length ?? 0) > 0 && (sinkFailures.isPending || sinkFailures.isError));
  const ops = useDeliveryStatus(isOwner);
  const published = useDeliveryEvents({ status: 'published', limit: 1 }, isOwner);
  const cache = useQueryClient();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const [replay, setReplay] = useState(false);
  const [notConfigured, setNotConfigured] = useState(false);
  const configured = destinations.data?.configured === true && !notConfigured;
  const data = ops.data?.events;
  const forbidden = ops.error instanceof ApiError && ops.error.code === 'FORBIDDEN';
  const ownerData = isOwner && !ops.isError && data !== undefined;
  const waiting = ownerData ? data.pending + data.unpublished : undefined;
  const loading = destinations.isPending || events.isPending || (isOwner && ops.isPending);
  const failed = events.isError || destinations.isError || (isOwner && ops.isError && !forbidden);
  const state = failed
    ? '—'
    : ownerData && data.delivery?.ok === false
      ? 'Unreachable'
      : configured && events.data?.eventsDeliverySince && (!ownerData || data.delivery?.ok)
        ? 'On'
        : 'Off';
  const oldest = ownerData ? (data.oldestWaitingSeconds ?? data.oldestPendingSeconds) : null;
  const start = useMutation({
    mutationFn: async () => unwrap(await api.POST('/v1/events/delivery/start', { body: {} })),
    onSuccess: (result) => {
      if (!result.configured) setNotConfigured(true);
      if (!result.ok) {
        toast({ message: result.detail ?? "Delivery isn't configured; nothing was sent." });
        return;
      }
      setConfirm(false);
      toast({ message: 'Delivery is on' });
      void cache.invalidateQueries({ queryKey: ['ops'] });
      void cache.invalidateQueries({ queryKey: ['events'] });
      void cache.invalidateQueries({ queryKey: ['destinations'] });
    },
    onError: (error) => toast({ message: message(error), tone: 'error' }),
  });
  const values = [
    ['Delivery', state],
    ['Events waiting', waiting === undefined ? '—' : waiting.toLocaleString('en-GB')],
    ['Oldest waiting', oldest == null ? '—' : backlogAge(oldest)],
    [
      'Last delivered',
      ownerData && !published.isError && published.data?.events[0]?.publishedAt
        ? ago(published.data.events[0].publishedAt)
        : '—',
    ],
  ];
  return (
    <div className="rounded-sheet border border-rule">
      <div className="grid grid-cols-3 divide-x divide-rule md:grid-cols-2 lg:grid-cols-4">
        {values.map(([label, value]) => (
          <div
            key={label}
            className={cx(
              'px-3 md:px-4 py-3',
              (label === 'Delivery' || label === 'Last delivered') && 'hidden md:block',
              // A phone-only fact follows it, so divide-x would draw its right edge.
              label === 'Last delivered' && 'md:border-e-0',
            )}
          >
            <div className="text-fine text-muted">{label}</div>
            {loading ? (
              <div
                role="status"
                className="mt-1 h-6 w-16 bg-wash"
                aria-label={`Loading ${label}`}
              />
            ) : (
              <div
                className={cx(
                  'mt-1 flex items-center gap-2 text-fact font-semibold tabular-nums',
                  value === '—' && 'text-muted',
                )}
              >
                {label === 'Delivery' && value !== '—' && (
                  <span
                    aria-hidden="true"
                    className={cx(
                      'size-2 rounded-chip',
                      state === 'On'
                        ? 'bg-healthy'
                        : state === 'Unreachable'
                          ? 'bg-danger'
                          : 'border border-muted',
                    )}
                  />
                )}
                {state === 'Unreachable' && label === 'Delivery' ? (
                  <Tooltip
                    content={data?.delivery?.detail ?? 'The delivery service is unreachable.'}
                    docsHref={EVENTS_DOCS}
                  >
                    <span className="text-danger">{value}</span>
                  </Tooltip>
                ) : (
                  value
                )}
              </div>
            )}
          </div>
        ))}
        <div className="px-3 py-3 md:hidden">
          <div className="text-fine text-muted">Failed · 7 days</div>
          <div
            className={cx(
              'mt-1 text-fact font-semibold tabular-nums',
              failureCount > 0 && 'text-danger',
            )}
          >
            {failureUnknown
              ? '—'
              : `${failureCount}${failures.data?.more || sinkFailures.data?.more ? '+' : ''}`}
          </div>
        </div>
      </div>
      <p className="border-t border-rule px-3 py-2 text-fine text-muted md:hidden">
        Event delivery · {state}
      </p>
      {failed && (
        <div className="flex items-center gap-3 border-t border-rule px-4 py-2 text-cell">
          Couldn't read delivery status{' '}
          <Control
            onClick={() => {
              void ops.refetch();
              void events.refetch();
              void destinations.refetch();
            }}
          >
            Try again
          </Control>
        </div>
      )}
      {isOwner && !loading && (
        <div className="flex items-center justify-end gap-5 border-t border-rule px-4 py-2.5">
          {waiting !== undefined && waiting > 0 && (
            <Tooltip
              content={
                state === 'On'
                  ? 'Sends waiting events from a date you pick to every subscribed destination, after showing the count.'
                  : 'Switch on delivery first; replayed events go to the destinations subscribed then.'
              }
              docsHref={docsUrl('events/destinations', 'send-older-history')}
              disabledReason={state !== 'On'}
            >
              <Control disabled={state !== 'On'} onClick={() => setReplay(true)}>
                Replay waiting events
              </Control>
            </Tooltip>
          )}
          {state === 'Off' &&
            (configured ? (
              <Tooltip
                content={`Publishes new events only; the ${waiting?.toLocaleString('en-GB') ?? '—'} waiting stay until you replay them.`}
                docsHref={docsUrl('events/destinations', 'when-delivery-is-off')}
              >
                <button
                  type="button"
                  onClick={() => setConfirm(true)}
                  className="text-cell font-semibold text-accent-text"
                >
                  Switch on delivery →
                </button>
              </Tooltip>
            ) : destinations.data?.hosted ? (
              <Tooltip
                content="Only the instance operator can configure delivery."
                docsHref={docsUrl('events/destinations', 'when-delivery-is-off')}
                disabledReason
              >
                <Control disabled>Switch on delivery</Control>
              </Tooltip>
            ) : (
              <Tooltip
                content="Delivery needs the events profile on this instance. Every event is still recorded."
                docsHref={EVENTS_DOCS}
              >
                <a
                  href={EVENTS_DOCS}
                  target="_blank"
                  rel="noreferrer"
                  className="text-cell font-semibold text-accent-text"
                >
                  How to switch it on ↗
                </a>
              </Tooltip>
            ))}
        </div>
      )}
      {confirm && (
        <Confirm
          title="Switch on delivery?"
          action="Switch on"
          busy={start.isPending}
          onClose={() => setConfirm(false)}
          onConfirm={() => start.mutate()}
        >
          New events will be sent to your destinations as they happen. The{' '}
          {waiting?.toLocaleString('en-GB') ?? '—'} waiting stay in history until you replay them.
        </Confirm>
      )}
      {replay && (
        <ReplayEvents
          destinations={
            destinations.data?.destinations.filter((d) => d.disabledAt === null).length ?? 0
          }
          onClose={() => setReplay(false)}
        />
      )}
    </div>
  );
}
function ReplayEvents({ destinations, onClose }: { destinations: number; onClose: () => void }) {
  const waiting = useQuery({
    queryKey: ['ops', 'replay-cutoff'],
    retry: false,
    queryFn: async () => unwrap(await api.GET('/v1/ops', {})),
  });
  const [preset, setPreset] = useState('all');
  const [custom, setCustom] = useState('');
  const [sent, setSent] = useState(0);
  const [sendingTotal, setSendingTotal] = useState<number>();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Json200<'publish_events'>>();
  const [failure, setFailure] = useState<string>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const toast = useToast();
  const cache = useQueryClient();
  // HTML dates can have five-digit years. Only submit a representable API instant.
  const midnight = new Date(`${custom}T00:00:00`);
  const customSince =
    /^\d{4}-\d{2}-\d{2}$/.test(custom) &&
    Number.isFinite(midnight.getTime()) &&
    midnight.getUTCFullYear() >= 1 &&
    midnight.getUTCFullYear() <= 9999
      ? midnight.toISOString()
      : undefined;
  const since =
    preset === 'all'
      ? !waiting.isFetching && !waiting.isError
        ? (waiting.data?.events.oldestWaitingOccurredAt ?? undefined)
        : undefined
      : preset === 'week'
        ? `${new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10)}T00:00:00.000Z`
        : customSince;
  const preview = useQuery({
    queryKey: ['events', 'replay-preview', since],
    enabled: !!since && !running,
    retry: false,
    queryFn: async () =>
      unwrap(
        await api.POST('/v1/events/publish', { body: { since: since as string, dry_run: true } }),
      ),
  });
  const total = preview.data?.matchedTotal;
  const send = async () => {
    if (!since) return;
    setRunning(true);
    setSendingTotal(preview.data?.matchedTotal);
    setSent(0);
    setFailure(undefined);
    setResult(undefined);
    let count = 0;
    try {
      while (mounted.current) {
        const batch = unwrap(await api.POST('/v1/events/publish', { body: { since, limit: 500 } }));
        count += batch.published;
        setSent(count);
        setResult(batch);
        if (!batch.configured || batch.capped || batch.matched === 0 || batch.published === 0)
          break;
      }
      toast({ message: `Replayed ${count.toLocaleString('en-GB')} events` });
      void cache.invalidateQueries({ queryKey: ['events'] });
      void cache.invalidateQueries({ queryKey: ['ops'] });
    } catch (err) {
      setFailure(message(err));
    } finally {
      setRunning(false);
    }
  };
  return (
    <Overlay
      title="Replay waiting events"
      onClose={() => {
        if (!running) onClose();
      }}
    >
      <label className="text-cell">
        Replay from
        <select
          aria-label="Replay range"
          disabled={running}
          value={preset}
          onChange={(e) => setPreset(e.target.value)}
          className={inputClass}
        >
          <option value="all">All waiting</option>
          <option value="week">Last 7 days</option>
          <option value="custom">Custom</option>
        </select>
      </label>
      {preset === 'custom' && (
        <input
          aria-label="Replay from"
          type="date"
          max="9999-12-31"
          aria-invalid={!!custom && !customSince}
          value={custom}
          disabled={running}
          onChange={(e) => setCustom(e.target.value)}
          className={inputClass}
        />
      )}
      {preset === 'custom' && custom && !customSince && (
        <p role="alert">Choose a date between years 1 and 9999.</p>
      )}
      {preset === 'all' && waiting.isError && (
        <Control onClick={() => void waiting.refetch()}>Retry waiting dates</Control>
      )}
      {preview.isFetching || (preset === 'all' && waiting.isFetching) ? (
        <p role="status">Counting…</p>
      ) : (
        total !== undefined && (
          <p>
            {total
              ? `${total.toLocaleString('en-GB')} events will be sent to ${destinations} destinations.`
              : `Nothing waiting since ${preset === 'custom' ? custom : since?.slice(0, 10)}.`}
          </p>
        )
      )}
      <p className="text-cell text-muted">
        An event that has reached a destination cannot be recalled.
      </p>
      {(running || result) && (
        <div role="status">
          <p>
            Sent {sent.toLocaleString('en-GB')} of{' '}
            {(sendingTotal ?? total)?.toLocaleString('en-GB') ?? '—'}
          </p>
          <progress
            aria-label="Replay progress"
            className="w-full accent-ink"
            value={sent}
            max={Math.max(sendingTotal ?? total ?? 1, 1)}
          />
        </div>
      )}
      {preview.error && <p role="alert">{message(preview.error)}</p>}
      {failure && <p role="alert">{failure}</p>}
      {result && !result.configured && (
        <p role="alert">Delivery isn't configured; nothing was sent.</p>
      )}
      {result?.capped && (
        <div role="alert" className="flex items-center gap-3 text-cell">
          <Tooltip
            content="Raise the usage cap to resume delivery. Waiting events remain available to replay."
            docsHref={docsUrl('reports/usage')}
          >
            Usage cap reached
          </Tooltip>
          <Link to="/settings" search={{ section: 'billing' }} className="text-accent-text">
            Usage cap settings
          </Link>
        </div>
      )}
      {!!result?.ownedByJob && <p>{result.ownedByJob} left to the automatic job</p>}
      {result?.errors.map((e) => (
        <p key={e.eventId} role="alert" className="text-cell">
          {e.eventId} · {e.error}
        </p>
      ))}
      <div className="flex justify-end gap-2">
        <Control disabled={running} onClick={onClose}>
          Cancel
        </Control>
        <Control
          disabled={
            running ||
            !since ||
            preview.isFetching ||
            preview.isError ||
            !total ||
            result?.capped ||
            result?.configured === false
          }
          onClick={() => void send()}
        >
          {failure || result?.failed
            ? 'Try again'
            : `Replay ${total?.toLocaleString('en-GB') ?? '—'} events`}
        </Control>
      </div>
    </Overlay>
  );
}

type Attempt = Json200<'list_delivery_attempts'>['attempts'][number];
const tries = (n: number | null | undefined) => `${n ?? '—'} ${n === 1 ? 'attempt' : 'attempts'}`;
type SinkAttempt = Json200<'list_sink_deliveries'>['deliveries'][number];
type AttemptRow = { kind: 'event'; value: Attempt } | { kind: 'sink'; value: SinkAttempt };
function FailedAttempts({
  isOwner,
  destinations,
  sinks,
  configured,
  since,
}: {
  since: string;
  isOwner: boolean;
  destinations: Destination[];
  sinks: NonNullable<ReturnType<typeof useSinks>['data']>['sinks'];
  configured: boolean;
}) {
  const [failed, setFailed] = useState(true);
  const eventsEnabled = configured || destinations.some((d) => d.type === 'claude_routine');
  const attempts = useScreenAttempts(since, failed, eventsEnabled);
  const sinkAttempts = useScreenSinkDeliveries(since, failed, sinks.length > 0);
  const failures = useScreenAttempts(since, true, eventsEnabled);
  const sinkFailures = useScreenSinkDeliveries(since, true, sinks.length > 0);
  const [selected, setSelected] = useState<AttemptRow>();
  const [retry, setRetry] = useState<AttemptRow>();
  const cache = useQueryClient();
  const toast = useToast();
  const countUnknown =
    (eventsEnabled && (failures.isPending || failures.isError)) ||
    (sinks.length > 0 && (sinkFailures.isPending || sinkFailures.isError));
  const count = (failures.data?.attempts.length ?? 0) + (sinkFailures.data?.deliveries.length ?? 0);
  const countLabel = countUnknown
    ? '—'
    : count >= 100 || failures.data?.more || sinkFailures.data?.more
      ? '100+'
      : String(count);
  const rows: AttemptRow[] = [
    ...(attempts.data?.attempts ?? []).map((value) => ({ kind: 'event' as const, value })),
    ...(sinkAttempts.data?.deliveries ?? []).map((value) => ({ kind: 'sink' as const, value })),
  ];
  const time = (row: AttemptRow) => (row.kind === 'event' ? row.value.time : row.value.updatedAt);
  rows.sort((a, b) => (time(b) ?? '').localeCompare(time(a) ?? ''));
  const target = (row: AttemptRow) =>
    row.kind === 'event'
      ? (destinations.find((d) => d.id === row.value.destinationId)?.target ??
        row.value.destinationId)
      : (sinks.find((s) => s.id === row.value.sinkId)?.name ?? row.value.sinkId);
  const topic = (row: AttemptRow) =>
    row.kind === 'event' ? (row.value.topic ?? 'Event') : row.value.action;
  const requestRetry = async (row: AttemptRow) =>
    row.kind === 'event'
      ? retryDelivery(row.value.eventId, row.value.destinationId)
      : unwrap(
          await api.POST('/v1/sink-deliveries/{id}/retry', {
            params: { path: { id: row.value.id } },
            body: {},
          }),
        );
  const [confirmedRows, setConfirmedRows] = useState<AttemptRow[]>();
  const eligible = rows.filter(
    (row) =>
      // A held receipt keeps status "failed" for compatibility even when it was
      // skipped or is still pending (#545). Bulk retry covers real failures
      // only; recovering a held event stays a deliberate, individual retry.
      (row.kind === 'event'
        ? (row.value.deliveryStatus ?? row.value.status) === 'failed' &&
          !row.value.id.startsWith('held_')
        : row.value.status === 'failed') &&
      !('memberId' in row.value && row.value.memberId) &&
      !('organisationId' in row.value && row.value.organisationId),
  );
  const retryRows = [
    ...new Map(
      eligible.map((row) => [
        row.kind === 'event'
          ? `event:${row.value.destinationId}:${row.value.eventId}`
          : `sink:${row.value.id}`,
        row,
      ]),
    ).values(),
  ];
  const bulkRetry = useMutation({
    mutationFn: async (confirmed: AttemptRow[]) => {
      let queued = 0;
      let failed = 0;
      for (const row of confirmed) {
        try {
          await requestRetry(row);
          queued++;
        } catch {
          failed++;
        }
      }
      return { queued, failed };
    },
    onSuccess: ({ queued, failed }) => {
      setConfirmedRows(undefined);
      toast({
        message: `${queued} retries queued${failed ? ` · ${failed} could not be queued` : ''}`,
      });
      void cache.invalidateQueries({ queryKey: ['delivery-attempts'] });
      void cache.invalidateQueries({ queryKey: ['sink-deliveries'] });
    },
  });
  const runRetry = useMutation({
    mutationFn: requestRetry,
    onSuccess: () => {
      setRetry(undefined);
      toast({ message: 'Retry queued' });
      void cache.invalidateQueries({ queryKey: ['delivery-attempts'] });
      void cache.invalidateQueries({ queryKey: ['sink-deliveries'] });
    },
    onError: (err) => toast({ message: message(err), tone: 'error' }),
  });
  const retryButton = (row: AttemptRow, sheet = false) =>
    isOwner &&
    row.value.status === 'failed' &&
    !('memberId' in row.value && row.value.memberId) &&
    !('organisationId' in row.value && row.value.organisationId) && (
      <Tooltip
        content={
          row.kind === 'event'
            ? 'Sends this event to this destination again. Earlier attempts stay in the log.'
            : 'Queues this record again with its attempts reset; it goes through every check a new one does.'
        }
        docsHref={docsUrl(
          row.kind === 'sink' ? 'sinks/crm-and-warehouse' : 'events/destinations',
          row.kind === 'sink' ? 'a-delivery-failed-after-its-retries' : 'retry-a-delivery',
        )}
      >
        <button
          type="button"
          className={cx(
            'shrink-0 whitespace-nowrap text-base md:text-accent-text',
            sheet
              ? 'max-md:w-full max-md:min-h-topbar-m max-md:rounded-sheet max-md:bg-accent max-md:font-semibold max-md:text-on-accent'
              : 'rounded-full border border-input-rule px-3 py-1.5 text-ink md:rounded-none md:border-0 md:p-0',
          )}
          disabled={runRetry.isPending || bulkRetry.isPending}
          onClick={() => setRetry(row)}
        >
          {sheet ? (
            <>
              <span className="md:hidden">Retry now</span>
              <span className="hidden md:inline">Retry</span>
            </>
          ) : (
            'Retry'
          )}
        </button>
      </Tooltip>
    );
  return (
    <section className="flex flex-col gap-2">
      <div className="flex max-md:flex-wrap items-center justify-between max-md:gap-3 border-b border-rule pb-2">
        <div className="flex items-baseline gap-3">
          <h3 className="text-section-m md:text-section font-semibold">Failed attempts</h3>
          <span className="text-fine text-muted">{countLabel} in the last 7 days</span>
          {isOwner && failed && retryRows.length > 0 && (
            <button
              type="button"
              className="text-fine text-accent-text md:hidden"
              disabled={runRetry.isPending || bulkRetry.isPending}
              onClick={() => setConfirmedRows(retryRows)}
            >
              {failures.data?.more || sinkFailures.data?.more ? 'Retry loaded' : 'Retry all'}
            </button>
          )}
        </div>
        <Segmented
          label="Attempt filter"
          value={failed ? 'failed' : 'all'}
          onChange={(value) => setFailed(value === 'failed')}
          options={[
            { value: 'all', label: 'All' },
            { value: 'failed', label: `Failed · ${countLabel}` },
          ]}
        />
      </div>
      {(eventsEnabled && attempts.isPending) || (sinks.length > 0 && sinkAttempts.isPending) ? (
        <div role="status" aria-label="Loading attempts" className="h-24 bg-wash" />
      ) : null}
      {attempts.isError && (
        <div className="text-cell">
          Couldn't reach the delivery service{' '}
          <Control onClick={() => void attempts.refetch()}>Try again</Control>
        </div>
      )}
      {sinkAttempts.isError && (
        <div className="text-cell">
          Couldn't read sink deliveries{' '}
          <Control onClick={() => void sinkAttempts.refetch()}>Try again</Control>
        </div>
      )}
      {rows.length === 0 && !countUnknown && (
        <p className="text-cell text-muted">
          {failed
            ? 'No failed deliveries in the last 7 days.'
            : 'No deliveries in the last 7 days.'}
        </p>
      )}
      {rows.slice(0, 100).map((row) => (
        <div
          key={`${row.kind}-${row.value.id}`}
          className="flex min-h-row md:min-h-row-compact items-center gap-3 md:gap-4 border-b border-rule py-2"
        >
          <button
            type="button"
            onClick={() => setSelected(row)}
            aria-label={`Inspect ${topic(row)} attempt`}
            className="flex min-w-0 grow flex-col items-start gap-0.5 md:flex-row md:items-center md:gap-4 text-left"
          >
            <span className="hidden md:block w-20 shrink-0 font-mono text-fine text-muted">
              {time(row) ? clock(time(row) as string) : '—'}
            </span>
            <span className="max-w-full md:w-44 shrink-0 truncate font-mono text-fine">
              {topic(row)}
            </span>
            <span className="max-w-full truncate text-fine text-muted md:hidden">
              {target(row)} ·{' '}
              {row.kind === 'event'
                ? (row.value.code ?? '—')
                : (row.value.lastError ?? row.value.status)}{' '}
              · {time(row) ? ago(time(row) as string) : '—'}
            </span>
            <span className="hidden md:block min-w-0 grow truncate text-cell">{target(row)}</span>
            <span
              className="hidden md:block w-48 shrink-0 truncate text-cell"
              title={row.kind === 'sink' ? row.value.lastError : undefined}
            >
              {row.kind === 'event'
                ? `HTTP ${row.value.code ?? '—'} · ${tries(row.value.attemptNumber)}`
                : `${row.value.lastError ?? row.value.status} · ${tries(row.value.attempts)}`}
            </span>
          </button>
          {/* The same lane on every row, so a row with nothing to retry lines up. */}
          <span className="flex w-12 shrink-0 justify-end">{retryButton(row)}</span>
        </div>
      ))}
      {selected && (
        <AttemptDetail
          row={selected}
          editable={isOwner}
          target={target(selected)}
          onClose={() => setSelected(undefined)}
          retry={retryButton(selected, true)}
        />
      )}
      {isOwner && confirmedRows && (
        <Confirm
          title={`Retry ${confirmedRows.length} failed ${confirmedRows.length === 1 ? 'delivery' : 'deliveries'}?`}
          action="Retry all"
          busy={bulkRetry.isPending}
          onClose={() => setConfirmedRows(undefined)}
          onConfirm={() => bulkRetry.mutate(confirmedRows)}
        >
          Each event is sent once per destination. Earlier attempts stay in the log.
        </Confirm>
      )}
      {retry && (
        <Confirm
          title={
            retry.kind === 'event'
              ? `Send ${topic(retry)} to ${target(retry)} again?`
              : `Write this record to ${target(retry)} again?`
          }
          action="Retry"
          busy={runRetry.isPending}
          onClose={() => setRetry(undefined)}
          onConfirm={() => runRetry.mutate(retry)}
        >
          Earlier attempts stay in the log.
        </Confirm>
      )}
    </section>
  );
}
function AttemptDetail({
  row,
  editable,
  target,
  onClose,
  retry,
}: {
  row: AttemptRow;
  editable: boolean;
  target: string;
  onClose: () => void;
  retry: React.ReactNode;
}) {
  const detail = useQuery({
    queryKey: ['delivery-attempt', row.value.id],
    enabled: row.kind === 'event',
    retry: false,
    queryFn: async () => {
      if (row.kind !== 'event') throw new Error('Not an event attempt');
      return unwrap(
        await api.GET('/v1/events/attempts/{id}', {
          params: { path: { id: row.value.id }, query: { destinationId: row.value.destinationId } },
        }),
      );
    },
  });
  const phone = usePhone();
  const [editing, setEditing] = useState(false);
  const destination = useQuery({
    queryKey: ['destination', row.kind === 'event' ? row.value.destinationId : ''],
    enabled: phone && editable && row.kind === 'event',
    retry: false,
    queryFn: async () => {
      if (row.kind !== 'event') throw new Error('Not an event destination');
      return unwrap(
        await api.GET('/v1/destinations/{id}', {
          params: { path: { id: row.value.destinationId } },
        }),
      );
    },
  });
  const attempt = row.kind === 'event' ? detail.data : row.value;
  const topic = row.kind === 'event' ? (row.value.topic ?? 'Event') : row.value.action;
  const at = row.kind === 'event' ? row.value.time : row.value.updatedAt;
  const response = attempt && ('code' in attempt ? attempt.code : attempt.lastError);

  return (
    <Overlay title="Delivery attempt" onClose={onClose} hideMobileHeading>
      {phone && (
        <div className="flex flex-col gap-1">
          <h2 className="break-all font-mono text-title">{topic}</h2>
          <p className="text-row text-muted">
            To {target} ·{' '}
            {tries(row.kind === 'event' ? row.value.attemptNumber : row.value.attempts)}
            {at ? ` · last ${ago(at)}` : ''}
          </p>
        </div>
      )}
      {phone && row.value.status === 'failed' && (
        <div className="rounded-sheet bg-accent-wash p-4">
          <p className="text-row font-semibold">This attempt failed</p>
          <p className="mt-1 break-words text-base">
            {row.kind === 'event'
              ? (row.value.reason ?? `Response ${row.value.code ?? 'unavailable'}`)
              : (row.value.lastError ?? row.value.status)}
          </p>
        </div>
      )}
      {phone && attempt && (
        <div>
          <p className="mb-1.5 text-fine text-muted">Response</p>
          <div className="break-all rounded-panel bg-wash px-3 py-2.5 font-mono text-fine">
            {response ?? 'unavailable'}
            <br />
            {target}
          </div>
        </div>
      )}

      {detail.isError ? (
        <p>That attempt is no longer kept.</p>
      ) : !attempt ? (
        <p>Loading attempt…</p>
      ) : (
        <dl className="hidden md:grid grid-cols-2 gap-2 text-cell">
          {Object.entries({
            Destination: target,
            Status: attempt.status,
            'Event id': attempt.eventId,
            Time: 'time' in attempt ? attempt.time : attempt.updatedAt,
            Response: 'code' in attempt ? attempt.code : attempt.lastError,
            Attempts: 'attemptNumber' in attempt ? attempt.attemptNumber : attempt.attempts,
            Manual: 'manual' in attempt ? String(attempt.manual) : undefined,
          }).map(([key, value]) => (
            <div key={key}>
              <dt className="text-muted">{key}</dt>
              <dd className="break-all">{value ?? '—'}</dd>
            </div>
          ))}
        </dl>
      )}
      {retry}
      {phone && editable && destination.data && (
        <Control
          className="w-full min-h-topbar-m justify-center rounded-sheet"
          onClick={() => setEditing(true)}
        >
          Edit address
        </Control>
      )}
      {phone && editable && row.kind === 'sink' && (
        <Link
          className="flex min-h-topbar-m items-center justify-center rounded-sheet border border-input-rule text-base"
          to="/settings"
          search={{ section: 'destinations', destination: `${SINK_PREFIX}${row.value.sinkId}` }}
          onClick={onClose}
        >
          Edit destination
        </Link>
      )}
      {editable && editing && destination.data && (
        <DestinationForm
          existing={destination.data}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            void destination.refetch();
          }}
        />
      )}
    </Overlay>
  );
}
/** The log's status words, as **Recent events** shows them. */
const EVENT_STATUS: Record<string, string> = {
  published: 'Sent',
  pending: 'Waiting',
  failed: 'Failed',
  unpublished: 'Not sent',
};

function RecentEvents({
  events,
  topics,
  topic,
  onTopic,
}: {
  events: ReturnType<typeof useDeliveryEvents>;
  topics: string[];
  topic: string;
  onTopic: (topic: string) => void;
}) {
  const unique = [...new Set(topics)]
    .sort((a, b) => topics.filter((t) => t === b).length - topics.filter((t) => t === a).length)
    .slice(0, 3)
    .map((t) => (t.startsWith('segment.') ? 'segment.*' : t));
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-section font-semibold">Recent events</h3>
        <div className="flex gap-1.5">
          {['', ...new Set(unique)].map((t) => (
            <button
              type="button"
              key={t}
              aria-pressed={topic === t}
              onClick={() => onTopic(t)}
              className={cx(
                'pressable rounded-chip px-2 py-1 font-mono text-cap',
                topic === t ? 'bg-accent-wash text-accent-text' : 'border border-rule',
              )}
            >
              {t || 'All topics'}
            </button>
          ))}
        </div>
      </div>
      {events.isPending ? (
        <div role="status" aria-label="Loading events" className="h-24 bg-wash" />
      ) : events.isError ? (
        <div className="text-cell">
          Could not read the event log.{' '}
          <Control onClick={() => void events.refetch()}>Try again</Control>
        </div>
      ) : !events.data.events.length ? (
        <p className="text-cell text-muted">No events recorded yet.</p>
      ) : (
        events.data.events.map((e) => (
          <div
            key={e.id}
            className="flex max-md:flex-wrap items-center gap-2 md:gap-4 border-t border-rule py-2"
          >
            <span className="max-md:order-2 max-md:ml-auto w-20 shrink-0 font-mono text-fine text-muted">
              {clock(e.occurredAt)}
            </span>
            <span className="min-w-0 max-md:grow md:w-44 shrink-0 truncate font-mono text-fine">
              {e.topic}
            </span>
            <span className="min-w-0 grow truncate text-cell max-md:order-3 max-md:w-full">
              {eventSummary(e.topic, e.payload) ?? ''}
            </span>
            <span
              className={cx(
                'shrink-0 text-fine max-md:order-1',
                toneText(e.status === 'failed' ? 'danger' : 'muted'),
              )}
            >
              {EVENT_STATUS[e.status] ?? e.status}
            </span>
          </div>
        ))
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Personal data
// ---------------------------------------------------------------------------

/** The one setting: whether event bodies carry addresses. Off by default. */
function PersonalData({ isOwner }: { isOwner: boolean }) {
  const settings = useWorkspaceSettings();
  const save = useSetWorkspaceSettings();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const on = settings.data?.eventsIncludePersonalData === true;
  const disabled = !isOwner || save.isPending || settings.data === undefined;
  const change = () =>
    save.mutate(
      { eventsIncludePersonalData: !on },
      {
        onSuccess: () => {
          setConfirm(false);
          toast({ message: on ? 'Held back again.' : 'Addresses will be included from now on.' });
        },
        onError: (err) => toast({ message: message(err), tone: 'error' }),
      },
    );
  return (
    <div className="flex items-center justify-between gap-6 pt-4">
      <p id="personal-data-label" className="text-row font-semibold">
        Include personal data in events
      </p>
      <Tooltip
        content={`Adds email addresses, profile URLs, avatar URLs and city and country to member.* payloads. Off by default.${isOwner ? '' : ' An owner can change this.'}`}
        docsHref={docsUrl('events/destinations', 'personal-data-in-event-bodies')}
        disabledReason={!isOwner}
      >
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby="personal-data-label"
          disabled={disabled}
          onClick={() => (on ? change() : setConfirm(true))}
          className={SWITCH_TRACK(on)}
        >
          <span aria-hidden="true" className={SWITCH_KNOB} />
        </button>
      </Tooltip>
      {confirm && (
        <Confirm
          title="Include personal data?"
          action="Include personal data"
          busy={save.isPending}
          onClose={() => setConfirm(false)}
          onConfirm={change}
        >
          Include email addresses, profile and avatar URLs, and city and country in new events?
          Events already recorded keep their payload.
        </Confirm>
      )}
    </div>
  );
}
