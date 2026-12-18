import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { retryDelivery, useAttempts, useDestination } from '../api/destinations.js';
import { useScreenAttempts, useScreenSinkDeliveries } from '../api/queries/delivery-screen.js';
import { type useDestinations, useSinkDeliveries, useSinks } from '../api/queries.js';
import { docsUrl } from '../lib/docs.js';
import { webHref } from '../lib/href.js';
import { dayMonthYear } from '../lib/language.js';
import { ago } from '../lib/since.js';
import { Confirm } from '../ui/Confirm.js';
import { LogCell, LogRow, LogTable, ResultDot, Segmented } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx } from '../ui/primitives.js';
import { grouped, usePhone } from '../ui/Shell.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { DestinationForm } from './DestinationForm.js';
import { SINK_PREFIX } from './Sinks.js';

const message = (err: unknown): string =>
  err instanceof Error ? err.message : 'That did not go through.';
const capital = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);
const clock = (iso: string): string => {
  const at = new Date(iso);
  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    : dayMonthYear(iso);
};

type Attempt = Json200<'list_delivery_attempts'>['attempts'][number];
// Local routine and hold receipts keep a legacy binary status even while a
// delivery is pending or skipped. Only a confirmed failure is a bulk candidate.
export const attemptOutcome = (a: Attempt) =>
  a.code === 'held_uncertain' ? 'unconfirmed' : (a.deliveryStatus ?? a.status);
type Live = { disabledAt?: string | null; archivedAt?: string | null };
// Disabled and archived destinations take no retries: a routine refuses one,
// and sending again would contradict the owner who switched delivery off.
export const destinationEnabled = (d: Live | undefined): boolean =>
  !!d && !d.disabledAt && !d.archivedAt;
