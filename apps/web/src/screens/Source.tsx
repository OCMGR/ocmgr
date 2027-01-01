/**
 * One source at `/sources/$id`, split by what a person came to do.
 * Overview answers "is it working, and if not, what do I press", the second tab
 * shows runs or a push source's delivery log, and Settings is how it is wired.
 * Setup steps live in the docs and connect flow; this page links to them.
 */

import {
  type MutationState,
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  Link,
  Navigate,
  useLocation,
  useNavigate,
  useParams,
  useRouter,
  useSearch,
} from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ApiError, api, type Connection, type Json200, unwrap } from '../api/client.js';
import { connectionEdit, unwrapEdit } from '../api/edit.js';
import { useSavePresence } from '../api/presence.js';
import { useRecordConnectionSettings } from '../api/queries/connections.js';
import { useConnections } from '../api/queries.js';
import type { operations } from '../api/schema.js';
import { useScreenRequest, useScreenScope } from '../api/screen-request.js';
import { activeWorkspace, useSession } from '../api/session.js';
import {
  useConnector,
  useConnectors,
  usePrepareConnectionWebhook,
  useVerifyConnection,
  VERIFY_CONNECTION,
  type Verification,
} from '../api/sources.js';
import { verifyConnection } from '../api/verification.js';
import { counted } from '../lib/counted.js';
import { docsUrl, setupGuideUrl } from '../lib/docs.js';
import { dayMonthYear, sourceName as kindName } from '../lib/language.js';
import { ago, dayKey, localDayMonth, localHourMinute } from '../lib/since.js';
import {
  COMMON_ROOM_PAUSE_NOTICE,
  COMMON_ROOM_PUSH,
  canTogglePause,
  isManualSource,
  isPushSource,
  kindOf,
  reconnectHref,
} from '../lib/source-catalogue.js';
import {
  isCompletedImport,
  isDestinationConnection,
  sourceHealth,
  sourceName,
} from '../lib/source-health.js';
import type { SourceTab } from '../lib/source-tabs.js';
import { uiErrorMessage, uiErrorText } from '../lib/ui-error-text.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Confirm } from '../ui/Confirm.js';
import { CopyButton } from '../ui/Copy.js';
import { DetailHero } from '../ui/DetailHero.js';
import { Disclosure } from '../ui/Disclosure.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { FactStrip, Fact as KeyFact } from '../ui/Facts.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { LoadError } from '../ui/LoadError.js';
import { LogCell, LogRow, LogTable } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import { SetupGuide } from '../ui/OwnAppSteps.js';
import { Control, cx, MenuItem, MoreMenu, menuRow } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';
import { DETAIL_TABS, grouped, PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import type { DotTone } from '../ui/StatusDot.js';
import { DotPill, ResultDot } from '../ui/StatusDot.js';
import { StatusWord } from '../ui/StatusWord.js';
import { Switch } from '../ui/Switch.js';
import { tabClass } from '../ui/Tabs.js';
import { Tooltip } from '../ui/Tooltip.js';
import { BettermodeSettings } from './BettermodeSettings.js';
import { CircleAttendance } from './CircleAttendance.js';
import { CircleChatCheck } from './CircleChatCheck.js';
import { CircleCourses } from './CircleCourses.js';
import { CircleRestartPrompt } from './CircleRestartPrompt.js';
import { CollectionSettings } from './CollectionSettings.js';
import { ConnectionReadiness, useSetupStatus } from './ConnectionReadiness.js';
import { CrmFacts } from './CrmFacts.js';
import { DevCollection } from './DevCollection.js';
import { GenericSourceSettings } from './GenericSourceSettings.js';
import { GithubRepositoryAccess } from './GithubRepositoryAccess.js';
import { HubspotSettings } from './HubspotSettings.js';
import { LumaCredentials } from './LumaCredentials.js';
import { LumaRoster } from './LumaRoster.js';
import { SavedConnectorSettings } from './SavedConnectorSettings.js';
import { SlackExportUpload } from './SlackExportUpload.js';
import { SnowflakeSettings } from './SnowflakeSettings.js';
import { checkRows, factRows, HumanSteps } from './SourceFacts.js';
import { SourceIntake } from './SourceIntake.js';
import { maskWebhookUrl, webhookUrlCarriesSecret } from './SourceWebhook.js';
import { TypeformSettings } from './TypeformSettings.js';
import { ZoomAppCredentials } from './ZoomAppCredentials.js';
import { ZoomAttendanceSettings } from './ZoomAttendanceSettings.js';

/**
 * The two places one connection's page can live. A write-only connection holds
 * the credential a destination writes with and nothing is read from it, so its
 * page belongs to Destinations, not Sources; the screen is the same either way.
 */
type Area = 'sources' | 'destinations';
declare module '@tanstack/react-router' {
  interface HistoryState {
    /** Opens a confirmation dialog. A navigation never prepares a webhook by itself. */
    confirmWebhook?: string;
  }
}
const SOURCE_PATH = '/sources/$id';
const DESTINATION_CONNECTION_PATH = '/destinations/connections/$id';
const pathFor = (connection: Pick<Connection, 'direction'>) =>
  isDestinationConnection(connection) ? DESTINATION_CONNECTION_PATH : SOURCE_PATH;

/**
 * The latest call of a keyed mutation for one connection, from whichever
 * screen made it. The Sources row menu verifies and then navigates here;
 * the page that shows the answer is not the component
 * that asked, so it reads the mutation cache rather than its own hook.
 */
function useLatest<T>(
  key: readonly string[],
  id: string,
): MutationState<T, Error, string> | undefined {
  const states = useMutationState({
    filters: { mutationKey: key, predicate: (m) => m.state.variables === id },
    select: (m) => m.state as MutationState<T, Error, string>,
  });
  return states.at(-1);
}

/** "Today 13:00", "Yesterday 09:30", "17 Sep 10:00": short enough for the run row's time lane. */
function when(iso: string): string {
  const at = new Date(iso);
  const time = localHourMinute(at);
  const day = dayKey(iso);
  return day === 'Today' || day === 'Yesterday' ? `${day} ${time}` : `${localDayMonth(at)} ${time}`;
}

function duration(from: string, to: string | undefined): string {
  if (to === undefined) return '';
  const seconds = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

type Run = NonNullable<Connection['lastRun']>;
type Checked = NonNullable<Connection['lastVerify']>;

function runSummary(run: Run, label?: string): string {
  const kind = label ?? run.kind.charAt(0).toUpperCase() + run.kind.slice(1);
  if (run.status === 'deferred') return `${kind} · waiting to retry`;
  if (run.status === 'running')
    return run.progress
      ? `${kind} · page ${run.progress.done}${run.progress.estimated ? ` of ~${run.progress.estimated}` : ''}`
      : `${kind} · running`;
  if (run.status === 'failed') return `${kind} failed${run.error ? ` · ${run.error}` : ''}`;
  return `${kind} · ${run.status}`;
}

/** The presence sources, read once for the page: `Presence.tsx`'s query, under the same key. */
function usePresenceSources(enabled = true) {
  return useQuery({
    queryKey: ['presence', 'sources'],
    enabled,
    queryFn: async () => unwrap(await api.GET('/v1/presence', { params: { query: { limit: 1 } } })),
  });
}

export function Source() {
  const { id } = useParams({ from: SOURCE_PATH });
  const search = useSearch({ from: SOURCE_PATH });
  const presence = usePresenceSources();
  return (
    <ConnectionScreen
      key={id}
      area="sources"
      intake={search.intake}
      id={id}
      requestedTab={search.tab}
      presence={presence}
    />
  );
}

/** A write-only connection's page, under Destinations. */
export function DestinationConnection() {
  const { id } = useParams({ from: DESTINATION_CONNECTION_PATH });
  const search = useSearch({ from: DESTINATION_CONNECTION_PATH });
  const presence = usePresenceSources();
  return (
    <ConnectionScreen
      key={id}
      area="destinations"
      id={id}
      requestedTab={search.tab}
      presence={presence}
    />
  );
}

function ConnectionScreen({
  intake,
  area,
  id,
  requestedTab,
  presence,
}: {
  area: Area;
  id: string;
  intake?: string | undefined;
  requestedTab: SourceTab | undefined;
  presence: ReturnType<typeof usePresenceSources>;
}) {
  const phone = usePhone();
  const navigate = useNavigate();
  const [urlChanged, setUrlChanged] = useState(false);
  const session = useSession();
  const isOwner = activeWorkspace(session.data)?.role === 'owner';
  const connections = useConnections();
  const connectors = useConnectors();
  const all = connections.data?.connections ?? [];
  const c = all.find((connection) => connection.id === id);
  const kind = c ? kindOf(c) : '';
  const archivedJudgment = kind === 'judgment';
  // The first compatibility push creates a source outside the installable catalogue.
  const compat = kind === COMMON_ROOM_PUSH;
  const setup = useConnector(archivedJudgment || compat ? '' : kind);
  const connector = connectors.data?.connectors.find((k) => k.kind === kind);
  const kindLabel = compat ? kindName(kind) : kind;
  const connectorName = connector?.name ?? kindLabel;
  const verify = useVerifyConnection(kind);
  const prepare = usePrepareConnectionWebhook(id);
  const lastVerify = useLatest<Verification>(VERIFY_CONNECTION, id);
  const client = useQueryClient();
  // A CSV upload is acknowledged before its worker updates the source. The
  // cached connection can still say "Never run" even after the last batch
  // has finished. Check delivery metadata only, including on a later visit.
  const csvPending = useQuery({
    queryKey: ['csv-pending', id],
    enabled: kind === 'csv' && c?.browserUpload === true,
    gcTime: 0,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/inbound', {
          params: { query: { connection: id, status: 'received', limit: 1 } },
          signal,
        }),
      ).events.length > 0,
    refetchInterval: ({ state }) => {
      if (!state.data || state.error || c?.status !== 'active') return false;
      return state.dataUpdateCount < 5 ? 2_000 : 10_000;
    },
  });
  useEffect(() => {
    if (csvPending.data !== false) return;
    void client.invalidateQueries({ queryKey: ['connections'] });
    void client.invalidateQueries({ queryKey: ['connection-stats', id] });
    void client.invalidateQueries({ queryKey: ['connection-runs', id] });
    void client.invalidateQueries({ queryKey: ['setup-status'] });
  }, [csvPending.data, client, id]);
  const pause = useMutation({
    mutationFn: async (connection: Connection) =>
      unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connection.id } },
          body: { status: connection.status === 'paused' ? 'active' : 'paused' },
        }),
      ),
    onSuccess: () =>
      void Promise.all([
        client.invalidateQueries({ queryKey: ['connections'] }),
        client.invalidateQueries({ queryKey: ['digest'] }),
      ]),
  });
  const run = useMutation({
    mutationFn: async (connection: Connection & { restart?: boolean }) =>
      unwrap(
        await api.POST('/v1/connections/{id}/backfill', {
          params: { path: { id: connection.id } },
          body: connection.restart ? { cursor: null } : {},
        }),
      ),
    onSuccess: () =>
      void Promise.all([
        client.invalidateQueries({ queryKey: ['connections'] }),
        client.invalidateQueries({ queryKey: ['digest'] }),
      ]),
  });

  // The list exposes the latest import, not a job lookup. Remember the run
  // present at submission so an old success cannot complete a queued request.
  const runForSource = run.variables?.id === id;
  const submitted = runForSource && run.data?.status === 'enqueued';
  const observedRun =
    submitted &&
    c?.lastRun &&
    c.lastRun.kind !== 'webhook' &&
    c.lastRun.startedAt !== run.variables?.lastRun?.startedAt
      ? c.lastRun
      : undefined;
  // A delivery can become the latest run before the refused import is seen.
  const refused =
    submitted && c?.restartRequired !== undefined && run.variables?.restartRequired === undefined;
  const followingRun =
    submitted &&
    !refused &&
    (!observedRun || observedRun.status === 'running' || observedRun.status === 'deferred');
  const { refetch } = connections;
  const { reset: resetRun } = run;
  useEffect(() => {
    if (!submitted) return;
    if (!followingRun) {
      void client.invalidateQueries({ queryKey: ['connection-stats', id] });
      void client.invalidateQueries({ queryKey: ['connection-runs', id] });
      resetRun();
      return;
    }
    const timer = window.setInterval(() => void refetch({ cancelRefetch: false }), 5_000);
    return () => window.clearInterval(timer);
  }, [submitted, followingRun, refetch, resetRun, client, id]);

  const router = useRouter();
  const menuIntent = useLocation({ select: (location) => location.state.confirmWebhook });
  const openedFromSources = useRef(menuIntent === id);
  const [webhookConfirm, setWebhookConfirm] = useState<string | undefined>(() => menuIntent);
  const [circleRestartFor, setCircleRestartFor] = useState<string>();
  const config = useQuery({
    queryKey: ['connection', id],
    enabled: isOwner && !!c && !archivedJudgment,
    queryFn: async () =>
      unwrap(await api.GET('/v1/connections/{id}', { params: { path: { id } } })),
  });
  // A push source somebody happened to call Manual still has an address to send to.
  const manual = !!c && isManualSource(c) && (!config.data || config.data.config.manual === true);
  const webhook = (connector?.webhook ?? false) && !manual;
  const presenceSource = presence.data?.sources.find((source) => source.connectionId === id);
  const today = new Date().toISOString().slice(0, 10);
  const presenceToday = useQuery({
    queryKey: ['presence', id, today],
    enabled: kind === 'slack' && presenceSource?.enabled === true,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/presence', {
          params: { query: { connectionId: id, from: today, to: today, limit: 1 } },
        }),
      ),
  });
  const push = isPushSource(kind);
  const slackUpload = kind === 'slack-export' && c?.browserUpload === true;
  const tabs: SourceTab[] = [
    'overview',
    // Nothing is read through a write-only connection, so it has no runs.
    ...(!push && c?.direction !== 'sink' ? ['runs' as const] : []),
    ...(push || webhook || slackUpload ? ['intake' as const] : []),
    'settings',
  ];
  const tab: SourceTab = requestedTab && tabs.includes(requestedTab) ? requestedTab : 'overview';
  const path = area === 'destinations' ? DESTINATION_CONNECTION_PATH : SOURCE_PATH;
  const goTo = (t: SourceTab) =>
    void navigate({
      to: path,
      params: { id },
      search: t === 'overview' ? {} : { tab: t },
    });
  const setupStatus = useSetupStatus(
    !!c &&
      !archivedJudgment &&
      (tab === 'overview' || tab === 'settings' || (tab === 'runs' && c.direction !== 'sink')),
    // A direct visit needs the last import even after a poll restored the
    // source to active. Avoid polling workspace-wide setup on idle run lists.
    tab !== 'runs' || followingRun,
  );
  const readiness = setupStatus.data?.connections.find((row) => row.id === id);
  const setupNeedsAttention =
    readiness &&
    (!readiness.auth.configured ||
      readiness.warnings?.length ||
      readiness.missing.length ||
      readiness.lastImport?.status === 'failed' ||
      readiness.lastDelivery?.status === 'failed');
  const prepareWebhook = () => {
    setWebhookConfirm(id);
  };

  if (c === undefined)
    return (
      <>
        <Header area={area} name={connections.isPending ? '' : 'Not found'} />
        <div className="px-4 md:px-6 py-6 text-base text-muted">
          {connections.error ? (
            <ErrorLine onRetry={() => void connections.refetch()}>
              {connections.error instanceof ApiError && connections.error.code === 'DATABASE'
                ? "Can't reach the database. Try again shortly."
                : connections.error.message}
            </ErrorLine>
          ) : connections.isPending ? (
            <SourceSkeleton />
          ) : (
            <p>
              {area === 'destinations' ? 'No connection with this id.' : 'No source with this id.'}{' '}
              {area === 'destinations' ? (
                <Link to="/destinations" className="text-accent-text">
                  All destinations
                </Link>
              ) : (
                <Link to="/sources" className="text-accent-text">
                  All sources
                </Link>
              )}
            </p>
          )}
        </div>
      </>
    );

  // A link to the other area's page (an older bookmark, an OAuth return, a
  // card elsewhere in the app) lands in the area for this connection kind.
  if (pathFor(c) !== path)
    return (
      <Navigate
        to={pathFor(c)}
        params={{ id }}
        search={tab === 'overview' ? {} : { tab }}
        replace
      />
    );

  const name = sourceName(c);
  const health = sourceHealth(c);
  // The saved position no longer fits the source: resuming it fails every time.
  const restartRequired = c.restartRequired !== undefined;
  const startImport = () => run.mutate(restartRequired ? { ...c, restart: true } : c);
  const sink = c.direction === 'sink';
  const stopped = c.status === 'needs_reauth' || c.status === 'disconnected';
  // A browser-upload CSV has no server file for Run now to read.
  const runnable = !sink && !push && kind !== 'enrichment' && c.browserUpload !== true;
  const reconnect = reconnectHref(c);
  const auth = setup.data?.auth;
  const noAuth =
    kind === 'enrichment' &&
    config.data?.config.provider === 'mcp' &&
    config.data.config.auth === 'none';
  const canCheck = !stopped || (noAuth && c.status === 'needs_reauth');
  const tokenInput = setup.data?.inputs.find(
    (input) =>
      !noAuth &&
      input.kind === 'secret' &&
      ((auth?.kind === 'oauth2' && auth.tokenInputs?.includes(input.name)) ||
        (kind === 'segment' && input.name === 'publicApiToken') ||
        ['apiKey', 'accessToken', 'token'].includes(input.name)),
  );
  // Config and credential edits clear the persisted check. The connection
  // list is refreshed after verification and owns the current capabilities.
  const checked = c.lastVerify;
  const paired = all.some(
    (other) => other.id !== c.id && other.teamId !== undefined && other.teamId === c.teamId,
  );
  const capabilities = capabilityRows(
    c,
    checked,
    paired,
    isOwner ? config.data?.config?.history : undefined,
    presenceSource,
    presenceToday.data?.perDay?.[0]?.members,
  );
  const missing = capabilities.filter((row) => row.state === false).length;
  const optional = capabilities.filter((row) => row.state === null).length;
  const workspace =
    kind === 'slack' && typeof checked?.details.team === 'string'
      ? checked.details.team
      : undefined;
  const metadata = [
    archivedJudgment
      ? 'Legacy enrichment source'
      : workspace
        ? `${workspace} workspace`
        : kindLabel,
    sink
      ? 'writes only'
      : `${grouped(c.identityCount)} ${c.identityCount === 1 ? 'account' : 'accounts'}`,
    ...(c.lastEventAt ? [`last event ${ago(c.lastEventAt)}`] : []),
  ].join(' · ');
  const tokenRepair =
    !archivedJudgment && !reconnect && (kind === 'slack' || !!tokenInput || kind === 'luma');
  const stateLabel = archivedJudgment
    ? 'Archived'
    : stopped
      ? 'Disconnected'
      : csvPending.data && c.status === 'active' && health.state !== 'attention'
        ? 'Importing…'
        : health.state === 'healthy'
          ? 'Connected'
          : health.state === 'attention'
            ? 'Needs attention'
            : health.sentence;
  const inHistoryTab = tab === 'overview' || tab === 'settings';
  const repairing = stopped && tokenRepair && tab === 'settings' && isOwner;
  const credentials = {
    connection: c,
    config: config.data?.config,
    tokenInput,
    onImport: () => run.mutateAsync({ ...c, restart: true }),
    importing: followingRun,
    onCancel: () => goTo('overview'),
  };
  const guide = setupGuideUrl(kind);
  const checkAgain = () => verify.mutate(c.id);

  const recentActivity = push ? (
    <RecentDeliveries connectionId={c.id} onAll={() => goTo('intake')} />
  ) : sink ? null : (
    <Runs key={c.id} connection={c} recent following={followingRun} />
  );
  const sourceMenu =
    isOwner && !archivedJudgment ? (
      <MoreMenu label={`Actions for ${name}`}>
        {(close) => (
          <>
            {kind !== 'slack-export' && (
              <MenuItem
                disabled={verify.isPending}
                onClick={() => {
                  checkAgain();
                  close();
                }}
              >
                Check again
              </MenuItem>
            )}
            {reconnect && (
              <a href={reconnect} role="menuitem" className={menuRow}>
                Reconnect
              </a>
            )}
            {webhook && (
              <MenuItem
                disabled={prepare.isPending}
                onClick={() => {
                  prepareWebhook();
                  close();
                }}
              >
                Webhook URL
              </MenuItem>
            )}
            {canTogglePause(c) && (
              <MenuItem
                disabled={pause.isPending}
                onClick={() => {
                  pause.mutate(c);
                  close();
                }}
              >
                {c.status === 'paused' ? 'Resume' : 'Pause'}
              </MenuItem>
            )}
          </>
        )}
      </MoreMenu>
    ) : null;

  return (
    <>
      <Header
        area={area}
        name={name}
        phoneActions={sourceMenu}
        actions={
          isOwner &&
          !archivedJudgment && (
            <>
              {runnable && !stopped && kind !== 'slack-export' && (
                <Tooltip
                  content={
                    restartRequired
                      ? `Reads ${connectorName} again from the beginning. Records already imported are not added twice.`
                      : `Reads new pages from ${connectorName} now, resuming where the last run stopped.`
                  }
                >
                  <Control
                    disabled={
                      (runForSource && run.isPending) ||
                      followingRun ||
                      stopped ||
                      health.state === 'ingesting'
                    }
                    onClick={startImport}
                  >
                    {restartRequired ? 'Restart import' : 'Run now'}
                  </Control>
                </Tooltip>
              )}
              {kind === 'slack-export' && (
                <Control onClick={() => goTo('settings')}>Upload another ZIP</Control>
              )}
              {kind === 'csv' && c.browserUpload === true && (
                <Control onClick={() => void navigate({ to: '/import' })}>Upload a CSV</Control>
              )}
              {sourceMenu}
            </>
          )
        }
      />

      <ScrollPage>
        {c.issues?.map((issue) => (
          <Link
            key={issue.id}
            className="block px-6 pt-3 text-accent-text"
            to="/attention"
            search={{ item: issue.id, connection_id: c.id, area: 'sources' }}
          >
            {issue.reason === 'waiting_for_sync'
              ? 'Connection restored · Waiting for a successful sync'
              : issue.reason.replaceAll('_', ' ')}{' '}
            · {issue.assigned ? 'Assigned' : 'Unassigned'} · View issue →
          </Link>
        ))}
        <div data-testid="source-summary" className="shrink-0">
          <DetailHero
            lead={
              <span className="flex size-14 items-center justify-center rounded-panel border border-rule bg-wash">
                <SourceIcon kind={kind} name={name} size={25} />
              </span>
            }
            name={name}
            status={
              <DotPill
                tone={
                  archivedJudgment
                    ? 'quiet'
                    : stopped || health.state === 'attention'
                      ? 'danger'
                      : health.state === 'healthy'
                        ? 'healthy'
                        : 'waiting'
                }
              >
                {stateLabel}
              </DotPill>
            }
            meta={
              <>
                {/* First, so a long URL after it cannot cut it off. */}
                {!stopped && missing > 0 && (
                  <span>
                    {missing} {missing === 1 ? 'capability' : 'capabilities'} missing
                  </span>
                )}
                {!stopped && missing > 0 && ' · '}
                {phone && typeof config.data?.config.baseUrl === 'string'
                  ? config.data.config.baseUrl
                  : metadata}
              </>
            }
            end={
              <>
                {phone && isOwner && runnable && !stopped && kind !== 'slack-export' && (
                  <Control
                    disabled={run.isPending || followingRun || health.state === 'ingesting'}
                    onClick={startImport}
                  >
                    {restartRequired ? 'Restart import' : 'Run now'}
                  </Control>
                )}
                {archivedJudgment && isOwner && (
                  <Link
                    to="/settings"
                    search={{ section: 'matching' }}
                    className="pressable rounded-control border border-rule px-3 py-1.5 text-base hover:bg-wash"
                  >
                    Matching settings
                  </Link>
                )}
                {!archivedJudgment && canCheck && kind !== 'slack-export' && isOwner && (
                  <Tooltip
                    content={
                      push
                        ? 'Checks the saved push settings. Send a test event to check delivery.'
                        : `Re-checks the token and its scopes with ${connectorName} and updates this list.`
                    }
                  >
                    <Control disabled={lastVerify?.status === 'pending'} onClick={checkAgain}>
                      {lastVerify?.status === 'pending' ? 'Checking…' : 'Verify now'}
                    </Control>
                  </Tooltip>
                )}
                {isOwner && c.status === 'paused' && (
                  <Control disabled={pause.isPending} onClick={() => pause.mutate(c)}>
                    Resume
                  </Control>
                )}
                {isOwner && !archivedJudgment && stopped && reconnect && (
                  <a
                    href={reconnect}
                    className="pressable shrink-0 rounded-control border border-rule px-3 py-1.5 text-base text-ink hover:bg-wash"
                  >
                    Reconnect
                  </a>
                )}
                {isOwner && stopped && tokenRepair && !repairing && (
                  <Control
                    variant="bare"
                    className="shrink-0 bg-ink font-medium text-ground"
                    onClick={async () => {
                      await navigate({
                        to: path,
                        params: { id },
                        search: { tab: 'settings' },
                      });
                      document
                        .querySelector<HTMLElement>(
                          '#credentials summary, #credentials input[type="password"]',
                        )
                        ?.focus({ preventScroll: true });
                    }}
                  >
                    Replace token
                  </Control>
                )}
              </>
            }
          />
        </div>

        <nav
          aria-label="Source sections"
          className={cx(DETAIL_TABS, 'max-md:overflow-x-auto max-md:px-4 max-md:top-topbar-m')}
        >
          {tabs.map((t) => (
            <Link
              key={t}
              activeOptions={{ exact: true, includeSearch: true }}
              aria-current={tab === t ? 'page' : undefined}
              to={path}
              params={{ id }}
              search={t === 'overview' ? {} : { tab: t }}
              className={tabClass(tab === t)}
            >
              {
                { overview: 'Overview', runs: 'Runs', intake: 'Intake log', settings: 'Settings' }[
                  t
                ]
              }
            </Link>
          ))}
        </nav>

        {lastVerify?.status === 'pending' && (
          <p role="status" className="border-b border-rule px-4 md:px-6 py-3 text-base">
            Checking connection…
          </p>
        )}
        {lastVerify?.status === 'error' && (
          <ErrorLine className="px-4 md:px-6 py-3">
            {lastVerify.error ? uiErrorMessage(lastVerify.error) : null}
          </ErrorLine>
        )}
        {lastVerify?.status === 'success' && lastVerify.data?.details.retryable === true && (
          <p role="status" className="border-b border-rule px-4 md:px-6 py-3 text-base">
            {uiErrorText(lastVerify.data.message)}
          </p>
        )}

        {((runForSource && (run.data || run.error)) || pause.error) && (
          <p
            role={run.error || pause.error ? 'alert' : 'status'}
            className="border-b border-rule px-4 md:px-6 py-3 text-base"
          >
            {(run.error ? uiErrorMessage(run.error) : undefined) ??
              (pause.error ? uiErrorMessage(pause.error) : undefined) ??
              (run.data?.status === 'enqueued' ? (
                observedRun ? (
                  'Run in progress.'
                ) : (
                  'Run queued.'
                )
              ) : (
                <Tooltip
                  content="Start the worker to process queued imports."
                  docsHref={docsUrl('self-hosting/worker')}
                >
                  No worker is running, so this can't start yet.
                </Tooltip>
              ))}
          </p>
        )}

        {compat && c.status === 'paused' && (
          <p className="border-b border-rule px-4 md:px-6 py-3 text-base">
            {COMMON_ROOM_PAUSE_NOTICE}
          </p>
        )}
        {inHistoryTab && (
          <div className="px-4 pt-6 md:px-7">
            {(stopped || archivedJudgment || (phone && health.state === 'attention')) && (
              <div
                className={cx(
                  'flex items-start gap-4 rounded-sheet md:rounded-panel border p-4 md:px-5 md:py-5',
                  archivedJudgment
                    ? 'border-rule bg-wash/60'
                    : 'border-accent-tint bg-accent-wash md:border-danger/25 md:bg-danger/5',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cx(
                    'hidden md:grid size-9 shrink-0 place-items-center rounded-control',
                    archivedJudgment ? 'bg-wash' : 'bg-danger/10 text-danger',
                  )}
                >
                  <svg
                    aria-hidden="true"
                    width="20"
                    height="20"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                  >
                    {archivedJudgment ? (
                      <path d="M3 4h18v4H3z M5 8v12h14V8 M9 12h6" />
                    ) : (
                      <>
                        <circle cx="12" cy="12" r="9" />
                        <path d="M10 8v8m4-8v8" />
                      </>
                    )}
                  </svg>
                </span>
                <div>
                  <h3 className="text-title font-semibold">
                    {phone && !stopped && !archivedJudgment
                      ? health.sentence
                      : archivedJudgment
                        ? 'Judgment has been archived'
                        : repairing
                          ? `Replace the ${kind === 'slack' ? 'Slack bot' : name} token`
                          : tokenRepair
                            ? `${name} needs a new token`
                            : `${name} is disconnected`}
                  </h3>
                  <p className="mt-1 text-base text-muted">
                    {phone && !archivedJudgment && !repairing && isOwner
                      ? checked?.message
                        ? safeStatus(checked.message)
                        : health.sentence
                      : archivedJudgment
                        ? 'Judgment is now managed in Matching settings. This source is kept for its history.'
                        : !isOwner
                          ? 'Ask a workspace owner to restore this connection.'
                          : repairing
                            ? `Enter the token for ${workspace ? `the ${workspace} workspace` : 'this connection'}. Saving it will check the connection.`
                            : tokenRepair
                              ? 'Replace the saved token to resume imports.'
                              : reconnect
                                ? 'Reconnect with the provider to restore access.'
                                : 'Review the connection settings to restore access.'}
                  </p>
                  {phone && !archivedJudgment && (
                    <div className="mt-4 flex flex-col gap-4">
                      {setup.data?.humanSteps &&
                        tokenRepair &&
                        (setup.data.ownApp ? (
                          <SetupGuide
                            setup={{
                              ...setup.data,
                              instanceApp:
                                config.data?.config.app === 'customer'
                                  ? false
                                  : !!setup.data.instanceApp,
                            }}
                          />
                        ) : (
                          <HumanSteps steps={setup.data.humanSteps} />
                        ))}
                      {isOwner &&
                        !repairing &&
                        (reconnect ? (
                          <a
                            href={reconnect}
                            className="pressable flex min-h-topbar-m items-center justify-center rounded-sheet bg-accent px-4 text-base font-semibold text-on-accent"
                          >
                            Reconnect
                          </a>
                        ) : (
                          <Control
                            variant="accent"
                            className="w-full min-h-topbar-m justify-center rounded-sheet"
                            disabled={verify.isPending}
                            onClick={() => {
                              const action = c.health?.fix?.action;
                              if (action === 'open_log') goTo('intake');
                              else if (
                                tokenRepair ||
                                action === 'open_setup' ||
                                action === 'finish_rotation' ||
                                action === 'replace_token'
                              )
                                goTo('settings');
                              else checkAgain();
                            }}
                          >
                            {tokenRepair
                              ? 'Replace token'
                              : c.health?.fix?.action === 'open_log'
                                ? 'Open intake log'
                                : c.health?.fix?.action === 'open_setup' ||
                                    c.health?.fix?.action === 'finish_rotation'
                                  ? 'Review settings'
                                  : 'Check again'}
                          </Control>
                        ))}
                    </div>
                  )}
                </div>
              </div>
            )}
            {phone && tab === 'overview' && !sink && (
              <div className="mt-6">
                <FactStrip label="Source facts" columns={3} phoneColumns={3}>
                  <KeyFact
                    label="Matching"
                    value={
                      c.matching?.share != null && c.identityCount
                        ? `${Math.round(c.matching.share * 100)}%`
                        : '—'
                    }
                  />
                  <KeyFact label="Accounts" value={grouped(c.identityCount)} />
                  <KeyFact
                    label="Last good sync"
                    value={c.lastSuccessAt ? ago(c.lastSuccessAt) : '—'}
                  />
                </FactStrip>
              </div>
            )}
            {repairing && (
              <div id="credentials" className="source-history-section">
                <AccessSettings
                  {...credentials}
                  tokenInput={
                    kind === 'luma' ? { name: 'apiKey', label: 'Calendar API key' } : tokenInput
                  }
                />
              </div>
            )}
            <div className={cx('source-history-section', phone && tab === 'overview' && 'hidden')}>
              <SettingsSection title="Last recorded check">
                <LastCheck
                  result={checked}
                  kind={kind}
                  showFacts={tab === 'settings' && !archivedJudgment}
                  historical={stopped || archivedJudgment}
                />
              </SettingsSection>
            </div>
            {archivedJudgment ? (
              <div className="source-history-section">
                <SettingsSection title="Source details">
                  <dl>
                    <Fact as="dl" label="Source kind">
                      Enrichment
                    </Fact>
                    <Fact as="dl" label="Accounts">
                      {grouped(c.identityCount)}
                    </Fact>
                  </dl>
                </SettingsSection>
              </div>
            ) : (
              tab === 'overview' &&
              !phone &&
              !push &&
              !sink && <LatestImport connection={c} setup={setupStatus} />
            )}
          </div>
        )}
        {phone && tab === 'overview' && !archivedJudgment && (
          <div className="px-4 pt-6">{recentActivity}</div>
        )}
        {!archivedJudgment && inHistoryTab && (
          <Disclosure
            key={tab}
            inset={false}
            title={tab === 'settings' ? 'Connection settings' : 'Source details and activity'}
            defaultOpen={
              prepare.status === 'success' ||
              (!repairing &&
                !(phone && tab === 'overview') &&
                (tab === 'settings' ||
                  (!stopped && (health.state !== 'healthy' || !!missing || !!setupNeedsAttention))))
            }
            className="mt-3 [&>summary]:mx-4 md:[&>summary]:mx-7"
          >
            {!stopped && !manual && (
              <div className="px-4 md:px-6 pt-5">
                <ConnectionReadiness
                  id={id}
                  sink={c.direction === 'sink'}
                  webhook={webhook}
                  authRepair={
                    c.health?.reason === 'reconnect_required' &&
                    (c.health.fix?.action === 'reconnect' ||
                      c.health.fix?.action === 'replace_token')
                      ? {
                          action: c.health.fix.action,
                          href: reconnect ?? `/sources/${encodeURIComponent(c.id)}?tab=settings`,
                        }
                      : undefined
                  }
                  actions={
                    isOwner
                      ? {
                          settings: () => goTo('settings'),
                          verify: checkAgain,
                          runs: () => goTo('runs'),
                          delivery: () => goTo('intake'),
                          ...(runnable && !stopped
                            ? {
                                import: startImport,
                                restart: c.restartRequired,
                              }
                            : {}),
                          webhook: prepareWebhook,
                          busy:
                            verify.isPending ||
                            prepare.isPending ||
                            run.isPending ||
                            followingRun ||
                            health.state === 'ingesting',
                        }
                      : undefined
                  }
                />
              </div>
            )}
            {tab === 'overview' && (
              <div className="flex grow gap-6 md:gap-10 px-4 md:px-6 py-6 max-xl:flex-col">
                <div className="flex min-w-0 grow flex-col gap-7">
                  <section
                    aria-label={
                      stopped ? 'Capabilities at the last check' : 'What this connection can do'
                    }
                    className={cx(
                      'max-md:order-2',
                      lastVerify?.status === 'pending' && 'opacity-60',
                    )}
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-2">
                      <h3 className="text-section font-semibold text-ink">
                        {stopped ? 'Capabilities at the last check' : 'What this connection can do'}
                      </h3>
                      <p className="text-fine text-muted">
                        {lastVerify?.status === 'pending' ? (
                          'Checking…'
                        ) : checked ? (
                          <>
                            Checked {when(checked.checkedAt)}
                            {missing > 0 && ` · ${missing} missing`}
                            {optional > 0 && ` · ${optional} optional`}
                          </>
                        ) : (
                          'Not checked yet'
                        )}
                      </p>
                    </div>
                    <Capabilities
                      key={c.id}
                      connection={c}
                      rows={capabilities}
                      checked={checked}
                      isOwner={isOwner}
                      verify={checkAgain}
                    />
                  </section>
                  {!sink && <SourceStats connection={c} />}
                  {!phone && recentActivity}
                  {sink && (
                    <Tooltip
                      content="Holds the credential a sink writes with; nothing is read from it."
                      docsHref={docsUrl('sinks')}
                    >
                      <Link to="/destinations" className="text-base text-accent-text">
                        Destinations writing through it →
                      </Link>
                    </Tooltip>
                  )}

                  {c.connector === 'piece:hubspot' && <CrmFacts connectionId={c.id} />}
                </div>

                <aside
                  aria-label={`About ${name}`}
                  className="flex w-70 shrink-0 flex-col gap-[18px] border-l border-rule pl-7 max-xl:w-full max-xl:border-l-0 max-xl:pl-0"
                >
                  <div className="flex flex-col gap-1 border-b border-rule pb-[18px]">
                    <span className="text-fine text-muted">Connection id</span>
                    <code className="break-all font-mono text-fine">{c.id}</code>
                  </div>
                  {isOwner &&
                    !sink &&
                    c.kind !== 'enrichment' &&
                    (['slack', 'discourse', 'circle', 'piece:posthog', 'generic'].includes(
                      kindOf(c),
                    ) ||
                      presenceSource) && (
                      <PresenceToggle
                        connection={c}
                        sources={presence}
                        onSetUp={() => goTo('settings')}
                      />
                    )}
                  {isOwner && webhook && (
                    <Fact label="Webhook URL">
                      {/* Once prepared, the address is in Settings. */}
                      <button
                        type="button"
                        disabled={prepare.isPending}
                        onClick={
                          prepare.status === 'success' ? () => goTo('settings') : prepareWebhook
                        }
                        className="text-base text-accent-text hover:underline disabled:opacity-45"
                      >
                        {prepare.status === 'success' ? 'Show URL' : 'Get URL'}
                      </button>
                    </Fact>
                  )}
                  <a
                    href={guide}
                    target="_blank"
                    rel="noreferrer"
                    className="text-base text-accent-text hover:underline"
                  >
                    {connectorName} setup guide ↗
                  </a>
                </aside>
              </div>
            )}

            {tab === 'settings' && (
              <div className="settings-sections flex max-w-[1000px] flex-col gap-7 px-4 md:px-6 py-6">
                <SettingsSection title="Connection">
                  <div className="flex items-center gap-3.5 rounded-sheet border border-rule px-4 py-3.5">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-panel bg-wash">
                      <SourceIcon kind={kindOf(c)} name={name} size={20} />
                    </span>
                    <div className="flex min-w-0 grow flex-col gap-0.5">
                      <span className="truncate text-row font-medium text-ink">{name}</span>
                      <span className="text-fine text-muted">
                        Added {dayMonthYear(c.createdAt)}
                        {compat && ' · Uses a Datum API key'}
                        {!compat &&
                          kind !== 'slack-export' &&
                          (c.hasCredentials ? ' · credential stored' : ' · no stored credential')}
                      </span>
                    </div>
                    {c.status === 'disconnected' ? (
                      <span className="text-danger">Disconnected</span>
                    ) : isCompletedImport(c) ? (
                      <span className="text-base">{health.sentence}</span>
                    ) : (
                      <span className="shrink-0">
                        <StatusWord family="source" state={health.state} />
                      </span>
                    )}
                  </div>
                  {isOwner &&
                    config.data &&
                    ['meetup', 'piece:youtube', 'piece:zoom'].includes(kind) && (
                      <dl className="grid grid-cols-[120px_1fr] gap-x-4 gap-y-2 text-base">
                        {kind === 'meetup' && (
                          <>
                            <dt className="text-fine text-muted">Group</dt>
                            <dd>{String(config.data.config.urlname ?? 'Not configured')}</dd>
                          </>
                        )}
                        {kind === 'piece:youtube' && (
                          <>
                            <dt className="text-fine text-muted">Uploads playlist</dt>
                            <dd>
                              {String(config.data.config.uploads_playlist ?? 'Not configured')}
                            </dd>
                          </>
                        )}
                        {kind === 'piece:zoom' && (
                          <>
                            <dt className="text-fine text-muted">Zoom product</dt>
                            <dd>
                              {config.data.config.product === 'events' ? 'Events' : 'Webinars'}
                            </dd>
                          </>
                        )}
                      </dl>
                    )}
                  {isOwner && reconnect && (
                    <div className="flex items-center gap-3">
                      <a
                        href={reconnect}
                        className="pressable inline-flex shrink-0 items-center rounded-control border border-rule px-2.5 py-[7px] text-base text-ink hover:bg-wash"
                      >
                        Reconnect
                      </a>
                      <span className="text-fine text-muted">
                        Signs in again with the same account; nothing already imported changes.
                      </span>
                    </div>
                  )}
                  <ErrorLine>{setup.error?.message}</ErrorLine>
                </SettingsSection>

                {setup.data?.ownApp && (
                  <SettingsSection title="Connection setup">
                    <SetupGuide
                      setup={{
                        ...setup.data,
                        instanceApp:
                          config.data?.config.app === 'customer' ? false : !!setup.data.instanceApp,
                      }}
                    />
                  </SettingsSection>
                )}
                {isOwner && config.data && setup.data && (
                  <SavedConnectorSettings
                    connectionId={c.id}
                    config={config.data.config}
                    setup={setup.data}
                    onRestart={() => run.mutateAsync({ ...c, restart: true })}
                    importing={followingRun || health.state === 'ingesting' || stopped}
                  />
                )}
                {isOwner && (
                  <div
                    id={repairing ? undefined : 'credentials'}
                    className="flex scroll-mt-14 flex-col gap-7 empty:hidden"
                  >
                    {repairing ? (
                      kind !== 'luma' && <ConnectorOptions {...credentials} />
                    ) : (
                      <ConnectionSettings {...credentials} />
                    )}
                  </div>
                )}
                {isOwner && kind === 'dev' && config.data && (
                  <DevCollection
                    key={`dev:${c.id}`}
                    connectionId={c.id}
                    config={config.data.config}
                  />
                )}
                {isOwner && kind === 'github' && (
                  <GithubRepositoryAccess key={c.id} connectionId={c.id} />
                )}
                {isOwner && kind === 'luma' && <LumaRoster key={c.id} connectionId={c.id} />}
                {isOwner && kind === 'circle' && circleRestartFor === c.id && (
                  <CircleRestartPrompt
                    key={`restart:${c.id}`}
                    onRestart={() => run.mutateAsync({ ...c, restart: true })}
                    importing={followingRun || health.state === 'ingesting' || stopped}
                  />
                )}
                {isOwner && kind === 'circle' && config.data && (
                  <CircleAttendance
                    key={`attendance:${c.id}`}
                    connectionId={c.id}
                    config={config.data.config}
                    onScopeChange={() => setCircleRestartFor(c.id)}
                  />
                )}
                {isOwner && kind === 'circle' && config.data && (
                  <CircleCourses
                    key={`courses:${c.id}`}
                    connectionId={c.id}
                    config={config.data.config}
                    onScopeChange={() => setCircleRestartFor(c.id)}
                  />
                )}
                {isOwner && kind === 'circle' && config.data && (
                  <CircleChatCheck
                    key={`chat:${c.id}`}
                    connectionId={c.id}
                    config={config.data.config}
                    onScopeChange={() => setCircleRestartFor(c.id)}
                  />
                )}
                {!stopped &&
                  capabilities.some(
                    (row) =>
                      ['pin', 'manifest', 'connect'].includes(row.action ?? '') &&
                      row.state !== true,
                  ) && (
                    <SettingsSection title="Capability settings">
                      <Capabilities
                        key={c.id}
                        connection={c}
                        rows={capabilities.filter(
                          (row) =>
                            row.action === 'pin' ||
                            row.action === 'manifest' ||
                            row.action === 'connect',
                        )}
                        checked={checked}
                        isOwner={isOwner}
                        verify={checkAgain}
                      />
                    </SettingsSection>
                  )}

                {isOwner &&
                  kind === 'generic' &&
                  config.data &&
                  config.data.config.manual !== true && (
                    <GenericSourceSettings
                      key={`generic:${c.id}`}
                      connectionId={c.id}
                      config={config.data.config}
                      onUrlChanged={() => setUrlChanged(true)}
                    />
                  )}
                {isOwner && webhook && (
                  <SettingsSection title={kind === 'luma' ? 'Live delivery (optional)' : 'Webhook'}>
                    {urlChanged && kind === 'generic' && (
                      <p role="status" className="text-base text-muted">
                        Press <strong>Webhook URL</strong> (or <strong>Refresh webhook URL</strong>)
                        to get the current address.
                      </p>
                    )}
                    {kind === 'luma' && (
                      <p className="text-base text-muted">
                        Add this URL as a webhook in your Luma calendar, then save its signing
                        secret below. Historical imports work without a webhook.
                      </p>
                    )}
                    {kind === 'slack' && <SlackSigningSecret key={c.id} connectionId={c.id} />}
                    <WebhookSettings
                      key={prepare.revision}
                      connection={c}
                      state={prepare}
                      onPrepare={prepareWebhook}
                    />
                    {kind === 'luma' && (
                      <LumaCredentials key={c.id} connectionId={c.id} credential="webhookSecret" />
                    )}
                  </SettingsSection>
                )}

                {isOwner &&
                  !sink &&
                  c.kind !== 'enrichment' &&
                  (['slack', 'discourse', 'circle', 'piece:posthog', 'generic'].includes(
                    kindOf(c),
                  ) ||
                    presenceSource) && (
                    <div className="[&>section]:pl-0">
                      <PresenceSettings key={c.id} connection={c} existing={presence} />
                    </div>
                  )}
                {/* Identifiers last (DESIGN.md: lead with what a person recognises). */}
                <footer className="flex flex-wrap items-baseline gap-x-7 gap-y-2 border-t border-rule pt-4 text-fine text-muted">
                  {kind !== 'slack-export' && (
                    <>
                      <span>
                        Connection id <code className="font-mono text-ink">{c.id}</code>
                      </span>
                      <span>
                        Kind <code className="font-mono text-ink">{kind}</code>
                      </span>
                    </>
                  )}
                  {kind !== 'slack-export' && (
                    <a
                      href={guide}
                      target="_blank"
                      rel="noreferrer"
                      className="text-accent-text hover:underline"
                    >
                      {connectorName} setup guide ↗
                    </a>
                  )}
                </footer>
              </div>
            )}
          </Disclosure>
        )}
        {tab === 'runs' && (
          <div className="px-4 md:px-6 py-6">
            <Runs
              key={c.id}
              connection={c}
              following={followingRun}
              lastImport={setupStatus.isError ? undefined : readiness?.lastImport}
            />
          </div>
        )}

        {tab === 'intake' && (
          <div className="min-w-0 px-4 md:px-6 py-6">
            <SourceIntake
              key={intake ?? c.id}
              initial={intake}
              connectionId={c.id}
              upload={slackUpload}
            />
          </div>
        )}
      </ScrollPage>
      {isOwner && webhook && webhookConfirm === id && (
        <Confirm
          title={`Prepare a webhook for ${name}?`}
          action="Prepare webhook"
          onClose={() => {
            setWebhookConfirm(undefined);
            if (openedFromSources.current) router.history.back();
          }}
          onConfirm={() => {
            void prepare.run('prepare');
            if (openedFromSources.current) {
              openedFromSources.current = false;
              void navigate({
                to: path,
                params: { id },
                search: { tab: 'settings' },
                replace: true,
              });
            } else if (tab !== 'settings') goTo('settings');
            setWebhookConfirm(undefined);
          }}
        >
          Get the webhook URL to connect this source.
        </Confirm>
      )}
    </>
  );
}

