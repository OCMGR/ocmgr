import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { ApiError, api, type Connection, unwrap } from '../api/client.js';
import { useConnections, useManualSource } from '../api/queries.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { useConnectors, useVerifyConnection } from '../api/sources.js';
import { counted } from '../lib/counted.js';
import { docsUrl, setupGuideUrl } from '../lib/docs.js';
import { sourceName as kindName } from '../lib/language.js';
import { shortAgo } from '../lib/since.js';
import {
  COMMON_ROOM_PAUSE_NOTICE,
  COMMON_ROOM_PUSH,
  canTogglePause,
  reconnectHref,
  sourceOptions,
} from '../lib/source-catalogue.js';
import {
  isCompletedImport,
  isShownSource,
  sourceHealth,
  sourceName,
} from '../lib/source-health.js';
import { uiErrorMessage } from '../lib/ui-error-text.js';
import { Select } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Explore } from '../ui/IntegrationCatalogue.js';
import { IntegrationIcon } from '../ui/IntegrationIcon.js';
import { Control, cx, MenuItem, MoreMenu, menuRow } from '../ui/primitives.js';
import { grouped, PageHeader, usePhone } from '../ui/Shell.js';
import { Skeleton } from '../ui/Skeleton.js';
import { StatusDot } from '../ui/StatusDot.js';
import { Table, TableBody } from '../ui/Table.js';
import { Tooltip } from '../ui/Tooltip.js';
import { useRowLinks } from '../ui/useRowLinks.js';

const reasons = {
  email_scope_missing: 'Email scope missing',
  reconnect_required: 'Reconnect required',
  disconnected: 'Disconnected',
  verify_failed: 'Last check failed',
  run_failed: 'Last run failed',
  delivery_failed: 'Last delivery failed',
  presence_failed: 'Presence polls failing',
  setup_incomplete: 'Setup incomplete',
  gateway_rotation_pending: 'Credential rotation unfinished',
  gateway_rotation_overdue: 'Credential rotation overdue',
};

function attentionReason(c: Connection) {
  const reason = c.health?.reason;
  // An error state can require a new check even when the recorded check passed.
  if (reason === 'verify_failed' && c.lastVerify?.ok !== false) return 'Check required';
  return reason && reasons[reason];
}

function healthTip(c: Connection): { content: string; docsHref: string } | undefined {
  const state = sourceHealth(c).state;
  const kind = c.connector ?? c.kind;
  const reason = c.health?.reason;
  const docsHref = docsUrl('sources/connect', 'keep-a-source-healthy');
  if (state === 'sink')
    return {
      content: 'Holds the credential a sink writes with; nothing is read from it.',
      docsHref: docsUrl('sinks'),
    };
  if (state === 'paused' && kind === COMMON_ROOM_PUSH)
    return { content: COMMON_ROOM_PAUSE_NOTICE, docsHref: setupGuideUrl(kind) };
  if (state === 'paused')
    return { content: 'Paused: deliveries are kept but not processed until you resume.', docsHref };
  if (state === 'no_recent_data') {
    if (kind === 'slack-export')
      return {
        content:
          'A Slack export is a one-off ZIP, so nothing new arrives until you import a newer one.',
        docsHref: docsUrl('sources/slack', 'add-an-export-for-history'),
      };
    if (kind === 'csv')
      return {
        content:
          'A CSV import is a one-off file, so nothing new arrives until you import a newer one.',
        docsHref: docsUrl('sources/csv', 'two-ways-in'),
      };
    return {
      content:
        'Nothing has arrived from this source in the last 7 days. Check it is still running.',
      docsHref,
    };
  }
  if (state !== 'attention') return;
  if (reason === 'verify_failed' && c.lastVerify?.ok !== false)
    return {
      content: 'Open the source to review its latest import and check the connection again.',
      docsHref,
    };
  if (
    reason === 'email_scope_missing' ||
    (kind === 'slack' && c.lastVerify?.details.emailScope === false)
  )
    return {
      content:
        'This Slack app was installed without the email scope, so its members bring no addresses to link on.',
      docsHref: docsUrl(
        'sources/slack',
        'missing-the-email-scope-so-these-accounts-cannot-match-by-address',
      ),
    };
  if (reason === 'delivery_failed')
    return {
      content:
        'The newest delivery could not be imported. Open the Intake log to see why, fix the mapping in Settings, then replay it.',
      docsHref: docsUrl('sources/webhooks', 'the-intake-log'),
    };
  if (reason === 'presence_failed')
    return {
      content:
        'A visit poll failed. Repeated failures slow automatic retries to once a day. Check the forum and its permissions, retry presence collection, or switch off Collect presence.',
      docsHref: docsUrl('sources/discourse'),
    };
  if (reason === 'gateway_rotation_pending' || reason === 'gateway_rotation_overdue')
    return {
      content:
        reason === 'gateway_rotation_overdue'
          ? 'A gateway credential rotation has been unfinished for over 24 hours. The old credential is still trusted until you finish it in Settings.'
          : 'A gateway credential rotation did not finish. The old credential is still trusted until you finish it in Settings.',
      docsHref: docsUrl('sources/webhooks', 'connect-a-webhook-source'),
    };
  if (reason === 'setup_incomplete')
    return {
      content: "Setup isn't finished: a required setting or credential is missing.",
      docsHref: docsUrl('sources/connect', 'connect-a-source'),
    };
  if (reason === 'reconnect_required' || reason === 'disconnected')
    return {
      content:
        "The provider stopped accepting this connection's credential, so nothing is being read.",
      docsHref: docsUrl('sources/connect', 'sign-in-with-the-provider'),
    };
  return {
    content: 'The last check or run failed; open the source to see what the provider said.',
    docsHref,
  };
}

