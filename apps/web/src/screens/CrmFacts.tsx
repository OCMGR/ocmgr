import { QueryClient, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { safeHref } from '../lib/href.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control, Lane } from '../ui/primitives.js';
import { MemberHubSpot } from './member/hubspot.js';

type CrmFactsProps = {
  memberId?: string;
  connectionId?: string;
  domain?: string;
  inline?: boolean;
  profile?: Record<string, string[]>;
  revealControl?: ReactNode;
  revealError?: string | undefined;
  revealed?: boolean;
  revision?: number;
  onMaskedAddresses?: (present: boolean) => void;
};
function useCrmFacts(
  { memberId, connectionId, domain, revision = 0 }: CrmFactsProps,
  client: QueryClient,
  enabled: boolean,
  revealed: boolean,
) {
  return useInfiniteQuery(
    {
      queryKey:
        revealed && !enabled
          ? ['hidden']
          : ['crm-facts', memberId, connectionId, domain, revealed, revision],
      enabled,
      ...(revealed ? { gcTime: 0 } : {}),
      retry: false,
      initialPageParam: undefined as string | undefined,
      queryFn: async ({ pageParam, signal }) =>
        unwrap(
          await api.GET('/v1/crm', {
            signal,
            params: {
              query: {
                ...(memberId ? { memberId } : {}),
                ...(connectionId ? { connectionId } : {}),
                ...(domain ? { domain } : {}),
                includeData: true,
                ...(revealed ? { unmask: 'emails' as const } : {}),
                limit: 25,
                ...(pageParam ? { cursor: pageParam } : {}),
              },
            },
          }),
        ),
      getNextPageParam: (page) => page.nextCursor,
    },
    client,
  );
}

export function CrmFacts(props: CrmFactsProps) {
  const {
    memberId,
    profile,
    revealControl,
    inline = false,
    revealed = false,
    onMaskedAddresses,
  } = props;
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  // Keep both observers bound to their own clients. Switching the active
  // read must not remount the dialog or detach its original focus target.
  const [privateClient] = useState(() => new QueryClient());
  useEffect(() => () => privateClient.clear(), [privateClient]);
  const masked = useCrmFacts(props, useQueryClient(), open && !revealed, false);
  const unmasked = useCrmFacts(props, privateClient, open && revealed, true);
  // Until the unmasked read arrives, keep showing the masked facts. Emptying
  // the list would unmount the reveal control that has keyboard focus.
  const holding = revealed && unmasked.isPending && masked.data !== undefined;
  const query = revealed && !holding ? unmasked : masked;
  // Only the masked read informs the parent: revealing must not remove Hide.
  const hasMasks = JSON.stringify(query.data ?? '').includes('***@');
  useEffect(() => {
    if (!revealed && query.data) onMaskedAddresses?.(hasMasks);
  }, [revealed, query.data, hasMasks, onMaskedAddresses]);
  const records = query.data?.pages.flatMap((page) => page.records) ?? [];
  if (memberId && profile)
    return (
      <MemberHubSpot
        records={open ? records : []}
        profile={profile}
        revealControl={revealControl}
        sheet={sheet}
        setSheet={setSheet}
        open={open}
        onLoad={() => setOpen(true)}
        pending={query.isPending}
        more={query.hasNextPage}
        status={
          <>
            {sheet && props.revealError && <ErrorLine>{props.revealError}</ErrorLine>}
            {(query.isFetching || (holding && unmasked.isFetching)) && (
              <p role="status">Loading source facts…</p>
            )}
            {query.error && (
              <p role="alert">
                {query.error.message}{' '}
                {!query.isFetchNextPageError && (
                  <Control onClick={() => void query.refetch()}>Try again</Control>
                )}
              </p>
            )}
            {query.data && !records.length && <p>No imported HubSpot facts for this selection.</p>}
            {query.hasNextPage && (
              <Control
                onClick={() => void query.fetchNextPage()}
                disabled={query.isFetchingNextPage}
              >
                Load more source facts
              </Control>
            )}
          </>
        }
      />
    );
  const fields = records.flatMap((record) =>
    Object.entries(record.data?.properties ?? {})
      .filter(([, value]) => value !== null && value !== '')
      .map(([key, value]) => ({ record, key, value })),
  );
  const modeled = (objectType: string, key: string) => {
    return inline && objectType === 'company' ? COMPANY_FIELDS[key] : undefined;
  };
  return (
    <>
      {fields
        .filter(({ record, key }) => modeled(record.objectType, key))
        .map(({ record, key, value }) => (
          <div
            key={`${record.id}:${key}`}
            className="flex items-start gap-3 border-t border-rule px-4 py-2.5"
          >
            <Lane>{modeled(record.objectType, key)}</Lane>
            <span className="min-w-0 grow break-words text-cell text-ink">
              {['linkedin', 'website', 'url'].includes(key) && safeHref(value ?? '') ? (
                <a
                  className="text-accent-text"
                  href={safeHref(value ?? '')}
                  target="_blank"
                  rel="noreferrer"
                >
                  {value}
                </a>
              ) : (
                value
              )}
            </span>
            <span
              className="max-w-[45%] shrink-0 text-right text-fine text-muted"
              title={`Source assertion · collected ${record.fetchedAt}`}
            >
              HubSpot ·{' '}
              {/* When this property changed at the source, where HubSpot says;
                  the record's own date is only the fallback. */}
              {new Date(
                record.data?.propertySources[key]?.updatedAt ??
                  record.sourceUpdatedAt ??
                  record.fetchedAt,
              )
                .toLocaleDateString('en-GB', {
                  day: 'numeric',
                  month: 'short',
                  timeZone: 'UTC',
                })
                .replace('Sept', 'Sep')}
            </span>
          </div>
        ))}
      <details
        open={open}
        onToggle={(e) => setOpen(e.currentTarget.open)}
        className={
          inline ? 'border-t border-rule px-4 py-3' : 'rounded-panel border border-rule p-4'
        }
      >
        <summary className="cursor-pointer font-semibold">
          {inline
            ? `Show all HubSpot fields${query.data ? ` (${fields.length}${query.hasNextPage ? '+' : ''})` : ''}`
            : 'HubSpot source facts'}
        </summary>
        {!inline && (
          <p className="text-fine text-muted">
            Reported CRM values and company associations. These do not override your profile
            corrections or derived community membership counts.
          </p>
        )}
        {query.isFetching && <p>Loading source facts…</p>}
        <ErrorLine>{query.error?.message}</ErrorLine>
        {records.map((r) => (
          <article key={r.id} className="my-3 border-t border-rule pt-3">
            <strong>
              {r.objectType === 'company' ? 'Company' : 'Contact'} {r.externalId}
            </strong>
            <p className="text-fine text-muted">
              HubSpot · collected{' '}
              {new Date(r.fetchedAt).toLocaleDateString('en-GB', { timeZone: 'UTC' })}
              {r.sourceUpdatedAt
                ? ` · source updated ${new Date(r.sourceUpdatedAt).toLocaleDateString('en-GB', { timeZone: 'UTC' })}`
                : ''}
            </p>
            {r.data?.archived && <p>Archived at source</p>}
            <dl className="grid grid-cols-2 gap-2">
              {fields
                .filter(({ record, key }) => record.id === r.id && !modeled(r.objectType, key))
                .map(({ key, value }) => (
                  <div key={key}>
                    <dt className="text-fine text-muted">{key}</dt>
                    <dd className="break-words">{value}</dd>
                    {r.data?.propertySources[key]?.sourceType && (
                      <p className="text-fine text-muted">
                        Source: {r.data.propertySources[key]?.sourceType}
                      </p>
                    )}
                  </div>
                ))}
            </dl>
            {!!r.data?.companyIds.length && (
              <p className="text-fine">Associated company IDs: {r.data.companyIds.join(', ')}</p>
            )}
            {!!r.data?.missingProperties.length && (
              <p className="text-fine text-muted">
                Unavailable properties: {r.data.missingProperties.join(', ')}
              </p>
            )}
          </article>
        ))}
        {query.data && !records.length && <p>No imported HubSpot facts for this selection.</p>}
        {query.hasNextPage && (
          <Control onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
            Load more source facts
          </Control>
        )}
      </details>
    </>
  );
}
const COMPANY_FIELDS: Record<string, string> = {
  name: 'name',
  domain: 'domain',
  city: 'location city',
  country: 'location country',
  description: 'bio',
  bio: 'bio',
  linkedin: 'links',
  website: 'links',
  employees: 'employees (reported)',
};
