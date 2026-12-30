import { counted } from '../lib/counted.js';
import { destinationHost, destinationName } from '../lib/destination-name.js';
import {
  ADD_SINK_PREFIX,
  recordOptions,
  SINK_PREFIX,
  sinkSourceKind,
} from '../lib/sink-mappings.js';
/**
 * Destinations: one list of everywhere this community is sent.
 *
 * Event destinations (webhooks and queues through the delivery service, ADR
 * 0017) and sinks (CRM and warehouse records, ADR 0031) are different machines
 * and the same question to the person reading — "where does our data go, and
 * is it getting there?" — so they share one list, one row shape and one "Add
 * destination" catalogue. Each row opens its own detail view.
 *
 * Credentials live only in the current form or a one-time result.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { ApiError, api, type Json200, unwrap } from '../api/client.js';
import {
  changeDestination,
  type DestinationDetail,
  useDestination,
  useDestinationTypes,
} from '../api/destinations.js';
import { isConflict } from '../api/edit.js';
import { useEventSubscriptions } from '../api/event-subscriptions.js';
import { useDeliveryEvents, useDeliveryStatus } from '../api/queries/delivery-screen.js';
import {
  useConnections,
  useDestinations,
  useSetWorkspaceSettings,
  useSinks,
  useWorkspaceSettings,
} from '../api/queries.js';
import { useScreenScope } from '../api/screen-request.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { docsUrl } from '../lib/docs.js';
import { ago, localDate } from '../lib/since.js';
import { Confirm } from '../ui/Confirm.js';
import { Disclosure } from '../ui/Disclosure.js';
import { Field, Select, TextInput } from '../ui/Field.js';
import { Explore, type Integration } from '../ui/IntegrationCatalogue.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx, Panel } from '../ui/primitives.js';
import { SecretOnce } from '../ui/SecretOnce.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';
import { grouped, PageHeader } from '../ui/Shell.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { AutomationLinks, automationNames, ClaudeReporting } from './AutomationSetup.js';
import { DestinationCatalogue, destinationOptions } from './DestinationCatalogue.js';
import { DestinationForm, RoutineHelp } from './DestinationForm.js';
import { Reporting } from './ProtectedActions.js';
import {
  DeliveryCard,
  DestinationStatus,
  type RowStatus,
  SinkForm,
  SinkPage,
  SinkRow,
  toneText,
  WebhookIcon,
} from './Sinks.js';
import './plumbing-mobile.css';
import { ActionMenu, type MenuAction } from '../ui/ActionMenu.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Switch } from '../ui/Switch.js';
import { Tile } from '../ui/Tile.js';
import { EventSubscriptions } from './settings/event-subscriptions.js';

const message = (err: unknown): string =>
  err instanceof Error ? err.message : 'That did not go through.';
const EVENTS_DOCS = docsUrl('self-hosting/profiles', 'event-delivery');

type Destination = NonNullable<ReturnType<typeof useDestinations>['data']>['destinations'][number];

export function Destinations() {
  const isOwner = activeWorkspace(useSession().data)?.role === 'owner';
  const destinations = useDestinations();
  // Agent subscriptions are listed below and count as destinations too.
  const agentSubscriptions = useEventSubscriptions();
  const sinks = useSinks(true);
  const search = useSearch({ from: '/destinations' });
  const [secret, setSecret] = useState<string | null>(null);
  const cache = useQueryClient();
  const refresh = () => {
    void cache.invalidateQueries({ queryKey: ['destinations'] });
  };
  const configured = destinations.data?.configured === true;
  const types = useDestinationTypes(isOwner);
  /*
   * `?destination=add:<connectionId>` is where "Add a destination through it →"
   * lands after somebody connects Amplitude, Snowflake or Salesforce: the sink
   * form opens on that connection and replaces the hand-off link.
   */
  const addThrough = search.destination?.startsWith(ADD_SINK_PREFIX)
    ? search.destination.slice(ADD_SINK_PREFIX.length)
    : undefined;
  const detail = addThrough === undefined ? search.destination : undefined;
  const events = useDeliveryEvents({ limit: 1 }, detail === undefined);
  const connections = useConnections();
  const navigate = useNavigate();
  useEffect(() => {
    if (!isOwner || addThrough === undefined || !connections.data) return;
    const connection = connections.data.connections.find((c) => c.id === addThrough);
    const kind = connection?.connector ?? connection?.kind;
    void navigate({
      to: '/destinations',
      replace: true,
      search:
        kind && recordOptions.some((item) => item.kind === kind)
          ? { add: kind, through: addThrough }
          : {},
    });
  }, [addThrough, isOwner, connections.data, navigate]);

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

  const subscriptionCount = agentSubscriptions.data?.subscriptions.length ?? 0;
  const listReady = destinations.isSuccess && sinks.isSuccess && agentSubscriptions.isSuccess;
  const connected = new Set(
    rows.map((r) => (r.kind === 'sink' ? sinkSourceKind(r.s.mapping) : r.d.type)),
  );
  const options = destinationOptions(configured, types.data, connected);
  const select = (item: Integration) =>
    void navigate({ to: '/destinations', search: { add: item.kind } });
  const browse = () => void navigate({ to: '/destinations', search: { add: 'all' } });
  const picking = isOwner && !detail && !!search.add && secret === null;
  const chosen = options.find((o) => o.kind === search.add && !o.disabledReason);
  // A tile starts a fresh history entry. Changing the mapping inside a form
  // replaces that entry so the URL and selection follow the draft in place.
  const entry = useLocation({ select: (location) => location.state.__TSR_index });
  const record = recordOptions.find((r) => r.kind === chosen?.kind);
  // A hand-off can only preselect an account for this provider.
  const through = connections.data?.connections.find(
    (c) => c.id === search.through && (c.connector ?? c.kind) === chosen?.kind,
  );
  // Called only after a successful save or the form's own discard flow.
  const done = () => void navigate({ to: '/destinations', replace: true, ignoreBlocker: true });
  const back = (
    <Link to="/destinations" className="text-base text-muted">
      Cancel
    </Link>
  );
  const add = (
    <Control variant="accent" disabled={secret !== null} onClick={browse}>
      <span aria-hidden="true">+ </span>Add destination
    </Control>
  );
  return (
    <>
      <PageHeader
        title={picking ? 'Add destination' : 'Destinations'}
        summary={
          picking ? (
            'Choose where to send community events and records.'
          ) : (
            <Tooltip
              content="Send community events and records to your own tools."
              docsHref={docsUrl('events/destinations')}
            >
              <span>Where your community data goes</span>
            </Tooltip>
          )
        }
        inlinePhoneActions
        phoneActions={picking ? back : isOwner && !detail ? add : null}
        actions={
          picking ? (
            back
          ) : !detail ? (
            <>
              <Link to="/outbox" className="mr-2 text-base text-muted">
                View outbox
              </Link>
              {isOwner && add}
            </>
          ) : null
        }
      />
      <SettingsLeaveGuard dirty={false} secret={secret !== null} onLeave={() => setSecret(null)} />
      {isOwner && !detail && !picking && (
        <Link className="mx-6 my-2 text-cell text-accent-text" to="/destinations/webhooks">
          Analytics and issue webhooks →
        </Link>
      )}
      {picking ? (
        <DestinationCatalogue
          items={options}
          selected={chosen}
          onSelect={select}
          notice={
            <>
              {types.isError && (
                <ErrorLine onRetry={() => void types.refetch()} className="mb-4">
                  Could not load event destinations.
                </ErrorLine>
              )}
              {search.add !== 'all' && !types.isPending && !destinations.isPending && (
                <p role="status" className="mb-4">
                  This destination is unavailable. Choose another option.
                </p>
              )}
              {!configured && !destinations.isPending && (
                <p className="mb-4 text-base text-muted">
                  <Link to="/destinations" className="text-accent-text">
                    Switch on delivery
                  </Link>{' '}
                  to send webhooks.
                </p>
              )}
            </>
          }
        >
          {chosen &&
            (record ? (
              search.through && connections.isPending ? (
                <p>Loading connection…</p>
              ) : (
                <SinkForm
                  key={entry}
                  family={record.family}
                  onProviderChange={(kind) => {
                    if (kind !== record.kind)
                      void navigate({
                        to: '/destinations',
                        search: { add: kind },
                        replace: true,
                        ignoreBlocker: true,
                      });
                  }}
                  initialMapping={record.mapping}
                  {...(through ? { initialConnectionId: through.id } : {})}
                  onClose={() => void navigate({ to: '/destinations', replace: true })}
                  onSaved={done}
                />
              )
            ) : (
              <DestinationForm
                key={chosen.kind}
                type={chosen.kind}
                onClose={done}
                onSaved={(value) => {
                  if (value !== undefined) setSecret(value);
                  done();
                  refresh();
                }}
              />
            ))}
        </DestinationCatalogue>
      ) : (
        <section
          key={detail ?? 'overview'}
          className="flex min-h-0 grow flex-col gap-6 overflow-auto px-4 py-5 md:px-7 md:py-6"
        >
          {detail === undefined && (
            <DeliveryStatus isOwner={isOwner} destinations={destinations} events={events} />
          )}

          {secret !== null && (
            <SecretOnce
              title={
                <Tooltip
                  content="Shown once. Store it in your receiver’s secret settings before dismissing."
                  docsHref={docsUrl('events/destinations')}
                >
                  Save your signing secret
                </Tooltip>
              }
              value={secret}
              onDone={() => setSecret(null)}
            >
              You’ll only see it once.
            </SecretOnce>
          )}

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
              {destinations.error && (
                <Panel className="flex-row items-center justify-between gap-3 px-4 py-3">
                  <ErrorLine>{message(destinations.error)}</ErrorLine>
                  <Control onClick={() => void destinations.refetch()}>Try again</Control>
                </Panel>
              )}
              {sinks.error && <ErrorLine>{message(sinks.error)}</ErrorLine>}

              <div className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h3 className="text-section font-semibold">
                    Connected{' '}
                    <span className="text-base font-normal text-muted">
                      · {listReady ? rows.length + subscriptionCount : '—'}
                    </span>
                  </h3>
                  {listReady && subscriptionCount > 0 && (
                    <Link
                      to="/destinations"
                      search={search}
                      hash="agent-subscriptions"
                      className="text-fine text-accent-text hover:underline"
                    >
                      Includes {subscriptionCount} agent{' '}
                      {subscriptionCount === 1 ? 'subscription' : 'subscriptions'} ↓
                    </Link>
                  )}
                  {rows.length > 0 && (
                    <span className="ml-auto hidden md:inline text-fine text-muted">
                      Delivered vs failed, last 7 days
                    </span>
                  )}
                </div>
                <div className="plumbing-destination-rows flex flex-col empty:hidden md:divide-y md:divide-rule md:rounded-panel md:border md:border-rule">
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
                {listReady && subscriptionCount === 0 && rows.length === 0 && (
                  <p className="text-cell text-muted">No destinations yet.</p>
                )}
                {archivedDestinations.length + archivedSinks.length > 0 && (
                  <Disclosure
                    title={`Archived · ${archivedDestinations.length + archivedSinks.length}`}
                  >
                    <div className="flex flex-col divide-y divide-rule rounded-panel border border-rule">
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
                  </Disclosure>
                )}
              </div>
              {isOwner && secret === null && (
                <Explore area="destinations" items={options} onSelect={select} onBrowse={browse} />
              )}
              <Link className="text-cell text-accent-text" to="/outbox">
                View delivery history in Outbox →
              </Link>
              <EventSubscriptions owner={isOwner} view="destinations" />
              <PersonalData isOwner={isOwner} />
            </>
          )}
        </section>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Event destinations
// ---------------------------------------------------------------------------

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
            ? `Disabled. ${d.held.count === 0 ? 'No events held yet' : `Up to ${counted(d.held.count, 'event')} held`}. Events older than 72 hours won't be kept.`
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
      // Events can arrive between the count and Enable. Ask with a fresh count.
      if (
        currentScreen() &&
        action === 'enable' &&
        held === undefined &&
        d.held?.count === 0 &&
        err instanceof ApiError &&
        err.code === 'USAGE'
      ) {
        await Promise.all([
          cache.invalidateQueries({ queryKey: ['destinations'] }),
          cache.invalidateQueries({ queryKey: ['destination', d.id] }),
        ]);
        const latest = onChanged
          ? cache.getQueryData<DestinationDetail>(['destination', d.id])
          : cache
              .getQueryData<Json200<'list_destinations'>>(['destinations'])
              ?.destinations.find((row) => row.id === d.id);
        if (currentScreen() && latest?.held?.count) {
          setConfirm('enable');
          return;
        }
      }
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
              d.disabledAt && !d.id.startsWith('cr_')
                ? d.held?.count === 0
                  ? void act('enable')
                  : setConfirm('enable')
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
      <Overlay
        title="Deliver held events?"
        onClose={() => {
          if (!busy) setConfirm(null);
        }}
        width="max-w-[480px]"
      >
        <p className="text-base leading-5 text-muted">
          Up to {counted(d?.held?.count ?? 0, 'event was', 'events were')} held while this
          destination was off
          {d?.held?.oldestAt ? ` (oldest ${ago(d.held.oldestAt)})` : ''}. Deliver them, or skip?
          Events older than 72 hours won't be kept. Events already delivered are excluded before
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
      name={destinationName(d)}
      {...(destinationHost(d.target) !== undefined && d.target !== null
        ? { subtitle: d.target }
        : {})}
      status={destinationStatus(d)}
      last={destinationLast(d)}
      destination={d.id}
      sourceKind={d.type}
      kind={TYPE_LABEL[d.type] ?? d.type}
      topics={d.topics}
      stats={d.deliveryStats}
      enabled={d.disabledAt === null}
      disabled={!isOwner || busy}
      disabledReason={isOwner && busy ? 'Saving the last change.' : undefined}
      onToggle={() => actions[0]?.onSelect()}
      menu={isOwner ? <ActionMenu name={destinationName(d)} items={actions} /> : undefined}
    >
      <SettingsLeaveGuard dirty={false} pending={busy} />
      {d.type === 'claude_routine' && (
        <p className="text-fine text-muted">Datum starts runs in Claude</p>
      )}
      {dialogs}
    </DeliveryCard>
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
  const destination = useDestination(id);
  const navigate = useNavigate();
  const cache = useQueryClient();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const d = destination.data;
  const refresh = () => {
    void cache.invalidateQueries({ queryKey: ['destinations'] });
    void destination.refetch();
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
    if (archived && !busy) void navigate({ to: '/destinations' });
  }, [archived, busy, navigate]);
  // The single read carries no statistics; the list read beside it does.
  const listed = useDestinations().data?.destinations.find((row) => row.id === id);
  const stats = listed?.deliveryStats;
  return (
    <div className="flex flex-col gap-7">
      <SettingsLeaveGuard dirty={false} pending={busy} />
      <div className="flex flex-col gap-3.5">
        <Link className="w-fit text-base text-muted hover:text-ink" to="/destinations">
          ← Destinations
        </Link>
        {destination.error && <ErrorLine>{message(destination.error)}</ErrorLine>}
        {d && (
          <div className="flex flex-wrap items-center gap-4">
            <Tile>
              <WebhookIcon />
            </Tile>
            <div className="flex min-w-0 grow flex-col gap-1">
              <div className="flex min-w-0 items-center gap-2.5">
                <h3 className="truncate text-hero font-semibold text-ink">{destinationName(d)}</h3>
                <DestinationStatus status={destinationStatus(d)} />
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
                {[
                  'claude_routine',
                  'chatgpt_workspace_agent',
                  'n8n',
                  'discourse_workflows',
                ].includes(d.type) && (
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
                                d.type === 'claude_routine'
                                  ? 'Test queued. Open the session from delivery history when it arrives.'
                                  : 'Test queued. Check Outbox for the receipt.',
                            });
                            refresh();
                          })
                          .catch((err) => toast({ message: message(err), tone: 'error' }))
                          .finally(() => setBusy(false));
                      }}
                    >
                      Send test
                    </Control>
                    {d.type === 'claude_routine' ? (
                      <RoutineHelp label="About sending a test">
                        Starts one labelled test run against your Claude plan. A successful delivery
                        means the run started; open it to check the result.
                      </RoutineHelp>
                    ) : (
                      <span className="text-fine text-muted">
                        {d.type === 'n8n' || d.type === 'discourse_workflows'
                          ? 'This calls the live webhook. Check that test events stop before your actions.'
                          : 'Starts a labelled ChatGPT run and may use credits.'}
                      </span>
                    )}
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
      {d && isOwner && d.type === 'claude_routine' && <ClaudeReporting key={d.id} id={d.id} />}
      {d && isOwner && Object.hasOwn(automationNames, d.type) && (
        <AutomationLinks id={d.id} type={d.type} name={d.config?.workflow ?? d.target ?? d.type} />
      )}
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
          key={`edit-${d.id}`}
          existing={d}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            refresh();
          }}
        />
      )}
      <Link
        to="/outbox"
        search={{ destination: id }}
        className="text-base text-accent-text hover:underline"
      >
        View in Outbox →
      </Link>
      {d && isOwner && !archived && <Reporting id={id} webhook />}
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
      {dialogs}
    </div>
  );
}