// Even an archived sink still owes erasures and organization cleanup.
export function sinkAcceptsRetry(
  sink: { enabled: boolean; archivedAt?: string | null } | undefined,
  action: string | undefined,
) {
  return (
    !!sink && ((sink.enabled && !sink.archivedAt) || action === 'redact' || action === 'dissolve')
  );
}
function mayRetryEvent(a: Attempt, destination: Live | undefined, recoverHeld = false) {
  if (a.destinationId.startsWith('sub_') || a.memberId || a.organisationId) return false;
  if (!destinationEnabled(destination)) return false;
  if (a.id.startsWith('held_'))
    return recoverHeld && (a.code === 'held_uncertain' || a.code === 'cancelled_by_disable');
  return attemptOutcome(a) === 'failed';
}
const tries = (n: number | null | undefined) => `${n ?? '—'} ${n === 1 ? 'attempt' : 'attempts'}`;
export function DestinationAttempts({ id, isOwner }: { id: string; isOwner: boolean }) {
  const phone = usePhone();
  const d = useDestination(id).data;
  const [cursor, setCursor] = useState<string>();
  const attempts = useAttempts(id, cursor);
  const cache = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<Attempt>();
  const refresh = () => {
    void cache.invalidateQueries({ queryKey: ['destinations'] });
    void cache.invalidateQueries({ queryKey: ['outbox'] });
    void cache.invalidateQueries({ queryKey: ['delivery-attempts'] });
  };
  const [failedOnly, setFailedOnly] = useState(false);
  const [open, setOpen] = useState<string>();
  const rows = (attempts.data?.attempts ?? []).filter(
    (a) => !failedOnly || attemptOutcome(a) === 'failed',
  );
  const opened = attempts.data?.attempts.find((a) => a.id === open);
  const retryButton = (a: Attempt, sheet = false) =>
    isOwner &&
    a.destinationId === id &&
    mayRetryEvent(a, d, true) && (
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
          setRetry(a);
        }}
      >
        {phone && sheet ? 'Retry now' : 'Retry'}
      </Control>
    );
  function relatedLinks(a: Attempt) {
    const sessionUrl = webHref(a.sessionUrl);
    return (
      <>
        {' '}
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
      </>
    );
  }
  return (
    <>
      <section aria-label="Deliveries" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="min-w-0 max-md:w-full text-section font-semibold text-ink break-all md:mr-auto">
            {d?.name ?? d?.target ?? id}
          </h3>
          <Segmented
            label="Show"
            value={failedOnly ? 'failed' : 'all'}
            options={[
              { value: 'all', label: 'All' },
              { value: 'failed', label: 'Failed' },
            ]}
            onChange={(value) => setFailedOnly(value === 'failed')}
          />
          <Control disabled={attempts.isFetching} onClick={() => void attempts.refetch()}>
            Refresh
          </Control>
        </div>
        {attempts.isPending && <p role="status">Loading attempts…</p>}
        {attempts.error && <p role="alert">{message(attempts.error)}</p>}
        <LogTable
          phoneRows={phone}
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
            const status = attemptOutcome(a);
            if (phone)
              return (
                <LogRow key={a.id} selected={open === a.id} onOpen={() => setOpen(a.id)}>
                  <LogCell>
                    <button
                      type="button"
                      className="flex w-full items-center justify-between gap-3 text-left"
                      aria-label={`Inspect attempt ${a.eventId}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpen(a.id);
                      }}
                    >
                      <span className="min-w-0">
                        <span className="block truncate">{a.topic ?? a.eventId}</span>
                        <span className="text-fine text-muted">
                          {a.time ? clock(a.time) : 'Pending'}
                          {a.code && ` · ${a.code}`}
                        </span>
                      </span>
                      <span className="text-cell">{capital(status)}</span>
                    </button>
                  </LogCell>
                </LogRow>
              );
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
                    {relatedLinks(a)}
                    {retryButton(a)}
                  </span>
                </LogCell>
              </LogRow>
            );
          })}
        </LogTable>
      </section>
      {retry && isOwner && mayRetryEvent(retry, d, true) && (
        <Confirm
          title={`Send ${retry.topic ?? 'this event'} to ${d?.target ?? id} again?`}
          action="Retry"
          busy={busy}
          onClose={() => setRetry(undefined)}
          onConfirm={() => {
            setBusy(true);
            void retryDelivery(retry.eventId, id)
              .then(() => {
                toast({ message: 'Retry requested.' });
                refresh();
              })
              .catch((err) => toast({ message: message(err), tone: 'error' }))
              .finally(() => {
                setRetry(undefined);
                setBusy(false);
              });
          }}
        >
          If the first attempt went through, the destination may receive a duplicate.
        </Confirm>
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
            {attemptOutcome(opened) === 'failed' && (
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
            {attemptOutcome(opened) !== 'failed' && opened.reason && (
              <p className="text-base text-muted">{opened.reason}</p>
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
              <dd>{capital(attemptOutcome(opened))}</dd>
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
            <div className="flex flex-wrap items-center gap-3">
              {relatedLinks(opened)}
              {retryButton(opened, true)}
            </div>
            {phone && isOwner && d && (
              <Link
                to="/settings"
                search={{ section: 'destinations', destination: id }}
                className="text-accent-text"
              >
                Destination settings →
              </Link>
            )}
          </section>
        </Overlay>
      )}
    </>
  );
}
const SKIPPED_SHOWN = 20;
// The start of SINK_ERASURE_CLOSED_ERROR: the row keeps the skipped status.
const CLOSED_ERASURE = 'Closed by an owner';

/** Each refused delivery's IDs and reason: what recovery and support ask for. */
export function SkippedDeliveries({ sinkId }: { sinkId: string }) {
  const name = useSinks(true).data?.sinks.find((s) => s.id === sinkId)?.name ?? sinkId;
  const [offset, setOffset] = useState(0);
  const page = useSinkDeliveries(sinkId, 'skipped', SKIPPED_SHOWN, undefined, offset);
  const skipped = page.data;
  if (page.isError) return <p role="alert">{message(page.error)}</p>;
  if (!skipped) return <p role="status">Loading skipped deliveries…</p>;
  return (
    <section aria-label="Skipped deliveries" className="flex flex-col gap-3 text-base">
      <h3 className="text-section font-semibold break-all">{name}</h3>
      {skipped.deliveries.length === 0 && <p>No skipped deliveries on this page.</p>}
      <ul className="flex flex-col gap-2">
        {skipped.deliveries.map((delivery) => (
          <li key={delivery.id} className="border-b border-rule pb-2 text-fine">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 font-mono break-all">
              <dt className="font-sans text-muted">Skipped</dt>
              <dd>{dayMonthYear(delivery.updatedAt ?? delivery.createdAt)}</dd>
              <dt className="font-sans text-muted">Delivery</dt>
              <dd>{delivery.id}</dd>
              {delivery.memberId && (
                <>
                  <dt className="font-sans text-muted">Member</dt>
                  <dd>{delivery.memberId}</dd>
                </>
              )}
              {delivery.organisationId && (
                <>
                  <dt className="font-sans text-muted">Organization</dt>
                  <dd>{delivery.organisationId}</dd>
                </>
              )}
            </dl>
            {delivery.lastError?.startsWith(CLOSED_ERASURE) && (
              <p className="mt-1 font-semibold text-ink">Closed</p>
            )}
            {delivery.lastError && (
              <p className="mt-1 break-words text-muted">{delivery.lastError}</p>
            )}
          </li>
        ))}
      </ul>
      <div className="flex items-center gap-3 text-fine">
        {offset > 0 && <Control onClick={() => setOffset(offset - SKIPPED_SHOWN)}>Newer</Control>}
        {skipped.deliveries.length > 0 && (
          <span>
            {skipped.deliveries.length === 1
              ? offset + 1
              : `${offset + 1}–${offset + skipped.deliveries.length}`}{' '}
            of {grouped(skipped.total)}
          </span>
        )}
        {offset + SKIPPED_SHOWN < skipped.total && (
          <Control onClick={() => setOffset(offset + SKIPPED_SHOWN)}>Older</Control>
        )}
      </div>
    </section>
  );
}

type Destination = NonNullable<ReturnType<typeof useDestinations>['data']>['destinations'][number];
type SinkAttempt = Json200<'list_sink_deliveries'>['deliveries'][number];
type AttemptRow = { kind: 'event'; value: Attempt } | { kind: 'sink'; value: SinkAttempt };
export function FailedAttempts({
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
  const count =
    (failures.data?.attempts.filter((a) => attemptOutcome(a) === 'failed').length ?? 0) +
    (sinkFailures.data?.deliveries.length ?? 0);
  const countLabel = countUnknown
    ? '—'
    : failures.data?.more || sinkFailures.data?.more
      ? count
        ? `${count}+`
        : '—'
      : String(count);
  const rows: AttemptRow[] = [
    ...(attempts.data?.attempts ?? [])
      .filter((a) => !failed || attemptOutcome(a) === 'failed')
      .map((value) => ({ kind: 'event' as const, value })),
    ...(sinkAttempts.data?.deliveries ?? []).map((value) => ({ kind: 'sink' as const, value })),
  ];
  const time = (row: AttemptRow) => (row.kind === 'event' ? row.value.time : row.value.updatedAt);
  rows.sort((a, b) => (time(b) ?? '').localeCompare(time(a) ?? ''));
  const visibleRows = rows.slice(0, 100);
  const partial =
    rows.length > visibleRows.length || failures.data?.more || sinkFailures.data?.more;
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
  // Member and organization IDs identify ordinary sink writes. Only event
  // attempts use them to flag a hand-sent routine that cannot be replayed.
  const retryable = (row: AttemptRow) => {
    if (row.kind === 'event')
      return mayRetryEvent(
        row.value,
        destinations.find((d) => d.id === row.value.destinationId),
      );
    const sink = sinks.find((s) => s.id === row.value.sinkId);
    return row.value.status === 'failed' && sinkAcceptsRetry(sink, row.value.action);
  };
  const eligible = visibleRows.filter(retryable);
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
      void cache.invalidateQueries({ queryKey: ['outbox'] });
    },
  });
  const runRetry = useMutation({
    mutationFn: requestRetry,
    onSuccess: () => {
      setRetry(undefined);
      toast({ message: 'Retry queued' });
      void cache.invalidateQueries({ queryKey: ['delivery-attempts'] });
      void cache.invalidateQueries({ queryKey: ['sink-deliveries'] });
      void cache.invalidateQueries({ queryKey: ['outbox'] });
    },
    onError: (err) => toast({ message: message(err), tone: 'error' }),
  });
  const retryButton = (row: AttemptRow, sheet = false) =>
    isOwner &&
    retryable(row) && (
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
        <div className="flex flex-wrap items-baseline gap-3">
          <h3 className="text-section-m md:text-section font-semibold">
            {failed ? 'Failed attempts' : 'All attempts'}
          </h3>
          <span className="text-fine text-muted">{countLabel} failed in 7 days</span>
          {isOwner && failed && !countUnknown && retryRows.length > 0 && (
            <button
              type="button"
              className="text-fine text-accent-text md:hidden"
              disabled={runRetry.isPending || bulkRetry.isPending}
              onClick={() => setConfirmedRows(retryRows)}
            >
              {partial ? 'Retry shown' : 'Retry all'}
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
      {rows.length === 0 &&
        !countUnknown &&
        !attempts.isError &&
        !sinkAttempts.isError &&
        (!eventsEnabled || !attempts.isPending) &&
        (!sinks.length || !sinkAttempts.isPending) && (
          <p className="text-cell text-muted">
            {failed
              ? partial
                ? 'No failures in the loaded attempts.'
                : 'No failed deliveries in the last 7 days.'
              : 'No deliveries in the last 7 days.'}
          </p>
        )}
      {visibleRows.map((row) => (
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
          editable={
            isOwner &&
            (selected.kind !== 'event' || !selected.value.destinationId.startsWith('sub_'))
          }
          target={target(selected)}
          onClose={() => setSelected(undefined)}
          retry={retryButton(selected, true)}
        />
      )}
      {isOwner && confirmedRows?.every(retryable) && (
        <Confirm
          title={`Retry ${confirmedRows.length} failed ${confirmedRows.length === 1 ? 'delivery' : 'deliveries'}?`}
          action={partial ? 'Retry shown' : 'Retry all'}
          busy={bulkRetry.isPending}
          onClose={() => setConfirmedRows(undefined)}
          onConfirm={() => bulkRetry.mutate(confirmedRows)}
        >
          Each event is sent once per destination. Earlier attempts stay in the log.
        </Confirm>
      )}
      {retry && isOwner && retryable(retry) && (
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
    queryKey: [
      'delivery-attempt',
      row.kind === 'event' ? row.value.destinationId : row.value.sinkId,
      row.value.id,
    ],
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
  const status = row.kind === 'event' ? attemptOutcome(row.value) : row.value.status;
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
      {phone && status === 'failed' && (
        <div className="rounded-sheet bg-accent-wash p-4">
          <p className="text-row font-semibold">This attempt failed</p>
          <p className="mt-1 break-words text-base">
            {row.kind === 'event'
              ? (row.value.reason ?? `Response ${row.value.code ?? 'unavailable'}`)
              : (row.value.lastError ?? row.value.status)}
          </p>
        </div>
      )}
      {phone && status !== 'failed' && <p>{capital(status)}</p>}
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
            Status: status,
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
export const EVENT_STATUS: Record<string, string> = {
  published: 'Published',
  pending: 'Waiting',
  failed: 'Failed',
  unpublished: 'Not sent',
};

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