function SourceRuns({ runs }: { runs: Connection['runs7d'] }) {
  if (!runs) return <>—</>;
  const { total, failed, days } = runs;
  const peak = Math.max(1, ...(days ?? []).map((day) => day.total));
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
      {days?.length === 7 && (
        <Tooltip
          mark="none"
          content={
            <span className="flex flex-col gap-1 tabular-nums">
              <strong>24 hours starting at {days[0]?.startedAt.slice(11, 16)} UTC</strong>
              {days.map((day) => (
                <span key={day.startedAt} className="flex justify-between gap-4">
                  <span>{day.startedAt.slice(0, 10)}</span>
                  <span>
                    {grouped(day.total)} {day.total === 1 ? 'run' : 'runs'} · {grouped(day.failed)}{' '}
                    failed
                  </span>
                </span>
              ))}
            </span>
          }
        >
          <span
            role="img"
            aria-label="Daily runs and failures over the last seven days"
            className="flex h-7 w-[80px] shrink-0 items-end gap-[3px]"
          >
            {days.map((day, i) => (
              <span
                key={day.startedAt}
                className={cx(
                  'flex grow flex-col overflow-hidden rounded-t-[2px]',
                  !day.total && 'bg-rule',
                )}
                style={{ height: day.total ? `max(3px, ${(day.total / peak) * 100}%)` : '2px' }}
              >
                {day.failed > 0 && (
                  <span
                    className="min-h-0.5 bg-danger"
                    style={{ height: `${(day.failed / day.total) * 100}%` }}
                  />
                )}
                {day.total > day.failed && (
                  <span
                    className={cx('grow', i === days.length - 1 ? 'bg-accent' : 'bg-accent-tint')}
                  />
                )}
              </span>
            ))}
          </span>
        </Tooltip>
      )}
      {total === 0 ? (
        <span className="text-muted">No runs</span>
      ) : (
        <span>
          {grouped(total)} {total === 1 ? 'run' : 'runs'} ·{' '}
          <span className={failed ? 'text-danger' : 'text-muted'}>{grouped(failed)} failed</span>
        </span>
      )}
    </div>
  );
}