/** The shell's header, as a breadcrumb back to Sources. */
function Header({
  area,
  name,
  actions,
  phoneActions,
}: {
  area: Area;
  name: string;
  actions?: ReactNode;
  phoneActions?: ReactNode;
}) {
  return (
    <PageHeader
      parent={
        area === 'destinations'
          ? { label: 'Destinations', to: '/destinations' }
          : { label: 'Sources', to: '/sources' }
      }
      title={name}
      actions={actions}
      phoneActions={phoneActions}
    />
  );
}

function Fact({
  label,
  children,
  as = 'div',
}: {
  label: string;
  children: ReactNode;
  as?: 'div' | 'dl';
}) {
  return as === 'dl' ? (
    <div className="grid grid-cols-[minmax(6rem,min(38%,12rem))_minmax(0,1fr)] items-baseline gap-3 border-b border-rule py-2.5 last:border-0">
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 text-ink [overflow-wrap:anywhere]">{children}</dd>
    </div>
  ) : (
    <div className="flex items-center justify-between gap-4">
      <span className="text-base text-ink">{label}</span>
      {children}
    </div>
  );
}

function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3" aria-label={title}>
      {/* Not `SectionHeading`: theme.css puts only a direct h3 in the left lane. */}
      <h3 className="text-section font-semibold text-ink">{title}</h3>
      {children}
    </section>
  );
}