const TYPE_LABEL: Record<string, string> = {
  webhook: 'Webhook',
  ...automationNames,
  claude_routine: 'Claude routine',
};

/** One cell of the key facts strip (DESIGN.md rule 6): label above value. */
function KeyFact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 border-rule px-4 py-3 not-last:border-r max-md:even:border-r-0">
      <dt className="text-fine text-muted">{label}</dt>
      <dd className="text-fact font-semibold text-ink">{children}</dd>
    </div>
  );
}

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
}: {
  isOwner: boolean;
  destinations: ReturnType<typeof useDestinations>;
  events: ReturnType<typeof useDeliveryEvents>;
}) {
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
      : // Hosted instances report no delivery health (`null`), which is not "off".
        configured && events.data?.eventsDeliverySince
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
          <Link to="/attention" className="text-fine text-accent-text">
            Needs attention →
          </Link>
        </div>
      </div>
      <p className="border-t border-rule px-3 py-2 text-fine text-muted md:hidden">
        Event delivery · {loading ? 'Loading…' : state}
      </p>
      {failed && (
        <div className="flex items-center gap-3 border-t border-rule px-4 py-2 text-cell">
          Couldn't read delivery status{' '}
          <Control
            onClick={() => {
              if (isOwner) void ops.refetch();
              void events.refetch();
              void destinations.refetch();
            }}
          >
            Try again
          </Control>
        </div>
      )}
      {isOwner && !loading && ((waiting ?? 0) > 0 || state === 'Off') && (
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
  // Keep the preview and every batch on the same rolling window.
  const [weekSince, setWeekSince] = useState<string>();
  const [custom, setCustom] = useState('');
  const [sent, setSent] = useState(0);
  const [run, setRun] = useState<{ since: string; throughPosition: string; total: number }>();
  const [revision, setRevision] = useState(0);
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
        ? weekSince
        : customSince;
  const preview = useQuery({
    queryKey: ['events', 'replay-preview', since, revision],
    enabled: !!since && !run,
    staleTime: 0,
    retry: false,
    queryFn: async () =>
      unwrap(
        await api.POST('/v1/events/publish', { body: { since: since as string, dry_run: true } }),
      ),
  });
  const counting = !run && (preview.isFetching || (preset === 'all' && waiting.isFetching));
  const answer =
    since && preview.isSuccess && preview.fetchStatus === 'idle' ? preview.data : undefined;
  const total = run?.total ?? (answer && (answer.throughPosition ? answer.matchedTotal : 0));
  const retry = !!run && !!(failure || result?.failed);

  function resetRange() {
    setRevision((n) => n + 1);
    setRun(undefined);
    setSent(0);
    setFailure(undefined);
    setResult(undefined);
  }

  const send = async () => {
    // A retry continues the same run even if the oldest waiting event or
    // the cached preview has moved since the first batch.
    const reviewed =
      run ??
      (since && answer?.throughPosition && total
        ? { since, throughPosition: answer.throughPosition, total }
        : undefined);
    if (!reviewed || running || (run && !retry)) return;
    setRun(reviewed);
    setRunning(true);
    setFailure(undefined);
    setResult(undefined);
    let count = sent;
    try {
      while (mounted.current) {
        const batch = unwrap(
          await api.POST('/v1/events/publish', {
            body: { since: reviewed.since, through_position: reviewed.throughPosition, limit: 500 },
          }),
        );
        count = Math.min(reviewed.total, count + batch.published);
        setSent(count);
        setResult(batch);
        // pendingRemaining also includes commits made after this review.
        if (
          !batch.configured ||
          batch.paused ||
          batch.matchedTotal === 0 ||
          batch.matched === 0 ||
          batch.published === 0
        )
          break;
      }
      if (count) toast({ message: `Replayed ${counted(count, 'event')}` });
      void cache.invalidateQueries({ queryKey: ['events'] });
      void cache.invalidateQueries({ queryKey: ['ops'] });
    } catch (err) {
      if (isConflict(err)) {
        resetRange();
        setFailure('The waiting events changed. Review the new count before replaying.');
      } else {
        setFailure(
          `Could not confirm the last batch. ${message(err)} Try again to continue this replay.`,
        );
      }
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
      <Field label="Replay from">
        <Select
          label="Replay range"
          disabled={running}
          value={preset}
          onChange={(e) => {
            resetRange();
            setPreset(e.target.value);
            if (e.target.value === 'week')
              setWeekSince(new Date(Date.now() - 7 * 86400000).toISOString());
          }}
        >
          <option value="all">All waiting</option>
          <option value="week">Last 7 days</option>
          <option value="custom">Custom</option>
        </Select>
      </Field>
      {preset === 'custom' && (
        <TextInput
          aria-label="Replay from"
          type="date"
          max="9999-12-31"
          aria-invalid={!!custom && !customSince}
          value={custom}
          disabled={running}
          onChange={(e) => {
            resetRange();
            setCustom(e.target.value);
          }}
          className="w-full"
        />
      )}
      {preset === 'custom' && custom && !customSince && (
        <ErrorLine>Choose a date between years 1 and 9999.</ErrorLine>
      )}
      {!run && preset === 'all' && waiting.isError && (
        <Control onClick={() => void waiting.refetch()}>Retry waiting dates</Control>
      )}
      {counting ? (
        <p role="status">Counting…</p>
      ) : (
        !run &&
        total !== undefined && (
          <p>
            {total
              ? `${counted(total, 'event')} will be sent to ${counted(destinations, 'destination')}.`
              : `Nothing waiting since ${since ? localDate(new Date(since)) : custom}.`}
          </p>
        )
      )}
      <p className="text-cell text-muted">
        An event that has reached a destination cannot be recalled.
      </p>
      {run && (
        <div role="status">
          <p>
            Sent {sent.toLocaleString('en-GB')} of {run.total.toLocaleString('en-GB')}
          </p>
          <progress
            aria-label="Replay progress"
            className="w-full accent-ink"
            value={sent}
            max={Math.max(run.total, 1)}
          />
        </div>
      )}
      {!run && !counting && preview.isError && (
        <ErrorLine onRetry={() => void preview.refetch()}>
          Could not count waiting events. {message(preview.error)}
        </ErrorLine>
      )}
      {failure && <ErrorLine>{failure}</ErrorLine>}
      {result && !result.configured && (
        <ErrorLine>Set up delivery before replaying events.</ErrorLine>
      )}
      {result?.paused && (
        <ErrorLine as="div" className="flex items-center gap-3">
          <Tooltip
            content="Delivery resumes when the subscription is renewed. Waiting events remain available to replay."
            docsHref={docsUrl('reports/usage')}
          >
            Delivery is paused
          </Tooltip>
          <Link to="/settings" search={{ section: 'usage' }} className="text-accent-text">
            See subscription
          </Link>
        </ErrorLine>
      )}
      {!!result?.ownedByJob && <p>{result.ownedByJob} left to the automatic job</p>}
      {result?.errors.map((e) => (
        <ErrorLine key={e.eventId}>
          {e.eventId} · {e.error}
        </ErrorLine>
      ))}
      <div className="flex justify-end gap-2">
        <Control disabled={running} onClick={onClose}>
          Cancel
        </Control>
        <Control
          disabled={
            running ||
            (run ? !retry : !total || counting) ||
            result?.paused ||
            result?.configured === false
          }
          onClick={() => void send()}
        >
          {retry
            ? 'Try again'
            : run || total === undefined
              ? 'Replay events'
              : `Replay ${counted(total, 'event')}`}
        </Control>
      </div>
    </Overlay>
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
        <Switch
          on={on}
          aria-labelledby="personal-data-label"
          disabled={disabled}
          onChange={() => (on ? change() : setConfirm(true))}
        />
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
