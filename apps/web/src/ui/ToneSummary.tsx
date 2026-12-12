import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '../api/client.js';

export function ToneSummary({
  segment,
  organisation,
}: {
  segment?: string;
  organisation?: string;
}) {
  const query = useQuery({
    queryKey: ['tone-summary', segment, organisation],
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/activity/tone-summary', {
          params: {
            query: {
              ...(segment ? { segment } : {}),
              ...(organisation ? { organisation } : {}),
              days: 30,
            },
          },
        }),
      ),
  });
  return (
    /*
     * A strip under the tabs keeps the summary close to the list without
     * a card's extra margin.
     */
    <section
      aria-label="Thread tone"
      className="flex flex-col gap-1 border-b border-rule px-6 py-3.5 text-base"
    >
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
        <h2 className="font-semibold text-ink">Thread tone · last 30 days</h2>
        {query.isError && (
          <p role="alert" className="text-muted">
            Could not read thread tone.
          </p>
        )}
        {query.isPending && <p className="text-muted">Reading thread tone…</p>}
        {query.data && (
          <>
            <p className="text-muted">{query.data.threads} judged threads</p>
            {[...Object.entries(query.data.by_label), ['unclear', query.data.unclear] as const].map(
              ([label, count]) => (
                <span key={label} className="text-muted">
                  {label.charAt(0).toUpperCase() + label.slice(1)}{' '}
                  <span className="font-mono text-ink">{count}</span>
                </span>
              ),
            )}
          </>
        )}
      </div>
      {query.data?.negative_threads.map((thread) => (
        <p
          key={`${thread.source}:${thread.thread_ref}:${thread.last_seen}`}
          className="text-fine text-muted"
        >
          {thread.title ?? thread.thread_ref} · {thread.source} ·{' '}
          {new Date(thread.last_seen).toLocaleDateString()}
        </p>
      ))}
    </section>
  );
}