export function Sources() {
  const phone = usePhone();
  const search = useSearch({ from: '/sources' });
  const navigate = useNavigate();
  const rowLinks = useRowLinks();
  const session = useSession();
  const isOwner = activeWorkspace(session.data)?.role === 'owner';
  const connections = useConnections();
  const manual = useManualSource(connections.data?.connections);
  const connectors = useConnectors();
  const verify = useVerifyConnection();
  const [kind, setKind] = useState('');
  const [attention, setAttention] = useState(false);
  const [sort, setSort] = useState('name');
  const [allError, setAllError] = useState('');
  const [verifyingAll, setVerifyingAll] = useState(false);
  const returned = useRef<string | undefined>(undefined);
  const { mutate: verifyReturned } = verify;
  // The shared mutation cache carries the return check into the detail screen.
  useEffect(() => {
    if (!search.connected || returned.current === search.connected || !isOwner) return;
    returned.current = search.connected;
    verifyReturned(search.connected);
    void navigate({ to: '/sources/$id', params: { id: search.connected }, replace: true });
  }, [search.connected, isOwner, navigate, verifyReturned]);
  const all = (connections.data?.connections ?? []).filter(isShownSource);
  const unhealthy = all.filter((c) => sourceHealth(c).state === 'attention').length;
  const accounts = all.reduce((n, c) => n + (c.direction === 'sink' ? 0 : c.identityCount), 0);
  const latest = all.reduce(
    (at, c) => (c.lastEventAt && c.lastEventAt > at ? c.lastEventAt : at),
    '',
  );
  const syncing = all.filter(
    (c) => !isCompletedImport(c) && ['healthy', 'ingesting'].includes(sourceHealth(c).state),
  ).length;
  const options = sourceOptions(
    connectors.data?.connectors ?? [],
    new Set(all.map((c) => c.connector ?? c.kind)),
  );
  const rows = all
    .filter(
      (c) =>
        (!kind || (c.connector ?? c.kind) === kind) &&
        (!attention || sourceHealth(c).state === 'attention'),
    )
    .sort((a, b) => {
      if (sort === 'last') return (b.lastEventAt ?? '').localeCompare(a.lastEventAt ?? '');
      const key = (c: Connection) =>
        c.teamId
          ? `slack:${c.teamId}:${(c.connector ?? c.kind) === 'slack-export' ? '1' : '0'}`
          : sourceName(c).toLowerCase();
      return key(a).localeCompare(key(b));
    });
  const groups = [
    { name: 'Needs attention', rows: rows.filter((c) => sourceHealth(c).state === 'attention') },
    ...(phone
      ? [
          ['no_recent_data', 'No recent data'],
          ['healthy', 'Healthy'],
          ['imported', 'Imported'],
          ['ingesting', 'Ingesting'],
          ['paused', 'Paused'],
          ['never', 'Never run'],
        ].map(([state, name]) => ({
          name,
          rows: rows.filter(
            (c) => (isCompletedImport(c) ? 'imported' : sourceHealth(c).state) === state,
          ),
        }))
      : [{ name: 'All sources', rows: rows.filter((c) => sourceHealth(c).state !== 'attention') }]),
  ];
  const open = (id: string, tab?: 'settings') =>
    void navigate({ to: '/sources/$id', params: { id }, search: tab ? { tab } : {} });
  const client = useQueryClient();
  const pause = useMutation({
    mutationFn: async (c: Connection) =>
      unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: c.id } },
          body: { status: c.status === 'paused' ? 'active' : 'paused' },
        }),
      ),
    onSuccess: () => {
      void Promise.all([
        client.invalidateQueries({ queryKey: ['connections'] }),
        client.invalidateQueries({ queryKey: ['digest'] }),
      ]);
    },
  });
  const connect = (
    <Link
      className="pressable inline-block rounded-full md:rounded-control bg-accent px-3 py-2 text-base font-semibold text-on-accent hover:opacity-90"
      to="/sources/connect"
    >
      <span aria-hidden="true">+ </span>
      {phone ? 'Connect' : 'Connect a source'}
    </Link>
  );
  return (
    <>
      <PageHeader
        title="Sources"
        inlinePhoneActions
        summary={
          connections.data
            ? phone
              ? `${all.length} connected · ${unhealthy} ${unhealthy === 1 ? 'needs' : 'need'} attention`
              : `${all.length} connected · ${counted(accounts, 'account')} ${accounts === 1 ? 'has' : 'have'} come through them`
            : ''
        }
        actions={
          isOwner && (
            <>
              <span className="hidden md:contents">
                <Tooltip content="Checks every source's credentials with its provider now.">
                  <Control
                    disabled={verifyingAll || verify.isPending || !rows.length}
                    onClick={async () => {
                      setAllError('');
                      setVerifyingAll(true);
                      let firstError = '';
                      for (const c of rows) {
                        try {
                          await verify.mutateAsync(c.id);
                        } catch (error) {
                          firstError ||=
                            error instanceof Error ? uiErrorMessage(error) : 'Verification failed.';
                        }
                      }
                      setAllError(firstError);
                      setVerifyingAll(false);
                    }}
                  >
                    Verify all
                  </Control>
                </Tooltip>
              </span>
              {(connections.isPending || all.length > 0) && connect}
            </>
          )
        }
      />
      {all.some((c) => c.issues?.length) && (
        <Link className="px-6 py-2 text-accent-text" to="/attention" search={{ area: 'sources' }}>
          All source issues →
        </Link>
      )}
      {search.error && (
        <ErrorLine className="px-6 py-3">
          {search.error === 'access_denied'
            ? 'Authorization was cancelled. Connect the source when you are ready.'
            : 'The provider could not complete authorization. Try connecting again.'}
        </ErrorLine>
      )}
      {(connections.error || allError || pause.error) && (
        <ErrorLine
          className="px-6 py-3"
          onRetry={connections.error ? () => void connections.refetch() : undefined}
        >
          {connections.error instanceof ApiError && connections.error.code === 'DATABASE'
            ? "Couldn't load sources. Try again in a moment."
            : connections.error instanceof ApiError && connections.error.code === 'FORBIDDEN'
              ? "You don't have access to this workspace's sources."
              : (connections.error && uiErrorMessage(connections.error)) ||
                allError ||
                (pause.error && uiErrorMessage(pause.error))}
        </ErrorLine>
      )}
      <div className="min-h-0 grow overflow-auto md:px-7 md:py-6">
        {connections.isSuccess && (
          <div className="mb-6 hidden rounded-sheet border border-rule py-4 md:grid md:grid-cols-4 md:divide-x md:divide-rule">
            {[
              ['Syncing', syncing],
              ['Needs attention', unhealthy],
              ['Accounts', grouped(accounts)],
              ['Latest event', latest ? shortAgo(latest) : '—'],
            ].map(([label, value]) => (
              <div key={label} className="px-5">
                <div className="text-base text-muted">{label}</div>
                <div className="mt-1 flex items-center gap-2 text-fact font-semibold tabular-nums">
                  {label === 'Syncing' && !!syncing && <StatusDot tone="healthy" />}
                  {connections.isPending ? '—' : value}
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="mb-3 hidden flex-wrap items-center gap-2 text-base md:flex">
          <h2 className="mr-auto text-section font-semibold">
            Connected <span className="text-base font-normal text-muted">{all.length}</span>
          </h2>
          <label htmlFor="source-kind" className="inline-flex items-center gap-2 text-muted">
            Filter
            <Select
              id="source-kind"
              value={kind}
              onChange={(e) => setKind(e.target.value)}
              className="w-40"
            >
              <option value="">All kinds</option>
              {[...new Set(all.map((c) => c.connector ?? c.kind))].map((k) => (
                <option key={k}>{k}</option>
              ))}
            </Select>
          </label>
          <Control aria-pressed={attention} onClick={() => setAttention(!attention)}>
            Needs attention <span className="ml-1 font-mono text-cap text-danger">{unhealthy}</span>
          </Control>
          <Select label="Sort sources" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="name">Sort · Name</option>
            <option value="last">Sort · Last event</option>
          </Select>
        </div>
        {!connections.error && (
          <div className="overflow-x-auto md:rounded-panel md:border md:border-rule">
            <Table
              ref={rowLinks}
              label="Connected sources and their health"
              className="md:min-w-[700px]"
            >
              <colgroup className="md:hidden">
                <col />
                <col className="w-20" />
              </colgroup>
              <colgroup className="hidden md:table-column-group">
                <col className="w-[20%] xl:w-[22%]" />
                <col className="w-[22%]" />
                <col className="w-[20%]" />
                <col className="w-[10%] xl:w-[8%]" />
                <col className="w-[15%]" />
                <col className="w-[9%]" />
                <col className="w-[4%]" />
              </colgroup>
              <thead className="hidden md:table-header-group">
                <tr className="h-thead border-b border-rule text-fine text-muted">
                  <th className="pl-[62px] font-normal">Source</th>
                  <th className="font-normal">Health</th>
                  <th className="font-normal">
                    <Tooltip content="Each bar covers 24 hours, oldest first. Red shows failures, including deliveries that could not be imported.">
                      Runs 7d
                    </Tooltip>
                  </th>
                  <th className="pr-2 text-right font-normal xl:pr-4">Accounts</th>
                  <th className="pl-4 font-normal">
                    <Tooltip
                      content="Share of this source's accounts with a verified email, which lets Datum link people automatically."
                      docsHref={docsUrl('members/matching', 'proof-the-deterministic-tier')}
                    >
                      Matching
                    </Tooltip>
                  </th>
                  <th className="hidden md:table-cell pr-3 text-right font-normal">
                    <Tooltip content="When the newest activity or account from this source arrived.">
                      Last event
                    </Tooltip>
                  </th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              {connections.isPending ? (
                <TableBody>
                  {[0, 1, 2, 3].map((n) => (
                    <tr
                      key={n}
                      className="h-row border-b border-rule max-md:[&>td:not(:first-child)]:hidden"
                      aria-label="Loading source"
                    >
                      <td className="px-6">
                        <div className="flex gap-2.5">
                          <Skeleton className="size-7" />
                          <div className="flex flex-col gap-2">
                            <Skeleton className="h-3 w-32" />
                            <Skeleton className="h-2 w-16" />
                          </div>
                        </div>
                      </td>
                      <td>
                        <Skeleton className="h-3 w-28" />
                      </td>
                      <td />
                      <td />
                      <td className="hidden md:table-cell pl-4">
                        <Skeleton className="h-1 w-30" />
                      </td>
                      <td />
                      <td />
                    </tr>
                  ))}
                </TableBody>
              ) : (
                groups
                  .filter((g) => g.rows.length)
                  .map((group) => {
                    const needsAttention = group.name === 'Needs attention';
                    return (
                      <TableBody key={group.name} className="last:[&>tr:last-child]:border-0">
                        <tr
                          className={cx(
                            'h-thead border-b border-rule bg-panel',
                            !phone && !unhealthy && 'sr-only',
                          )}
                        >
                          <th
                            colSpan={phone ? 2 : 7}
                            scope="rowgroup"
                            className={cx(
                              'px-4 md:px-6 text-base font-semibold',
                              phone && needsAttention ? 'text-danger' : 'text-ink',
                            )}
                          >
                            {group.name}{' '}
                            <span
                              className={cx(
                                'text-fine font-normal',
                                needsAttention ? 'text-danger' : 'text-muted',
                              )}
                            >
                              · {group.rows.length}
                            </span>
                            {phone && group.name === 'Healthy' && (
                              <span className="float-right text-fine font-normal text-muted">
                                {' '}
                                Matching
                              </span>
                            )}
                          </th>
                        </tr>
                        {group.rows.map((c) => {
                          const health = sourceHealth(c);
                          const k = c.connector ?? c.kind;
                          const tip = healthTip(c);
                          const fix =
                            c.health?.fix?.action ??
                            (health.state === 'attention'
                              ? reconnectHref(c)
                                ? 'reconnect'
                                : 'verify'
                              : undefined);
                          const actionLabel =
                            fix === 'open_log'
                              ? 'Open intake log'
                              : fix === 'grant_scope'
                                ? 'Grant email scope'
                                : fix === 'replace_token'
                                  ? 'Replace token'
                                  : fix === 'open_setup'
                                    ? 'Open setup'
                                    : fix === 'finish_rotation'
                                      ? 'Finish rotation'
                                      : fix === 'reconnect'
                                        ? 'Reconnect'
                                        : 'Verify again';
                          const href =
                            fix === 'open_log'
                              ? `/sources/${encodeURIComponent(c.id)}?tab=intake`
                              : fix === 'open_setup' ||
                                  fix === 'replace_token' ||
                                  fix === 'finish_rotation'
                                ? `/sources/${encodeURIComponent(c.id)}?tab=settings`
                                : reconnectHref(c);
                          const word = (
                            <span
                              className={cx(
                                'block truncate text-cell',
                                health.state === 'attention' && 'font-medium text-ink',
                              )}
                            >
                              {health.sentence}
                            </span>
                          );
                          return (
                            <tr
                              key={c.id}
                              data-testid={`source-${c.id}`}
                              data-state={health.state}
                              className="h-need-m md:h-[72px] cursor-pointer border-b border-rule hover:bg-wash"
                            >
                              <td className="py-2 pr-4 pl-4 md:pl-6">
                                <div className="flex items-center gap-2.5">
                                  <IntegrationIcon kind={k} size={26} />
                                  <div className="min-w-0">
                                    <Link
                                      to="/sources/$id"
                                      params={{ id: c.id }}
                                      data-row-link
                                      className="block truncate text-row font-medium text-ink"
                                    >
                                      {sourceName(c)}
                                    </Link>
                                    {!!c.issues?.length && (
                                      <Link
                                        className="text-accent-text text-fine"
                                        to="/attention"
                                        search={{
                                          area: 'sources',
                                          connection_id: c.id,
                                          ...(c.issues.length === 1 && c.issues[0]
                                            ? { item: c.issues[0].id }
                                            : {}),
                                        }}
                                      >
                                        {c.issues.length === 1
                                          ? 'View issue'
                                          : `${c.issues.length} issues`}{' '}
                                        →
                                      </Link>
                                    )}
                                    {phone && (
                                      <p
                                        title={health.sentence}
                                        className={cx(
                                          'mt-0.5 truncate text-base',
                                          health.state === 'attention'
                                            ? 'text-danger'
                                            : 'text-muted',
                                        )}
                                      >
                                        {attentionReason(c) ?? health.sentence}
                                        {c.lastEventAt && !isCompletedImport(c)
                                          ? ` · ${shortAgo(c.lastEventAt)}`
                                          : ''}
                                      </p>
                                    )}
                                    {/* The kind in words, and only when the name does not already say it. */}
                                    {kindName(k).toLowerCase() !== sourceName(c).toLowerCase() && (
                                      <p className="hidden md:block mt-0.5 truncate text-fine text-muted">
                                        {kindName(k)}
                                      </p>
                                    )}
                                  </div>
                                </div>
                              </td>
                              {phone && (
                                <td className="w-20 pr-4 text-right text-row font-semibold tabular-nums">
                                  {health.state === 'attention' && isOwner ? (
                                    <Control className="rounded-full" onClick={() => open(c.id)}>
                                      Fix
                                    </Control>
                                  ) : c.matching?.share != null && c.identityCount ? (
                                    `${Math.round(c.matching.share * 100)}%`
                                  ) : (
                                    '—'
                                  )}
                                </td>
                              )}
                              <td className="hidden md:table-cell py-2 pr-4">
                                <div className="flex min-w-0 items-center gap-2">
                                  <span
                                    aria-hidden="true"
                                    className={cx(
                                      'size-2 shrink-0 rounded-chip',
                                      health.state === 'attention'
                                        ? 'bg-danger'
                                        : ['healthy', 'ingesting'].includes(health.state)
                                          ? 'bg-healthy'
                                          : 'bg-faint',
                                    )}
                                  />
                                  {tip ? (
                                    <Tooltip
                                      {...tip}
                                      mark={health.state === 'attention' ? 'none' : 'auto'}
                                    >
                                      {word}
                                    </Tooltip>
                                  ) : (
                                    word
                                  )}
                                </div>
                                {health.state === 'attention' && (
                                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 pl-4 text-fine">
                                    <span className="text-muted">
                                      {attentionReason(c) ?? 'Check required'}
                                    </span>
                                    {isOwner &&
                                      fix &&
                                      (href && fix !== 'verify' ? (
                                        <Tooltip
                                          content={
                                            fix === 'open_log'
                                              ? 'Open intake log'
                                              : fix === 'grant_scope'
                                                ? 'Reinstalls the Slack app with permission to read email addresses.'
                                                : 'Opens the connection setup to restore access.'
                                          }
                                        >
                                          <a className="text-accent-text" href={href}>
                                            {actionLabel}
                                          </a>
                                        </Tooltip>
                                      ) : (
                                        <button
                                          type="button"
                                          className="text-accent-text"
                                          onClick={() => {
                                            verify.mutate(c.id);
                                            open(c.id);
                                          }}
                                        >
                                          Verify again
                                        </button>
                                      ))}
                                  </div>
                                )}
                                {health.state === 'ingesting' && c.lastRun?.progress && (
                                  <div className="mt-1.5 pl-4">
                                    {!!c.lastRun.progress.estimated && (
                                      <div
                                        className="h-0.5 max-w-[200px] bg-wash"
                                        role="progressbar"
                                        aria-label={`Import progress for ${sourceName(c)}`}
                                        aria-valuenow={c.lastRun.progress.done}
                                        aria-valuemax={c.lastRun.progress.estimated}
                                      >
                                        <div
                                          className="h-0.5 bg-healthy"
                                          style={{
                                            width: `${Math.min(100, (c.lastRun.progress.done / c.lastRun.progress.estimated) * 100)}%`,
                                          }}
                                        />
                                      </div>
                                    )}
                                  </div>
                                )}
                              </td>
                              <td className="hidden md:table-cell text-cell">
                                <SourceRuns runs={c.runs7d} />
                              </td>
                              <td className="hidden md:table-cell pr-2 xl:pr-4 text-right text-row font-semibold tabular-nums text-ink">
                                {c.direction === 'sink' ? (
                                  <span className="font-normal text-muted">—</span>
                                ) : (
                                  grouped(c.identityCount)
                                )}
                              </td>
                              <td className="hidden md:table-cell pl-4">
                                {c.matching?.share == null || !c.identityCount ? (
                                  '—'
                                ) : (
                                  <div className="flex flex-col gap-1.5">
                                    <div className="flex items-baseline gap-1.5">
                                      <span className="text-cell tabular-nums">
                                        {Math.round(c.matching.share * 100)}%
                                      </span>
                                      {c.matching.reason && (
                                        <span className="text-fine text-muted">
                                          ·{' '}
                                          {c.matching.reason === 'no_email_scope'
                                            ? 'no email scope'
                                            : 'no emails in export'}
                                        </span>
                                      )}
                                    </div>
                                    <div className="h-[3px] w-30 max-w-full rounded-kbd bg-wash">
                                      <div
                                        className="h-full rounded-kbd bg-muted"
                                        style={{ width: `${c.matching.share * 100}%` }}
                                      />
                                    </div>
                                  </div>
                                )}
                              </td>
                              <td className="hidden md:table-cell pr-3 text-right text-fine text-muted">
                                {c.lastEventAt ? shortAgo(c.lastEventAt) : 'never'}
                              </td>
                              <td className="hidden md:table-cell pr-3">
                                {isOwner && (
                                  <MoreMenu label={`Actions for ${sourceName(c)}`}>
                                    {(close) => (
                                      <>
                                        <MenuItem
                                          onClick={() => {
                                            verify.mutate(c.id);
                                            open(c.id);
                                            close();
                                          }}
                                        >
                                          Verify
                                        </MenuItem>
                                        {reconnectHref(c) && (
                                          <a
                                            href={reconnectHref(c)}
                                            role="menuitem"
                                            className={menuRow}
                                          >
                                            Reconnect
                                          </a>
                                        )}
                                        {!manual(c) &&
                                          connectors.data?.connectors.some(
                                            (x) => x.kind === k && x.webhook,
                                          ) && (
                                            <MenuItem
                                              onClick={() => {
                                                void navigate({
                                                  to: '/sources/$id',
                                                  params: { id: c.id },
                                                  search: { tab: 'settings' },
                                                  state: { confirmWebhook: c.id },
                                                });
                                                close();
                                              }}
                                            >
                                              Webhook URL
                                            </MenuItem>
                                          )}
                                        {['slack-export', 'csv'].includes(k) && (
                                          <MenuItem
                                            onClick={() => {
                                              open(c.id, 'settings');
                                              close();
                                            }}
                                          >
                                            {k === 'slack-export'
                                              ? 'Upload another ZIP'
                                              : 'Import newer export'}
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
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </TableBody>
                    );
                  })
              )}
            </Table>
          </div>
        )}
        {phone && rows.some((c) => c.matching?.share != null && c.identityCount) && (
          <p className="px-4 py-4 text-fine text-muted">
            Matching: accounts with a verified email, which lets Datum link people automatically.
          </p>
        )}
        {!connections.isPending && !connections.error && !rows.length && (
          <div className="m-6 rounded-panel border border-dashed border-rule bg-panel p-5 text-base">
            <p className="text-muted">
              {all.length ? 'No sources match these filters.' : 'Nothing is connected yet.'}
            </p>
            {all.length ? (
              <button
                type="button"
                className="mt-3 text-accent-text"
                onClick={() => {
                  setKind('');
                  setAttention(false);
                }}
              >
                Clear filters
              </button>
            ) : (
              isOwner && (
                <div className="mt-3">
                  <Tooltip
                    content="Start with a source that carries email addresses, such as the Slack app."
                    docsHref={docsUrl('getting-started/start-guide')}
                  >
                    {connect}
                  </Tooltip>
                </div>
              )
            )}
          </div>
        )}
        {isOwner && !phone && connections.isSuccess && (
          <div className="mt-7">
            <Explore area="sources" items={options} />
          </div>
        )}
      </div>
    </>
  );
}
