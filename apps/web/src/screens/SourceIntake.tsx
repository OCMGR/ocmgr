import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { LogCell, LogRow, LogTable, Segmented } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import { Control } from '../ui/primitives.js';
import { ResultDot } from '../ui/StatusDot.js';

// Matches INBOUND_RETENTION_DAYS in the engine.
const RETENTION_DAYS = 14;

export function SourceIntake({
  initial,
  connectionId,
  upload = false,
}: {
  connectionId: string;
  initial?: string | undefined;
  upload?: boolean;
}) {
  const [errors, setErrors] = useState(false);
  const [selected, setSelected] = useState<string | undefined>(initial);
  const client = useQueryClient();
  const log = useInfiniteQuery({
    queryKey: ['inbound', connectionId, errors],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/inbound', {
          params: {
            query: {
              connection: connectionId,
              ...(errors ? { status: 'failed' as const } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
  const detail = useQuery({
    queryKey: ['inbound-event', selected],
    enabled: !!selected,
    queryFn: async () =>
      unwrap(await api.GET('/v1/inbound/{id}', { params: { path: { id: selected ?? '' } } })),
  });
  const replay = useMutation({
    mutationFn: async (id: string) =>
      unwrap(await api.POST('/v1/inbound/{id}/replay', { params: { path: { id } }, body: {} })),
    // The open delivery is re-read too, success or refusal: a replay refused
    // because the delivery was erased since it was opened must not leave the
    // payload and an enabled Replay on screen, and the log row it sits beside
    // is refetched here as well, so the two would otherwise disagree.
    onSettled: (_result, _error, id) => {
      void client.invalidateQueries({ queryKey: ['inbound', connectionId] });
      void client.invalidateQueries({ queryKey: ['inbound-event', id] });
    },
  });
  const mismatch = detail.data && detail.data.connectionId !== connectionId;
  const event = mismatch ? undefined : detail.data;
  let payload = event?.payload === undefined ? undefined : JSON.stringify(event.payload, null, 2);
  if (event?.rawPayload) {
    try {
      payload = new TextDecoder().decode(
        Uint8Array.from(atob(event.rawPayload), (c) => c.charCodeAt(0)),
      );
    } catch {
      payload = 'This payload could not be decoded.';
    }
  }
  const rows = log.data?.pages.flatMap((p) => p.events) ?? [];
  /*
   * A replay that is still running is kept, so closing the delivery and opening
   * it again can't send it twice. Its answer shows on the delivery it is about.
   */
  const select = (id: string | undefined) => {
    setSelected(id);
    if (!replay.isPending) replay.reset();
  };
  const close = () => select(undefined);
  const answered = replay.variables === event?.id;
  return (
    <section className="flex flex-col gap-3" aria-label="Intake log">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          label="Show"
          value={errors ? 'failed' : 'all'}
          options={[
            { value: 'all', label: 'All events' },
            { value: 'failed', label: 'Failed' },
          ]}
          onChange={(value) => {
            setErrors(value === 'failed');
            close();
          }}
        />
        <span className="text-fine text-muted">Kept for {RETENTION_DAYS} days</span>
      </div>
      <ErrorLine>{log.error?.message}</ErrorLine>
      <LogTable
        label="Deliveries received"
        columns={[
          { label: 'Received', className: 'w-40' },
          { label: 'Event' },
          { label: 'Result', className: 'w-32' },
          { label: 'Size', className: 'w-20', align: 'right' },
        ]}
        empty={
          log.data && rows.length === 0
            ? errors
              ? 'No failed deliveries.'
              : 'No retained deliveries yet.'
            : undefined
        }
        footer={
          rows.length > 0 ? (
            <>
              <span>
                {rows.length} {rows.length === 1 ? 'delivery' : 'deliveries'}
                {log.hasNextPage
                  ? ' loaded'
                  : errors
                    ? ' failed'
                    : ` in the last ${RETENTION_DAYS} days`}
              </span>
              {log.hasNextPage && (
                <button
                  type="button"
                  className="text-accent-text hover:underline disabled:opacity-45"
                  disabled={log.isFetchingNextPage}
                  onClick={() => void log.fetchNextPage()}
                >
                  Load more deliveries
                </button>
              )}
            </>
          ) : undefined
        }
      >
        {rows.map((row) => (
          <LogRow key={row.id} selected={selected === row.id}>
            <LogCell mono muted>
              {new Date(row.receivedAt).toLocaleString('en-GB', {
                day: 'numeric',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              })}
            </LogCell>
            <LogCell mono>
              <button
                type="button"
                className="max-w-full truncate text-left hover:underline"
                onClick={() => select(row.id)}
                aria-label={`Inspect event ${row.id}`}
              >
                {row.eventType ?? row.providerEventId}
              </button>
            </LogCell>
            <LogCell>
              <ResultDot tone={row.status === 'failed' ? 'attention' : 'healthy'}>
                {row.status === 'failed' ? 'Failed' : capitalise(row.status)}
              </ResultDot>
            </LogCell>
            <LogCell mono muted align="right">
              {row.sizeBytes == null ? '—' : `${(row.sizeBytes / 1024).toFixed(1)} KB`}
            </LogCell>
          </LogRow>
        ))}
      </LogTable>
      {selected && (
        <Overlay
          side
          title={event?.eventType ?? event?.providerEventId ?? 'Delivery'}
          onClose={close}
        >
          <ErrorLine>{detail.error?.message}</ErrorLine>
          {mismatch && <ErrorLine>This delivery belongs to another source.</ErrorLine>}
          {!mismatch && !event && !detail.error && (
            <p className="text-base text-muted">Loading delivery…</p>
          )}
          {event && (
            <section className="flex flex-col gap-6" aria-label="Delivery metadata">
              {event.status === 'failed' && (
                <div className="flex flex-col gap-1 rounded-panel border border-rule bg-panel px-4 py-3">
                  <span className="text-base font-medium text-ink">This delivery failed</span>
                  {event.error && <span className="text-base text-muted">{event.error}</span>}
                </div>
              )}
              <div className="flex items-center gap-2">
                <code className="min-w-0 grow break-all font-mono text-fine text-muted">
                  {event.id}
                </code>
                <Control
                  variant="accent"
                  disabled={replay.isPending || event.redacted || !event.verified}
                  onClick={() => replay.mutate(event.id)}
                >
                  Replay
                </Control>
              </div>
              {answered && replay.data && (
                <p role="status" className="break-all text-fine">
                  Replay queued · {replay.data.inbound_event_id}
                </p>
              )}
              <ErrorLine>{answered && replay.error?.message}</ErrorLine>
              <div className="flex flex-col gap-2">
                <h3 className="text-section font-semibold text-ink">What arrived</h3>
                {event.payloadVisible ? (
                  <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-panel border border-rule bg-panel p-4 font-mono text-fine">
                    {payload ?? 'No retained payload.'}
                  </pre>
                ) : (
                  <div className="text-base text-muted">
                    {event.partiallyRedacted && (
                      <p>
                        Records erased on request were removed. The remaining records can be
                        replayed.
                      </p>
                    )}
                    {event.redacted ? (
                      'This payload was erased. Replay is unavailable.'
                    ) : (
                      <>
                        Payloads are hidden while{' '}
                        <a href="/destinations" className="text-accent-text">
                          Include personal data in events
                        </a>{' '}
                        is off in Destinations.
                      </>
                    )}
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-2">
                <h3 className="text-section font-semibold text-ink">Delivery</h3>
                <dl className="grid grid-cols-[96px_1fr] gap-x-4 gap-y-2 text-base">
                  <dt className="text-fine text-muted">Received</dt>
                  <dd>{new Date(event.receivedAt).toLocaleString('en-GB')}</dd>
                  <dt className="text-fine text-muted">Status</dt>
                  <dd>
                    {capitalise(event.status)}
                    {event.error ? ` · ${event.error}` : ''}
                  </dd>
                  {!upload && (
                    <>
                      <dt className="text-fine text-muted">Signature</dt>
                      <dd>{event.verified ? 'Valid' : 'Not verified'}</dd>
                    </>
                  )}
                  <dt className="text-fine text-muted">Attempts</dt>
                  <dd>Not recorded</dd>
                  <dt className="text-fine text-muted">Expires</dt>
                  <dd>
                    {new Date(
                      Date.parse(event.receivedAt) + RETENTION_DAYS * 86400000,
                    ).toLocaleDateString('en-GB')}
                  </dd>
                </dl>
              </div>
            </section>
          )}
        </Overlay>
      )}
    </section>
  );
}

const capitalise = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);