/** Provider messages can contain terminal instructions; those belong in the docs. */
function safeStatus(message: string): string {
  return (
    message
      .split(/(?:ocmgr\s|curl\s|Run\s+`)/i)[0]
      ?.trim()
      .replace(/[:;]$/, '') || 'Check failed.'
  );
}

type PresenceSource = Json200<'list_presence'>['sources'][number];
type Capability = {
  key: string;
  label: string;
  state: boolean | null | undefined;
  status: string;
  action?:
    | 'email'
    | 'chat'
    | 'dm'
    | 'reconnect'
    | 'pin'
    | 'verify'
    | 'manifest'
    | 'connect'
    | undefined;
  tip?: string;
};
function capabilityRows(
  c: Connection,
  checked: Checked | undefined,
  paired: boolean,
  history: unknown,
  presence: PresenceSource | undefined,
  people: number | undefined,
): Capability[] {
  const d = checked?.details ?? {};
  const team = typeof d.teamId === 'string' ? d.teamId : undefined;
  const configured = typeof d.configuredTeamId === 'string' ? d.configuredTeamId : c.teamId;
  const pinned =
    d.teamIdMatches === false ? false : configured && team ? configured === team : null;
  const pinRow: Capability = {
    key: 'pin',
    label: 'Pinned to team',
    state: pinned,
    status: !team
      ? '—'
      : pinned === true
        ? `Pinned to ${team}${paired ? (kindOf(c) === 'slack' ? ' · paired with the Slack export' : ' · paired with Slack') : ''}`
        : configured
          ? `Pinned to ${configured} · reported workspace ${team}`
          : `Not pinned · reported workspace ${team}`,
    ...(team ? { action: 'pin' as const } : {}),
  };
  if (kindOf(c) !== 'slack') {
    if (!checked)
      return [{ key: 'connection', label: 'Connection', state: undefined, status: '—' }];
    const rows = checkRows(checked.details, { kind: kindOf(c), paired });
    const generic: Capability[] = rows.length
      ? rows.map((row) => ({
          key: row.key,
          label: row.label,
          state: row.ok,
          status: row.ok ? (row.code ?? 'Available') : `Missing${row.code ? ` ${row.code}` : ''}`,
          ...(!row.ok ? { action: 'verify' as const } : {}),
        }))
      : [
          {
            key: 'connection',
            label: 'Connection',
            state: checked.ok,
            status: checked.ok ? 'Passed at last check' : 'Failed at last check',
            ...(!checked.ok ? { action: 'verify' as const } : {}),
          },
        ];
    if (kindOf(c) === 'slack-export') {
      const exportRows = generic.filter((row) => !['teamId', 'teamIdMatches'].includes(row.key));
      if (team) exportRows.push(pinRow);
      for (const row of exportRows) {
        if (['emails', 'emailAccess'].includes(row.key) && row.state === false) {
          row.label = 'Email addresses';
          row.status = 'No email addresses';
          row.action = 'connect';
          row.tip =
            'Some exports omit email addresses; connect the Slack app alongside the export to match people by address.';
        }
      }
      return exportRows;
    }
    return generic;
  }
  const scopes = Array.isArray(d.scopes) ? d.scopes : [];
  const read = Array.isArray(d.scopes)
    ? scopes.includes('users:read') && scopes.includes('channels:read')
    : undefined;
  const emails = typeof d.emailScope === 'boolean' ? d.emailScope : undefined;
  const chat = typeof d.chatWrite === 'boolean' ? d.chatWrite : undefined;
  const dm =
    d.imWrite === undefined && d.chatWrite === undefined
      ? undefined
      : d.imWrite === true && d.chatWrite === true;
  const rows: Capability[] = [
    {
      key: 'members',
      label: 'Members',
      state: read,
      status:
        read === undefined
          ? '—'
          : read
            ? `${counted(c.identityCount, 'account')} · bots left out`
            : `Missing ${!scopes.includes('users:read') ? 'users:read' : 'channels:read'}`,
      action: 'reconnect',
    },
    {
      key: 'activity',
      label: 'Activity',
      state: read,
      status:
        read === undefined
          ? '—'
          : !read
            ? 'Channel access missing'
            : history === true
              ? 'Joins and channel history'
              : history === false
                ? 'Channel joins · history off'
                : 'Channel joins',
      action: 'reconnect',
      tip:
        history === false
          ? "History is off, so past Slack messages aren't imported. New messages in the selected public channels still count if Slack sends live events to Datum."
          : 'Datum reads channel joins and live Slack events. With history on, it also imports past messages, and scheduled polls pick up new ones when live events stop.',
    },
    {
      key: 'email',
      label: 'Email addresses',
      state: emails,
      status:
        emails === false
          ? 'Missing users:read.email · no addresses read'
          : emails === true
            ? `Addresses read${d.emailSeenOnProbe === false ? ' · none seen on probe' : ''}${c.matching?.share != null ? ` · ${Math.round(c.matching.share * 100)}% verified` : ''}`
            : '—',
      action: 'email',
    },
    {
      key: 'presence',
      label: 'Presence imports',
      tip: 'Accepts pushed observations or a Slack member analytics CSV. The Slack app does not collect visits automatically.',
      state: presence?.lastError ? false : presence?.enabled ? true : presence ? null : undefined,
      status: presence?.lastError
        ? 'Last push failed'
        : presence?.enabled
          ? `${presence.lastSuccessAt ? `Pushed ${when(presence.lastSuccessAt)}` : 'No pushes yet'}${people !== undefined ? ` · ${counted(people, 'person', 'people')} seen today` : ''}`
          : 'Off',
    },
    {
      key: 'chat',
      label: 'Can post to Slack',
      state: chat,
      status:
        chat === true ? 'Can post cards to channels' : chat === false ? 'Missing chat:write' : '—',
      action: 'chat',
    },
    {
      key: 'dm',
      label: 'Can DM team',
      state: dm,
      status:
        dm === undefined
          ? '—'
          : dm
            ? 'Can send cards to your team'
            : `Missing ${d.imWrite === true ? 'chat:write' : 'im:write'}`,
      action: 'dm',
    },
    pinRow,
    ...(d.manifestStale === true
      ? [
          {
            key: 'manifest',
            label: 'App manifest',
            state: false,
            status: 'Update required',
            action: 'manifest' as const,
            tip: 'The installed Slack app needs the current manifest, even when its existing scopes are granted.',
          },
        ]
      : []),
  ];
  return checked
    ? rows
    : rows.map((row) => ({ ...row, state: undefined, status: '—', action: undefined }));
}

function Capabilities({
  connection: c,
  rows,
  checked,
  isOwner,
  verify,
}: {
  connection: Connection;
  rows: Capability[];
  checked: Checked | undefined;
  isOwner: boolean;
  verify: () => void;
}) {
  const client = useQueryClient();
  const [repin, setRepin] = useState(false);
  const [tokenDialog, setTokenDialog] = useState(false);
  const [configToken, setConfigToken] = useState('');
  const team = checked?.details.teamId;
  const configured = checked?.details.configuredTeamId ?? c.teamId;
  const pin = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: c.id } },
          body: { config: { teamId: team } },
        }),
      ),
    onSuccess: () => {
      setRepin(false);
      void client.invalidateQueries({ queryKey: ['connections'] });
      void client.invalidateQueries({ queryKey: ['connection', c.id] });
      verify();
    },
  });
  const reconnect = reconnectHref(c);
  const renew = useScreenRequest(
    async () => {
      try {
        unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: c.id } },
            body: { credentials: { configToken } },
          }),
        );
      } catch {
        throw new Error(
          'Could not save the Slack configuration token. Check connection access and retry.',
        );
      }
    },
    () => {
      setConfigToken('');
      setTokenDialog(false);
      if (reconnect) window.location.assign(reconnect);
    },
  );
  const grant = () => {
    if (!reconnect) {
      window.location.assign(`/sources/${encodeURIComponent(c.id)}?tab=settings`);
      return;
    }
    if (checked?.details.manifestStale === true) setTokenDialog(true);
    else window.location.assign(reconnect);
  };
  return (
    <>
      <ul aria-label="Checks">
        {rows.map((row) => {
          const actionable =
            c.status !== 'disconnected' &&
            c.status !== 'needs_reauth' &&
            checked &&
            row.action &&
            (row.state === false || row.state === null);
          const isPin = row.action === 'pin';
          const label = isPin
            ? `${configured ? 'Re-pin to' : 'Pin to workspace'} ${team}`
            : row.action === 'manifest'
              ? 'Update app'
              : row.action === 'verify'
                ? 'Verify now'
                : !reconnect
                  ? 'Replace token'
                  : row.action === 'email'
                    ? 'Grant email scope'
                    : row.action === 'chat'
                      ? 'Grant chat:write'
                      : row.action === 'dm'
                        ? 'Grant im:write'
                        : 'Reconnect Slack';
          const tip = !isOwner
            ? 'Ask a workspace owner to reconnect Slack.'
            : isPin
              ? `Pins this connection to team ${team}, so an export of the same workspace matches as one.`
              : row.action === 'manifest'
                ? 'Update the installed Slack app with a fresh configuration token, then reinstall it.'
                : !reconnect
                  ? 'Replace the token with one that has the required permissions, then verify the connection.'
                  : row.action === 'email'
                    ? 'Reconnects Slack with users:read.email. Without addresses, people here link only through review.'
                    : 'Reconnects Slack so routing rules can post cards to a channel (chat:write) or a teammate (im:write).';
          return (
            <li
              key={row.key}
              data-ok={row.state}
              className="flex min-h-row-compact items-center border-b border-rule py-1.5 max-lg:flex-wrap"
            >
              <span
                aria-hidden="true"
                className={cx(
                  'w-6 shrink-0 text-row',
                  row.state === false
                    ? 'text-danger'
                    : row.state === true
                      ? 'text-ink'
                      : 'text-muted',
                )}
              >
                {row.state === true ? '✓' : row.state === false ? '✗' : '○'}
              </span>
              <span className="sr-only">
                {row.state === true
                  ? 'Yes:'
                  : row.state === false
                    ? 'No:'
                    : row.state === null
                      ? 'Optional:'
                      : 'Not checked:'}
              </span>
              <span className="w-[45%] pr-3 text-row font-medium text-ink">
                {row.tip ? (
                  <Tooltip content={row.tip} docsHref={docsUrl('sources/slack', 'what-comes-in')}>
                    {row.label}
                  </Tooltip>
                ) : (
                  row.label
                )}
              </span>
              <span
                className={cx(
                  'min-w-0 grow text-cell',
                  row.state === true ? 'text-muted' : 'text-ink',
                )}
              >
                {row.status}
              </span>
              <span className="flex shrink-0 justify-end pl-2">
                {actionable &&
                  (row.action === 'connect' ? (
                    isOwner ? (
                      <a href="/sources/connect/slack" className="text-base text-accent-text">
                        Connect Slack
                      </a>
                    ) : (
                      <span className="text-fine text-muted">Ask an owner to connect</span>
                    )
                  ) : isPin && !isOwner ? (
                    <span className="text-fine text-muted">Ask an owner to pin</span>
                  ) : (
                    <Tooltip
                      content={tip}
                      {...(isOwner
                        ? {
                            docsHref: docsUrl(
                              isPin || row.action === 'email' || row.action === 'manifest'
                                ? 'sources/slack'
                                : 'routing',
                              isPin || row.action === 'manifest'
                                ? 'connect-the-slack-app'
                                : row.action === 'email'
                                  ? 'missing-the-email-scope-so-these-accounts-cannot-match-by-address'
                                  : 'configure',
                            ),
                          }
                        : {})}
                      disabledReason={!isOwner}
                    >
                      <Control
                        disabled={!isOwner || pin.isPending}
                        onClick={() =>
                          isPin
                            ? configured && configured !== team
                              ? setRepin(true)
                              : pin.mutate()
                            : row.action === 'verify'
                              ? verify()
                              : row.action === 'manifest'
                                ? setTokenDialog(true)
                                : grant()
                        }
                      >
                        {label}
                      </Control>
                    </Tooltip>
                  ))}
              </span>
            </li>
          );
        })}
      </ul>
      <ErrorLine className="py-2">{pin.error?.message}</ErrorLine>
      {repin && (
        <Confirm
          title={`Change this connection from ${configured} to ${team}?`}
          action={`Re-pin to ${team}`}
          busy={pin.isPending}
          onClose={() => setRepin(false)}
          onConfirm={() => pin.mutate()}
        >
          The workspace pin will change for this connection.
        </Confirm>
      )}
      {tokenDialog && (
        <Overlay
          title="App configuration token"
          onClose={() => {
            setTokenDialog(false);
            setConfigToken('');
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void renew.run();
            }}
            className="flex flex-col gap-4"
          >
            <Field label="App configuration token">
              <TextInput
                type="password"
                autoComplete="off"
                value={configToken}
                onChange={(e) => setConfigToken(e.target.value)}
                required
              />
            </Field>
            <ErrorLine>{renew.error?.message}</ErrorLine>
            <div className="flex justify-end gap-2">
              <Control
                onClick={() => {
                  setTokenDialog(false);
                  setConfigToken('');
                }}
              >
                Cancel
              </Control>
              <Control type="submit" disabled={!configToken || renew.isPending}>
                Reconnect Slack
              </Control>
            </div>
          </form>
        </Overlay>
      )}
    </>
  );
}

function SourceSkeleton() {
  return (
    <div role="status" aria-label="Loading source" className="flex flex-col gap-7">
      {['checks', 'figures', 'runs'].map((section) => (
        <div key={section} className={section === 'figures' ? 'grid grid-cols-4 gap-4' : ''}>
          {(section === 'checks' ? [1, 2, 3, 4, 5, 6, 7] : [1, 2, 3, 4]).map((row) => (
            <div key={row} className="flex h-row-compact items-center border-b border-rule">
              <span className="h-3 w-3/4 bg-wash" />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function SourceStats({ connection: c }: { connection: Connection }) {
  const stats = useQuery({
    queryKey: ['connection-stats', c.id],
    queryFn: async () =>
      unwrap(await api.GET('/v1/connections/{id}/stats', { params: { path: { id: c.id } } })),
  });
  const d = stats.data;
  // Activity added by hand belongs to existing members, so its source has no accounts.
  const empty = d?.accounts === 0 && !isManualSource(c);
  const cells = [
    { label: 'Accounts', value: d && !empty ? grouped(d.accounts) : '—' },
    {
      label: 'Linked to another source',
      value: !empty && d?.linked.share != null ? `${Math.round(d.linked.share * 100)}%` : '—',
      suffix: d && !empty ? `${counted(d.linked.accounts, 'account')}` : undefined,
      tip: "Share of this source's accounts joined to an account from another source. Team excluded.",
      doc: docsUrl('members/matching'),
    },
    {
      label: 'Open review pairs',
      value: d && !empty ? grouped(d.review.open) : '—',
      suffix:
        d && !empty ? (
          <a href="/review" className="text-accent-text">
            of {grouped(d.review.workspaceOpen)} open, team excluded →
          </a>
        ) : undefined,
      tip: 'Pairs involving this source, out of all open pairs. Both counts leave out pairs with a team member, which the Review queue lists, so the queue this opens can show more.',
      doc: docsUrl('members/review'),
    },
    {
      label: 'Contributions, 30 days',
      value: !empty && d?.contributions30d != null ? grouped(d.contributions30d) : '—',
      suffix: d?.historyEnabled === false && !empty ? 'history is off' : undefined,
      tip:
        kindOf(c) === 'slack'
          ? "Messages, replies and reactions from the last 30 days, including Tightknit site posts if connected. With channel history off, past Slack messages aren't imported, but live events and anything already imported still count. Team excluded."
          : 'Contributions counted from this source in the last 30 days. Team excluded.',
      doc: kindOf(c) === 'slack' ? docsUrl('sources/slack', 'what-comes-in') : docsUrl('activity'),
    },
  ];
  return (
    <section aria-label="What it fed">
      <div className="flex items-baseline justify-between gap-2 border-b border-rule pb-2">
        <h3 className="text-section font-semibold text-ink">What it fed</h3>
        <span className="text-fine text-muted">
          {empty
            ? 'nothing read yet'
            : `since connected ${new Date(c.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(new Date(c.createdAt).getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) })}`}
          {d && Date.now() - Date.parse(d.computedAt) > 600000 && ` · updated ${ago(d.computedAt)}`}
        </span>
      </div>
      {stats.error ? (
        <LoadError what="these figures" onRetry={() => void stats.refetch()} className="py-3" />
      ) : (
        <div className="grid grid-cols-4 border-b border-rule max-md:grid-cols-2">
          {cells.map((cell) => (
            <div
              key={cell.label}
              className="flex flex-col gap-1 border-r border-rule px-4 py-2.5 first:pl-0 last:border-r-0"
            >
              <span className="text-fine text-muted">
                {cell.tip ? (
                  <Tooltip content={cell.tip} docsHref={cell.doc}>
                    {cell.label}
                  </Tooltip>
                ) : (
                  cell.label
                )}
              </span>
              {stats.isPending ? (
                <span
                  role="status"
                  aria-label={`Loading ${cell.label}`}
                  className="h-7 w-16 bg-wash"
                />
              ) : (
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="text-head font-semibold">{cell.value}</span>
                  <span className="text-fine text-muted">{cell.suffix}</span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

type ConnectionRun = Json200<'list_connection_runs'>['runs'][number];
const runKinds: Record<string, string> = {
  poll: 'Sync',
  backfill: 'Backfill',
  webhook: 'Live events',
  import: 'Import',
  push: 'Push',
  presence: 'Presence push',
};
function useRunHistory(id: string, recent: boolean, following: boolean) {
  return useInfiniteQuery({
    queryKey: ['connection-runs', id, recent],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/connections/{id}/runs', {
          params: {
            path: { id: id },
            query: { limit: recent ? 4 : 25, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor,
    refetchInterval: (query) => {
      const rows = query.state.data?.pages.flatMap((page) => page.runs) ?? [];
      // A reset can supersede an old deferred walk. Only the latest import
      // should keep this screen polling; webhook/presence receipts do not replace it.
      const latestImport = rows.find((run) => ['backfill', 'poll', 'import'].includes(run.kind));
      return following ||
        rows.some((run) => run.status === 'running') ||
        latestImport?.status === 'deferred'
        ? 5000
        : false;
    },
  });
}

function Runs({
  connection: c,
  recent = false,
  following = false,
  lastImport,
}: {
  connection: Connection;
  recent?: boolean;
  following?: boolean;
  lastImport?: Json200<'get_setup_status'>['connections'][number]['lastImport'] | undefined;
}) {
  const runs = useRunHistory(c.id, recent, following);
  const unsupported = runs.error instanceof ApiError && [404, 501].includes(runs.error.status);
  const rows = runs.data?.pages.flatMap((page) => page.runs) ?? [];
  const running = rows.some((run) => run.status === 'running');
  const failed = rows.filter((run) => run.status === 'failed').length;
  // Scheduled syncs can fill several pages after a failed historical import.
  // Surface the failure until its own row (or a newer import) is in view. A
  // grouped import spans its pages: it can start before the failed one, and
  // end after it when a retry recovered or closed without reading anything.
  const olderFailure =
    lastImport?.status === 'failed' &&
    (lastImport.kind === 'backfill' || lastImport.kind === 'import') &&
    !rows.some(
      (row) =>
        (row.kind === 'backfill' || row.kind === 'import') &&
        (row.finishedAt == null || Date.parse(row.finishedAt) >= Date.parse(lastImport.startedAt)),
    );
  return (
    <section aria-label={recent ? 'Recent runs' : 'Runs'} className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-section-m md:text-section font-semibold text-ink">
          {recent ? 'Recent runs' : 'Runs'}
        </h3>
        {recent ? (
          <Link
            to={pathFor(c)}
            params={{ id: c.id }}
            search={{ tab: 'runs' }}
            className="text-base text-accent-text"
          >
            All runs →
          </Link>
        ) : (
          running && <span className="text-fine text-muted">Refreshing while a run is going</span>
        )}
      </div>
      {olderFailure && !runs.isPending && (
        <p className="text-base text-ink">
          {runKinds[lastImport.kind]} failed · <RecordedTime at={lastImport.startedAt} />.{' '}
          {c.restartRequired ?? 'Syncs run separately from historical imports.'}
        </p>
      )}
      {runs.error && !unsupported ? (
        <LoadError what="runs" onRetry={() => void runs.refetch()} />
      ) : (
        <LogTable
          phoneRows
          label={recent ? 'Recent runs' : 'Runs'}
          columns={[
            { label: 'Started', className: 'hidden md:table-cell w-36' },
            { label: 'Run', className: 'md:w-72' },
            { label: 'What changed', className: 'hidden md:table-cell' },
            { label: 'Took', className: 'hidden md:table-cell w-24', align: 'right' },
          ]}
          empty={
            !runs.isPending && rows.length === 0 && !(unsupported && c.lastRun)
              ? 'No runs yet.'
              : undefined
          }
          footer={
            !recent && rows.length > 0 ? (
              <>
                <span>
                  {rows.length} {rows.length === 1 ? 'run' : 'runs'}
                  {runs.hasNextPage ? ' loaded' : ''}
                </span>
                <span>
                  {failed > 0 ? (
                    <span className="font-semibold text-ink">{failed} failed</span>
                  ) : runs.hasNextPage || olderFailure ? (
                    'No failures in loaded runs'
                  ) : (
                    'None failed'
                  )}
                  {runs.hasNextPage && (
                    <button
                      type="button"
                      className="ml-4 text-accent-text hover:underline disabled:opacity-45"
                      disabled={runs.isFetchingNextPage}
                      onClick={() => void runs.fetchNextPage()}
                    >
                      Load more
                    </button>
                  )}
                </span>
              </>
            ) : undefined
          }
        >
          {runs.isPending ? (
            [0, 1, 2, 3].map((n) => (
              <tr key={n} className="border-t border-rule">
                <td colSpan={4} className="h-10 px-4">
                  <span
                    role="status"
                    aria-label="Loading run"
                    className="block h-3 w-3/4 bg-wash"
                  />
                </td>
              </tr>
            ))
          ) : rows.length ? (
            rows.map((run) => <RunRow key={run.id} run={run} connectorKind={c.kind} />)
          ) : unsupported && c.lastRun ? (
            <RunRow run={c.lastRun} connectorKind={c.kind} />
          ) : null}
        </LogTable>
      )}
    </section>
  );
}
function RunRow({ run, connectorKind }: { run: Run | ConnectionRun; connectorKind: string }) {
  const kindLabel =
    run.kind === 'presence' && connectorKind === 'circle'
      ? 'Presence snapshot'
      : (runKinds[run.kind] ?? run.kind);
  const counts =
    'counts' in run
      ? [
          run.pages ? `${run.pages} ${run.pages === 1 ? 'page' : 'pages'}` : undefined,
          run.counts.identitiesRead !== undefined
            ? `${counted(run.counts.identitiesRead, 'account')} read`
            : undefined,
          run.counts.identitiesCreated !== undefined
            ? `${grouped(run.counts.identitiesCreated)} new`
            : undefined,
          run.counts.people !== undefined
            ? `${counted(run.counts.people, 'person', 'people')} seen`
            : undefined,
          run.counts.unclassifiedActors !== undefined
            ? `${grouped(run.counts.unclassifiedActors)} unreadable ${run.counts.unclassifiedActors === 1 ? 'account' : 'accounts'}, activity left out`
            : undefined,
          run.counts.skippedLabels !== undefined
            ? `${counted(run.counts.skippedLabels, 'label')} skipped (no matching profile)`
            : undefined,
          run.counts.optionalSkips !== undefined
            ? `${grouped(run.counts.optionalSkips)} optional ${run.counts.optionalSkips === 1 ? 'read' : 'reads'} left out`
            : undefined,
        ]
          .filter(Boolean)
          .join(' · ')
      : '';
  const label =
    'counts' in run
      ? `${kindLabel} · ${run.status === 'deferred' ? 'waiting to retry' : run.status}`
      : runSummary(run, run.kind === 'presence' ? kindLabel : undefined);
  const error = run.status === 'failed' && 'error' in run && run.error ? run.error : undefined;
  const tone: DotTone =
    run.status === 'failed'
      ? 'attention'
      : run.status === 'running' || run.status === 'completed' || run.status === 'succeeded'
        ? 'healthy'
        : run.status === 'deferred'
          ? 'waiting'
          : 'quiet';
  return (
    <LogRow selected={false}>
      <LogCell muted className="hidden md:table-cell">
        {when(run.startedAt)}
      </LogCell>
      <LogCell className="whitespace-normal">
        <div className="flex min-w-0 items-center justify-between gap-3 md:contents">
          <ResultDot tone={tone}>{label}</ResultDot>
          <time className="shrink-0 text-fine text-muted md:hidden" dateTime={run.startedAt}>
            {localHourMinute(new Date(run.startedAt))}
          </time>
        </div>
        {'counts' in run && !!run.counts.reservedTeamTags && (
          <span className="mt-0.5 block pl-3 text-fine text-muted">
            {counted(run.counts.reservedTeamTags, 'reserved team tag')} skipped. A workspace admin
            can assign the team tag.
          </span>
        )}
        {'counts' in run && error && (
          <span className="mt-0.5 block pl-3 text-fine text-muted">{safeStatus(error)}</span>
        )}
      </LogCell>
      <LogCell muted className="hidden md:table-cell">
        {counts}
      </LogCell>
      <LogCell mono muted align="right" className="hidden md:table-cell">
        <span className={run.status === 'running' ? 'text-healthy' : undefined}>
          {run.status === 'running'
            ? 'running'
            : run.status === 'deferred'
              ? 'waiting'
              : duration(run.startedAt, run.finishedAt)}
        </span>
      </LogCell>
    </LogRow>
  );
}

function VerificationStatus({ result, kind }: { result: Verification; kind: string }) {
  const mismatch = result.details.teamIdMatches === false;
  const noEmails =
    kind === 'slack-export' &&
    (result.details.emails === false || result.details.emailAccess === false);
  const stale = result.details.manifestStale === true;
  const label = mismatch
    ? 'Workspace pin mismatch'
    : stale
      ? 'App update required'
      : !result.ok
        ? 'Check failed'
        : noEmails
          ? 'Checked · no email addresses'
          : 'Check passed';
  const explanation = mismatch
    ? 'The reported workspace differs from the saved pin; confirm the correct workspace before re-pinning.'
    : stale
      ? 'The installed Slack app needs the current manifest; update it with a fresh configuration token.'
      : noEmails
        ? 'Some exports omit email addresses; connect the Slack app alongside the export to match people by address.'
        : result.message
            .split(/(?:[.;] |\n)/)
            .find((sentence) => !/ocmgr|curl|run[: ]|deploy\//i.test(sentence))
            ?.slice(0, 140) || 'Check the connection settings and verify again.';
  return (
    <Tooltip content={explanation} docsHref={setupGuideUrl(kind)}>
      {label}
    </Tooltip>
  );
}

function RecordedTime({ at }: { at: string }) {
  const date = new Date(at);
  const day = date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const time = date.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  });
  return (
    <time dateTime={at} className="font-mono text-fine text-muted">
      {day} · {time} UTC
    </time>
  );
}

function LastCheck({
  result,
  kind,
  showFacts,
  historical,
}: {
  result: Checked | undefined;
  kind: string;
  showFacts: boolean;
  historical: boolean;
}) {
  if (!result) return <p className="text-base text-muted">Not checked yet.</p>;
  const facts =
    showFacts && kind !== 'slack-export'
      ? factRows(result.details).filter((fact) => fact.key !== 'warning')
      : [];
  const scopes = result.details.scopes;
  const permissions =
    kind === 'slack' && !showFacts && Array.isArray(scopes)
      ? [
          { label: 'Read member profiles', ok: scopes.includes('users:read') },
          { label: 'Read email addresses', ok: scopes.includes('users:read.email') },
          { label: 'Read channel history', ok: scopes.includes('channels:history') },
        ]
      : [];
  const explanation =
    kind === 'judgment'
      ? `The connection check ${result.ok ? 'passed' : 'failed'} while Judgment was active.`
      : kind === 'slack' && result.ok
        ? historical
          ? 'Slack accepted the token at the time of this check.'
          : 'Slack accepted the bot token.'
        : undefined;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3" role="status">
        <RecordedTime at={result.checkedAt} />
        <span className="rounded-chip bg-wash px-2 py-0.5 text-fine">
          <VerificationStatus result={result} kind={kind} />
        </span>
      </div>
      {explanation && <p className="text-base text-muted">{explanation}</p>}
      {(facts.length > 0 || permissions.length > 0) && (
        <dl className="mt-1 text-base">
          {permissions.map(({ label, ok }) => (
            <Fact as="dl" key={label} label={label}>
              {ok ? 'Available' : 'Missing'}
              {historical && ' at last check'}
            </Fact>
          ))}
          {facts.map((fact) => (
            <Fact key={fact.key} label={fact.label} as="dl">
              {fact.value}
            </Fact>
          ))}
        </dl>
      )}
    </div>
  );
}

function LatestImport({
  connection,
  setup,
}: {
  connection: Connection;
  setup: ReturnType<typeof useSetupStatus>;
}) {
  const runs = useRunHistory(connection.id, true, false);
  const fromSetup = setup.data?.connections.find((row) => row.id === connection.id)?.lastImport;
  const isImport = (run: { kind: string }) => ['backfill', 'poll', 'import'].includes(run.kind);
  const recent = runs.data?.pages.flatMap((page) => page.runs).find(isImport);
  const latest = [
    recent,
    fromSetup,
    connection.lastRun && isImport(connection.lastRun) ? connection.lastRun : undefined,
  ]
    .filter((run): run is NonNullable<typeof run> => !!run?.startedAt)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
  const counts =
    recent && recent.kind === latest?.kind && recent.startedAt === latest.startedAt
      ? recent.counts
      : undefined;
  return (
    <div className="source-history-section">
      <SettingsSection title={latest?.kind === 'poll' ? 'Latest sync' : 'Latest import'}>
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2 text-base">
          {latest ? (
            <>
              <RecordedTime at={latest.startedAt} />
              <span>
                {latest.status === 'succeeded'
                  ? 'Completed'
                  : latest.status === 'deferred'
                    ? 'Waiting to retry'
                    : latest.status.charAt(0).toUpperCase() + latest.status.slice(1)}
              </span>
              {counts?.identitiesRead !== undefined && (
                <span className="text-muted">{counted(counts.identitiesRead, 'account')} read</span>
              )}
              {counts?.skippedLabels !== undefined && (
                <span className="text-muted">
                  {counted(counts.skippedLabels, 'label')} skipped (no matching profile)
                </span>
              )}
              {counts?.activities !== undefined && (
                <span className="text-muted">
                  {counted(counts.activities, 'activity', 'activities')}
                </span>
              )}
            </>
          ) : (
            <span className="text-muted">
              {runs.isPending || setup.isPending
                ? 'Loading import history…'
                : setup.error || runs.error
                  ? 'Import history unavailable.'
                  : 'No import recorded.'}
            </span>
          )}
        </div>
        <Link
          to={pathFor(connection)}
          params={{ id: connection.id }}
          search={{ tab: 'runs' }}
          className="w-fit text-base text-accent-text hover:underline"
        >
          View runs →
        </Link>
      </SettingsSection>
    </div>
  );
}

/** Small forms for the list's Replace token and Import newer export actions. */
type ConnectionSettingsProps = {
  connection: Connection;
  config: Record<string, unknown> | undefined;
  tokenInput: { name: string; label: string } | undefined;
  onImport: () => Promise<
    operations['run_backfill']['responses'][202]['content']['application/json']
  >;
  importing: boolean;
  onCancel: () => void;
};

function ConnectionSettings(props: ConnectionSettingsProps) {
  const kind = kindOf(props.connection);
  const upload =
    kind === 'slack-export' || (kind === 'csv' && props.connection.browserUpload === true);
  return (
    <>
      {!upload && kind !== 'luma' && <AccessSettings {...props} />}
      <ConnectorOptions {...props} />
    </>
  );
}

function ConnectorOptions({ connection: c, config, onImport, importing }: ConnectionSettingsProps) {
  const kind = kindOf(c);
  if (kind === 'piece:hubspot')
    return config ? <HubspotSettings connectionId={c.id} config={config} /> : null;
  if (kind === 'discord' || kind === 'stackoverflow')
    return config ? (
      <CollectionSettings key={c.id} kind={kind} connectionId={c.id} config={config} />
    ) : null;
  if (kind === 'bettermode')
    return config ? (
      <BettermodeSettings
        connectionId={c.id}
        config={config}
        onImport={onImport}
        importing={importing}
      />
    ) : null;
  if (kind === 'piece:snowflake')
    return config ? <SnowflakeSettings connectionId={c.id} config={config} /> : null;
  if (kind === 'piece:zoom')
    return (
      <>
        {config && config.product !== 'events' && (
          <ZoomAttendanceSettings key={c.id} connectionId={c.id} config={config} />
        )}
        <ZoomAppCredentials connectionId={c.id} />
      </>
    );
  if (kind === 'piece:typeform')
    return config ? <TypeformSettings connectionId={c.id} config={config} /> : null;
  if (kind === 'luma')
    return (
      <Disclosure title="Replace calendar API key">
        <LumaCredentials connectionId={c.id} />
      </Disclosure>
    );
  if (kind === 'slack-export')
    return (
      <section id="slack-export-upload" aria-label="Upload Slack export">
        <SlackExportUpload
          connectionId={c.id}
          teamId={typeof config?.teamId === 'string' ? config.teamId : undefined}
        />
      </section>
    );
  // A browser-upload CSV has no server path to replace: a newer file is
  // uploaded from Import CSV, into this source.
  if (kind === 'csv' && c.browserUpload === true)
    return (
      <SettingsSection title="Import a newer file">
        <p className="text-base text-muted">
          Open Import CSV, choose the file, accept its columns and choose this source under{' '}
          <strong>Import into</strong>.
        </p>
        <Link to="/import" className="text-base text-accent-text">
          Import CSV →
        </Link>
      </SettingsSection>
    );
  return null;
}

function AccessSettings({
  tokenInput,
  onCancel,
  connection: c,
  config,
  onImport,
  importing,
}: ConnectionSettingsProps) {
  const client = useQueryClient();
  const [token, setToken] = useState('');
  const form = useEditForm(c.id, { path: typeof config?.path === 'string' ? config.path : '' });
  const { value: path, setValue: setPath } = form.field('path');
  const [updated, setUpdated] = useState(false);
  const current = useScreenScope();
  const record = useRecordConnectionSettings();
  const kind = kindOf(c);
  const file = kind === 'csv';
  const tokenSource = reconnectHref(c)
    ? undefined
    : kind === 'slack'
      ? { name: 'token', label: 'New bot token' }
      : tokenInput;
  const save = useScreenRequest(
    async () => {
      try {
        const body = tokenSource
          ? { credentials: { [tokenSource.name]: token } }
          : file
            ? connectionEdit(config ?? {}, { path })
            : undefined;
        if (!body) throw new Error('No editable credential.');
        const updated = await unwrapEdit(
          client,
          ['connection', c.id],
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: c.id } },
            body,
          }),
        );
        if (file) record(updated, c.id);
      } catch (err) {
        if (file) throw err;
        throw new Error('Could not save the token. Check connection access and retry.');
      }
      if (!current()) return;
      setToken('');
      form.clearSubmitted();
      setUpdated(true);
      void client.invalidateQueries({ queryKey: ['connections'] });
      if (!file) void client.invalidateQueries({ queryKey: ['connection', c.id] });
      return file ? onImport() : verifyConnection(c.id, kind);
    },
    () => {
      void client.invalidateQueries({ queryKey: ['connections'] });
      void client.invalidateQueries({ queryKey: ['setup-status'] });
    },
  );
  if (!file && !tokenSource) return null;
  return (
    <SettingsSection title={file ? 'Import newer export' : 'Credential'}>
      <form
        className="flex w-full max-w-[590px] flex-col items-start gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save.run();
        }}
      >
        <Field label={file ? 'Import path' : tokenSource?.label} className="w-full">
          <TextInput
            type={file ? 'text' : 'password'}
            autoComplete="off"
            required
            disabled={save.isPending}
            value={file ? path : token}
            placeholder={
              file && typeof config?.path === 'string'
                ? config.path
                : kind === 'slack'
                  ? 'Paste a Slack bot token'
                  : undefined
            }
            onChange={(e) => (file ? setPath(e.target.value) : setToken(e.target.value))}
          />
        </Field>
        <EditConflicts
          conflicts={form.conflicts}
          labels={{ path: 'Import path' }}
          disabled={save.isPending}
          reset={form.resetConflicts}
          overwrite
        />
        {kind === 'segment' && (
          <p className="text-fine text-muted">
            After saving, verify the sink again to resume sending.
          </p>
        )}
        {kind === 'slack' && (
          <p className="text-fine text-muted">
            Find the bot token under OAuth &amp; Permissions in your Slack app.
          </p>
        )}
        <div className="flex gap-2">
          <Tooltip
            content={
              file
                ? 'Imports a staged file from the server import directory, starting at the first page.'
                : 'Stores the token securely and checks its permissions.'
            }
            docsHref={file ? docsUrl('sources/csv', 'two-ways-in') : setupGuideUrl(kind)}
          >
            <Control
              type="submit"
              variant={file ? 'outline' : 'bare'}
              className={file ? undefined : 'bg-ink font-medium text-ground'}
              disabled={save.isPending || importing || (kind === 'segment' && !token.trim())}
            >
              {file ? 'Import newer export' : 'Save and verify'}
            </Control>
          </Tooltip>
          {!file && (
            <Control
              disabled={save.isPending}
              onClick={() => {
                setToken('');
                onCancel();
              }}
            >
              Cancel
            </Control>
          )}
        </div>
        <ErrorLine>{save.error?.message}</ErrorLine>
        {save.data && !('status' in save.data) && (
          <p role="status">
            {save.data.ok ? 'Token verified' : 'Token saved · verification failed'}
          </p>
        )}
        {updated && save.error && (
          <p className="text-fine text-muted">
            Settings saved · {file ? 'import' : 'verification'} failed
          </p>
        )}
      </form>
    </SettingsSection>
  );
}

/** Presence keeps its hostname form; the explanation belongs to its label. */
function PresenceSettings({
  connection: c,
  existing,
}: {
  connection: Connection;
  existing: ReturnType<typeof usePresenceSources>;
}) {
  const source = existing.data?.sources.find((s) => s.connectionId === c.id);
  const form = useEditForm(c.id, { host: source?.host ?? '', enabled: source?.enabled ?? false });
  const { value: host, setValue: setHost } = form.field('host');
  const { value: enabled, setValue: setEnabled } = form.field('enabled');
  const save = useSavePresence(c.id, host, enabled, form.clearSubmitted);
  return (
    <SettingsSection title="Community presence">
      {kindOf(c) === 'slack' && (
        <p className="text-base text-muted">
          Enable imports if you have a member analytics CSV or push daily observations. The Slack
          app does not collect visits automatically.
        </p>
      )}
      <form
        className="flex flex-wrap items-center gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        {kindOf(c) === 'piece:posthog' && (
          <Field label="Community hostname">
            <TextInput
              required
              placeholder="forum.example.com"
              disabled={save.isPending}
              value={host}
              onChange={(e) => setHost(e.target.value)}
            />
          </Field>
        )}
        <Checkbox
          disabled={save.isPending}
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          label={
            <Tooltip
              content="Records who was active each day. Missing days mean unknown, not absent."
              docsHref={docsUrl('activity/presence')}
            >
              {kindOf(c) === 'slack' ? 'Accept presence imports' : 'Collect presence'}
            </Tooltip>
          }
        />
        <EditConflicts
          conflicts={form.conflicts}
          labels={{
            host: 'Community hostname',
            enabled: kindOf(c) === 'slack' ? 'Accept presence imports' : 'Collect presence',
          }}
          disabled={save.isPending}
          reset={form.resetConflicts}
          overwrite
        />
        <Control type="submit" disabled={save.isPending || existing.isPending || existing.isError}>
          Save presence settings
        </Control>
      </form>
      {existing.error && (
        <ErrorLine>Could not load presence settings: {existing.error.message}</ErrorLine>
      )}
      <ErrorLine>{save.error?.message}</ErrorLine>
      {save.isSuccess && (
        <p role="status">{save.data.enabled ? 'Presence enabled.' : 'Presence paused.'}</p>
      )}
    </SettingsSection>
  );
}

/** Existing Slack installs can add Events API authentication without reconnecting. */
function SlackSigningSecret({ connectionId }: { connectionId: string }) {
  const [secret, setSecret] = useState('');
  const client = useQueryClient();
  const save = useScreenRequest(
    async () => {
      try {
        await unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: connectionId } },
            body: { credentials: { signingSecret: secret.trim() } },
          }),
        );
      } catch {
        throw new Error('Could not save the signing secret. Check connection access and retry.');
      }
      setSecret('');
    },
    () => {
      void client.invalidateQueries({ queryKey: ['connections'] });
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
      void client.invalidateQueries({ queryKey: ['setup-status'] });
    },
  );
  return (
    <form
      className="flex flex-col items-start gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (secret.trim() && !save.isPending) void save.run();
      }}
    >
      <SettingsLeaveGuard dirty={Boolean(secret)} pending={save.isPending} />
      <Field label="Slack signing secret" className="w-full">
        <TextInput
          type="password"
          autoComplete="off"
          value={secret}
          disabled={save.isPending}
          onChange={(event) => {
            setSecret(event.target.value);
            save.reset();
          }}
        />
      </Field>
      <p className="text-fine text-muted">
        Copy from your Slack app’s Basic Information → App Credentials.
      </p>
      <Control type="submit" disabled={!secret.trim() || save.isPending}>
        {save.isPending ? 'Saving…' : 'Save signing secret'}
      </Control>
      {save.status === 'success' && (
        <p role="status">Signing secret saved. Prepare the webhook URL next.</p>
      )}
      <ErrorLine>{save.error?.message}</ErrorLine>
    </form>
  );
}

/** Prepared addresses already brought into view, so a return to the tab stays where it is. */
const shownAddresses = new WeakSet<object>();

/** Masked URLs and guarded navigation, with explanations in tooltips. */
function WebhookSettings({
  connection: c,
  state,
  onPrepare,
}: {
  connection: Connection;
  state: ReturnType<typeof usePrepareConnectionWebhook>;
  onPrepare: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const [rotationIntent, setRotationIntent] = useState<'start' | 'finish'>();
  // A dry run writes nothing, so opening Settings can offer rotation and show a
  // pending one. An ordinary Prepare would re-provision the route and its retry
  // rules, which is exactly what rotation exists to leave alone.
  const previewKey = ['webhook-preview', c.id];
  const preview = useQuery({
    queryKey: previewKey,
    queryFn: async () => {
      const { transport, deliveryTokenRotation, hint } = unwrap(
        await api.POST('/v1/connections/{id}/webhook', {
          params: { path: { id: c.id } },
          body: { dryRun: true },
        }),
      );
      return { transport, deliveryTokenRotation, hint };
    },
    retry: false,
    staleTime: 0,
  });
  const rotate = usePrepareConnectionWebhook(c.id);
  const lastResult = rotate.data ?? (state?.status === 'success' ? state.data : undefined);
  const gateway = preview.data ?? lastResult;
  // A sweep or another owner can finish a previously reported pending rotation.
  const result =
    lastResult?.deliveryTokenRotation === 'pending' &&
    preview.isSuccess &&
    preview.data.deliveryTokenRotation !== 'pending' &&
    !preview.isFetching
      ? undefined
      : lastResult;
  const secret =
    !!result?.url && (result.urlContainsSecret ?? webhookUrlCarriesSecret(result.url, c.kind));
  // The address is at the end of a long tab, and the action that asked for it can be in the header.
  const section = useRef<HTMLDivElement>(null);
  const prepared = state?.status === 'success' ? state.data : undefined;
  useEffect(() => {
    if (!prepared || shownAddresses.has(prepared)) return;
    shownAddresses.add(prepared);
    section.current?.scrollIntoView?.({ block: 'center' });
  }, [prepared]);
  return (
    <div ref={section} className="flex min-w-0 flex-col gap-3">
      <SettingsLeaveGuard dirty={false} revealed={secret && revealed} />
      <div>
        <Control
          disabled={state?.status === 'pending' || rotate.isPending}
          onClick={() => {
            setRevealed(false);
            rotate.reset();
            onPrepare();
          }}
        >
          {state?.status === 'pending'
            ? 'Preparing webhook…'
            : result
              ? 'Refresh webhook URL'
              : 'Webhook URL'}
        </Control>
      </div>
      {gateway?.transport === 'hookdeck' && (
        <Control
          disabled={
            state?.status === 'pending' || rotate.isPending || preview.isFetching || preview.isError
          }
          onClick={() => {
            setRevealed(false);
            setRotationIntent(gateway.deliveryTokenRotation === 'pending' ? 'finish' : 'start');
          }}
        >
          {rotate.isPending
            ? 'Rotating…'
            : gateway.deliveryTokenRotation === 'pending'
              ? 'Finish credential rotation'
              : 'Rotate gateway credential'}
        </Control>
      )}
      {result?.deliveryTokenRotation !== 'pending' &&
        preview.data?.deliveryTokenRotation === 'pending' && (
          <ErrorLine>{safeStatus(preview.data.hint)}</ErrorLine>
        )}
      {rotate.error && (
        <ErrorLine>
          Could not complete rotation. Refresh the webhook URL to check its status, then retry.
        </ErrorLine>
      )}
      {rotationIntent && (
        <Confirm
          title={
            rotationIntent === 'finish'
              ? 'Finish this credential rotation?'
              : 'Rotate this gateway delivery credential?'
          }
          action={rotationIntent === 'finish' ? 'Finish rotation' : 'Rotate credential'}
          onClose={() => setRotationIntent(undefined)}
          onConfirm={() => {
            setRotationIntent(undefined);
            void rotate.run(rotationIntent);
          }}
        >
          {rotationIntent === 'finish'
            ? 'Datum will finish the pending rotation if it is still needed.'
            : 'Datum generates and stores the replacement securely. Your provider webhook URL, OAuth access and receiver secret stay the same. If interrupted, retry to finish the rotation.'}
        </Confirm>
      )}
      {state?.status === 'error' && (
        <ErrorLine>
          {safeStatus(
            state.error?.message ??
              'Could not prepare the webhook URL. Retry, or ask the instance operator to check webhook configuration.',
          )}
        </ErrorLine>
      )}
      {result && (
        <div className="flex min-w-0 flex-col gap-3 rounded-panel border border-rule p-3">
          <div
            role={result.status === 'unavailable' ? 'alert' : 'status'}
            className="text-fine text-muted"
          >
            <p>
              {result.status === 'unavailable'
                ? result.transport === 'hookdeck'
                  ? 'Webhook gateway needs attention'
                  : 'Webhook setup needs attention'
                : result.status === 'unsupported'
                  ? 'Webhooks are not supported'
                  : result.status === 'preview'
                    ? 'Webhook setup preview'
                    : 'Webhook ready'}
            </p>
            <p className="mt-1">{safeStatus(result.hint)}</p>
          </div>
          {result.url && (
            <>
              <Field
                label={
                  <>
                    Webhook URL
                    {secret && (
                      <>
                        {' '}
                        ·{' '}
                        <Tooltip
                          content="Treat this URL as a credential; keep it private."
                          docsHref={docsUrl('sources/connect')}
                        >
                          Secret URL
                        </Tooltip>
                      </>
                    )}
                  </>
                }
              >
                <TextInput
                  readOnly
                  mono
                  aria-label={`Webhook URL for ${c.name}`}
                  value={secret && !revealed ? maskWebhookUrl(result.url) : result.url}
                  onFocus={(event) => event.currentTarget.select()}
                  className="w-full"
                />
              </Field>
              <div className="flex gap-2">
                {secret && (
                  <Control
                    aria-label={`${revealed ? 'Hide' : 'Reveal'} webhook URL for ${c.name}`}
                    onClick={() => setRevealed(!revealed)}
                  >
                    {revealed ? 'Hide' : 'Reveal'}
                  </Control>
                )}
                <CopyButton
                  value={result.url}
                  label={`Copy webhook URL for ${c.name}`}
                  failed={
                    secret && !revealed
                      ? 'Could not copy. Reveal the URL and copy it by hand.'
                      : undefined
                  }
                >
                  Copy URL
                </CopyButton>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The presence switch, saved as it is flipped. A PostHog source also needs the
 * community's hostname, which is a form, so it is set up in Settings instead.
 */
function PresenceToggle({
  connection: c,
  onSetUp,
  sources,
}: {
  connection: Connection;
  onSetUp: () => void;
  sources: ReturnType<typeof usePresenceSources>;
}) {
  const client = useQueryClient();
  const source = sources.data?.sources.find((s) => s.connectionId === c.id);
  const enabled = source?.enabled ?? false;
  const needsHost = c.connector === 'piece:posthog' && !source?.host;
  const save = useMutation({
    mutationFn: async (next: boolean) =>
      unwrap(
        await api.POST('/v1/presence/sources', {
          body: {
            connectionId: c.id,
            enabled: next,
            ...(source?.host ? { host: source.host } : {}),
          },
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: ['presence'] }),
  });
  const on = save.isPending ? (save.variables ?? enabled) : enabled;
  if (!['slack', 'discourse', 'circle', 'piece:posthog', 'generic'].includes(kindOf(c)) && !source)
    return null;
  return (
    <div className="flex flex-col gap-0.5 border-b border-rule pb-[18px]">
      <Fact label={kindOf(c) === 'slack' ? 'Accept presence imports' : 'Collect presence'}>
        {needsHost ? (
          <button
            type="button"
            onClick={onSetUp}
            className="text-base text-accent-text hover:underline"
          >
            Set up
          </button>
        ) : (
          <Tooltip
            content="Records who was active each day. Missing days mean unknown, not absent."
            docsHref={docsUrl('activity/presence')}
          >
            <Switch
              on={on}
              aria-label={kindOf(c) === 'slack' ? 'Accept presence imports' : 'Collect presence'}
              disabled={sources.isPending || sources.isError || save.isPending}
              onChange={(next) => save.mutate(next)}
            />
          </Tooltip>
        )}
      </Fact>
      <p className={cx('text-fine', source?.lastError ? 'text-danger' : 'text-muted')}>
        {source?.lastError
          ? source?.mode === 'push'
            ? 'Last push failed'
            : 'Last collection failed'
          : sources.isPending || sources.isError
            ? '—'
            : on
              ? 'On'
              : 'Off'}
        {source?.lastSuccessAt &&
          ` · last ${source.mode === 'push' ? 'pushed' : 'synced'} ${when(source.lastSuccessAt)}`}
      </p>
      <ErrorLine>{save.error?.message}</ErrorLine>
    </div>
  );
}

/** A push source has no runs; its last few deliveries stand where they would be. */
function RecentDeliveries({ connectionId, onAll }: { connectionId: string; onAll: () => void }) {
  const recent = useQuery({
    queryKey: ['inbound', connectionId, 'recent'],
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/inbound', { params: { query: { connection: connectionId, limit: 3 } } }),
      ),
  });
  const events = recent.data?.events.slice(0, 3) ?? [];
  if (events.length === 0) return null;
  return (
    <section className="flex flex-col gap-2.5" aria-label="Recent deliveries">
      <SectionHeading
        as="h3"
        title="Recent deliveries"
        action={
          <button
            type="button"
            onClick={onAll}
            className="text-base text-accent-text hover:underline"
          >
            Intake log →
          </button>
        }
      />
      {events.map((event) => (
        <div
          key={event.id}
          className="flex items-center gap-4 border-t border-rule py-[9px] text-base"
        >
          <span className="w-[110px] shrink-0 whitespace-nowrap text-muted">
            {when(event.receivedAt)}
          </span>
          <span className="min-w-0 grow truncate font-mono text-fine text-ink">
            {event.eventType ?? event.providerEventId}
          </span>
          <span className="shrink-0 text-muted">{event.status}</span>
        </div>
      ))}
    </section>
  );
}
