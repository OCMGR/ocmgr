import { Link, useNavigate } from '@tanstack/react-router';
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { ApiError, api, type MemberRow, unwrap } from '../../api/client.js';
import type { MemberInclude } from '../../api/queries/keys.js';
import type { MemberSort } from '../../api/queries.js';
import { counted } from '../../lib/counted.js';
import { docsUrl } from '../../lib/docs.js';
import { accountSource, accountSourceTitle } from '../../lib/language.js';
import { shortAgo } from '../../lib/since.js';
import { Checkbox } from '../../ui/Checkbox.js';
import type { Columns, MemberTableProps } from '../../ui/MemberTable.js';
import { Avatar, Control, cx } from '../../ui/primitives.js';
import { grouped } from '../../ui/Shell.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { SourceIcon } from '../../ui/SourceIcon.js';
import { Sparkline } from '../../ui/Sparkline.js';
import { Table } from '../../ui/Table.js';
import { useToast } from '../../ui/Toast.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { useRowLinks } from '../../ui/useRowLinks.js';

/** Members owns this presentation; segment and organisation tables keep theirs. */
export const MEMBERS_COLUMNS = [
  { key: 'organisation', label: 'Organization', width: 150 },
  { key: 'accounts', label: 'Sources', width: 180 },
  { key: 'labels', label: 'Labels', width: 170 },
  { key: 'activity', label: 'Activity · 12 weeks', width: 184 },
  { key: 'lastSeen', label: 'Last seen', width: 96 },
] as const;
export function membersInclude(columns: Columns): MemberInclude[] {
  return [
    'title',
    ...(columns.shown('organisation') ? (['organisation'] as const) : []),
    ...(columns.shown('accounts') ? (['accounts', 'review'] as const) : []),
    ...(columns.shown('labels') ? (['tags', 'segments'] as const) : []),
    ...(columns.shown('activity') ? (['activity'] as const) : []),
  ];
}
const sorts: Record<string, MemberSort> = {
  person: 'name',
  activity: 'most_active',
  lastSeen: 'last_seen',
};
const skeletons = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
export function MembersTable({
  members,
  columns,
  pending,
  error,
  empty,
  segmentIds,
  caption,
  sort,
  onSort,
  extra = [],
  selection,
  onRetry,
  onEdit,
  onClear,
  notFound,
  phoneSelecting = false,
}: MemberTableProps & {
  onRetry(): void;
  onEdit(): void;
  onClear(): void;
  /** What a NOT_FOUND means for this list (a segment that is gone), and the way out. */
  notFound?: { message: string; clearLabel: string; onClear(): void } | undefined;
  phoneSelecting?: boolean;
}) {
  const body = useRowLinks();
  const checkbox = useRef<HTMLInputElement>(null);
  const ids = members.map((m) => m.memberId);
  const all = ids.length > 0 && ids.every((id) => selection?.ids.has(id));
  const some = ids.some((id) => selection?.ids.has(id));
  useEffect(() => {
    if (checkbox.current) checkbox.current.indeterminate = some && !all;
  }, [some, all]);
  const visible = MEMBERS_COLUMNS.filter((c) => columns.shown(c.key));
  const span = 2 + visible.length + extra.length;
  const header = (key: string, label: string) => {
    const sortBy = sorts[key];
    const button = (
      <button
        type="button"
        onClick={() => sortBy && onSort?.(sortBy)}
        className={cx(
          'inline-flex items-center gap-1 hover:text-ink',
          sort === sortBy && 'text-ink',
        )}
      >
        {label}
        {sort === sortBy && <span aria-hidden="true">{sort === 'name' ? '↑' : '↓'}</span>}
      </button>
    );
    return (
      <th
        scope="col"
        key={key}
        aria-sort={
          sortBy && sort === sortBy ? (sort === 'name' ? 'ascending' : 'descending') : undefined
        }
        className={cx(
          'h-thead pr-4 text-fine font-normal text-muted',
          key === 'lastSeen' && 'pr-6 text-right',
        )}
      >
        {key === 'activity' ? (
          <Tooltip
            content="Events per week over the last 12 weeks, oldest on the left."
            docsHref={docsUrl('members', 'sort-and-choose-columns')}
            mark="text"
          >
            {button}
          </Tooltip>
        ) : sortBy ? (
          button
        ) : (
          label
        )}
      </th>
    );
  };
  const code = error instanceof ApiError ? error.code : undefined;
  const failure =
    code === 'NOT_FOUND'
      ? {
          message:
            notFound?.message ?? "Something this list is narrowed to isn't in this workspace.",
          detail: 'It may have been deleted. Clear it to see members again.',
          docs: docsUrl('segments'),
          retry: false,
        }
      : memberReadFailure(code);
  return (
    <div className="min-h-0 grow overflow-auto" aria-busy={pending}>
      <Table
        label={caption}
        className={cx(
          'daily-member-table md:min-w-[var(--members-width)]',
          phoneSelecting && 'daily-member-selecting',
        )}
        // The person column takes whatever the fixed lanes leave, so the table
        // fills the sheet and only scrolls sideways below its minimum.
        style={
          {
            '--members-width': `${264 + visible.reduce((n, c) => n + c.width, 0) + extra.length * 160}px`,
          } as CSSProperties
        }
      >
        <colgroup className="hidden md:table-column-group">
          <col style={{ width: selection ? 52 : 24 }} />
          <col />
          {visible.map((c) => (
            <col key={c.key} style={{ width: c.width }} />
          ))}
          {extra.map((c) => (
            <col key={c.key} style={{ width: 160 }} />
          ))}
        </colgroup>
        <thead className="hidden md:table-header-group">
          <tr className="sticky top-0 z-[1] border-b border-rule bg-panel">
            <th scope="col" className="pl-6">
              {selection && (
                <Checkbox
                  ref={checkbox}
                  aria-label="Select everyone on this page"
                  checked={all}
                  disabled={pending || !!error}
                  onChange={(e) => selection.setPage(ids, e.target.checked)}
                />
              )}
            </th>
            {header('person', 'Person')}
            {visible.map((c) => header(c.key, c.label))}
            {extra.map((c) => header(c.key, c.label))}
          </tr>
        </thead>
        <tbody
          ref={body}
          inert={pending && members.length > 0}
          className={pending && members.length > 0 ? 'opacity-55' : undefined}
        >
          {error && (
            <tr>
              <td colSpan={span} className="px-6 py-8 text-base text-ink">
                <p role="alert">
                  <Tooltip content={failure.detail} docsHref={failure.docs}>
                    {failure.message}
                  </Tooltip>
                  {members.length > 0 && ' Showing previous results.'}
                </p>
                <div className="mt-3 flex gap-2">
                  {code === 'USAGE' ? (
                    <>
                      <Control onClick={onEdit}>Edit filter</Control>
                      <Control onClick={onClear}>Clear filter</Control>
                    </>
                  ) : code === 'NOT_FOUND' ? (
                    <Control onClick={notFound?.onClear ?? onClear}>
                      {notFound?.clearLabel ?? 'Clear filters'}
                    </Control>
                  ) : failure.retry ? (
                    <Control onClick={onRetry}>Retry</Control>
                  ) : null}
                </div>
              </td>
            </tr>
          )}
          {pending &&
            !members.length &&
            skeletons.map((key) => (
              <tr key={key} className="h-row border-b border-rule" data-testid="member-skeleton">
                <td className="pl-6">{selection && <Skeleton className="size-3.5" />}</td>
                <td>
                  <span className="flex items-center gap-2.5">
                    <Skeleton round className="size-8" />
                    <Skeleton className="h-3 w-40" />
                  </span>
                </td>
                {[...visible, ...extra].map((c) => (
                  <td key={c.key} className="pr-4">
                    <Skeleton className="h-3 w-3/4" />
                  </td>
                ))}
              </tr>
            ))}
          {!pending && !error && !members.length && (
            <tr>
              <td colSpan={span} className="px-6 py-8 text-base text-muted">
                {empty}
                {empty.startsWith('No members') && (
                  <div className="mt-3 flex gap-2">
                    <Link
                      to="/sources/connect"
                      className="pressable rounded-control border border-input-rule px-2.5 py-[7px] text-ink"
                    >
                      Connect a source
                    </Link>
                    <Link
                      to="/import"
                      className="pressable rounded-control border border-input-rule px-2.5 py-[7px] text-ink"
                    >
                      Import CSV
                    </Link>
                  </div>
                )}
              </td>
            </tr>
          )}
          {members.map((member) => (
            <tr
              key={member.memberId}
              className={cx(
                'h-15 cursor-pointer border-b border-rule md:h-row',
                selection?.ids.has(member.memberId) ? 'bg-accent-wash' : 'hover:bg-wash',
              )}
            >
              <td className="pl-6">
                {selection && (
                  <Checkbox
                    data-row-select
                    aria-label={`Select ${member.name ?? member.handle ?? 'Unnamed'}`}
                    checked={selection.ids.has(member.memberId)}
                    onChange={() => selection.toggle(member.memberId)}
                  />
                )}
              </td>
              <td className="pr-4">
                <Link
                  to="/members/$id"
                  params={{ id: member.memberId }}
                  data-row-link
                  className="flex items-center gap-2.5"
                >
                  <Avatar
                    className="max-md:!size-9"
                    name={member.name ?? member.handle ?? 'Unnamed'}
                    memberId={member.memberId}
                    hasAvatar={member.hasAvatar}
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate text-title font-medium text-ink md:text-row">
                      {member.name ?? member.handle ?? 'Unnamed'}
                    </span>
                    <span className="truncate text-base text-muted md:hidden">
                      {[member.title, member.organisation?.name].filter(Boolean).join(' · ')}
                    </span>
                    {member.title && (
                      <span className="hidden truncate text-fine text-muted md:inline">
                        {member.title}
                      </span>
                    )}
                  </span>
                </Link>
              </td>
              <td className="daily-member-figure text-right text-title font-semibold tabular-nums md:hidden">
                {sort === 'last_seen'
                  ? shortAgo(member.lastSeen)
                  : sort === 'first_seen'
                    ? shortAgo(member.firstSeen)
                    : sort === 'name'
                      ? null
                      : member.activityCount === undefined
                        ? '—'
                        : grouped(member.activityCount)}
              </td>
              {columns.shown('organisation') && (
                <td className="pr-4 text-cell text-ink">
                  {member.organisation ? (
                    <Link
                      to="/organisations/$key"
                      params={{ key: member.organisation.key ?? member.organisation.id }}
                      className="block truncate hover:underline"
                    >
                      {member.organisation.name}
                    </Link>
                  ) : (
                    <span className="text-muted">Independent</span>
                  )}
                </td>
              )}
              {columns.shown('accounts') && (
                <td className="pr-4">
                  <Sources member={member} />
                </td>
              )}
              {columns.shown('labels') && (
                <td className="pr-4">
                  <Labels member={member} segmentIds={segmentIds} />
                </td>
              )}
              {columns.shown('activity') && (
                <td className="pr-4">
                  <span className="flex items-center gap-3">
                    <Sparkline
                      values={member.activity12w ?? []}
                      label={`${counted(member.activityCount ?? 0, 'event')} over twelve weeks`}
                      tone="quiet"
                    />
                    {/* The row's second anchor (DESIGN.md rule 5): the name on the
                        left, the number on the right, everything between quiet. */}
                    <span className="ml-auto shrink-0 whitespace-nowrap text-row font-semibold text-ink tabular-nums">
                      {grouped(member.activityCount ?? 0)}
                    </span>
                  </span>
                </td>
              )}
              {columns.shown('lastSeen') && (
                <td className="pr-6 text-right text-base text-muted">
                  {shortAgo(member.lastSeen)}
                </td>
              )}
              {extra.map((c) => (
                <td key={c.key} className="pr-4">
                  {c.render(member)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}
const chip = 'inline-flex max-w-full shrink-0 items-center rounded-chip px-1.5 text-cap';
function Sources({ member }: { member: MemberRow }) {
  // One chip per connection, by name where the row carries one:
  // two generic webhooks are two chips, not "Push API" once.
  const sources = [
    ...new Map(
      (member.accounts ?? []).map((a) => [
        accountSource(a),
        { kind: a.source, label: accountSource(a), title: accountSourceTitle(a) },
      ]),
    ).values(),
  ];
  const navigate = useNavigate();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const review = async () => {
    setBusy(true);
    try {
      const result = unwrap(
        await api.GET('/v1/members/{id}/review', {
          params: { path: { id: member.memberId }, query: { status: 'open', limit: 1 } },
        }),
      );
      const item = result.items[0];
      if (item) await navigate({ to: '/review', search: { item: item.id } });
      else
        await navigate({
          to: '/members/$id',
          params: { id: member.memberId },
          search: { tab: 'accounts' },
        });
    } catch (error) {
      toast({ message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <SourceChips sources={sources} />
      {(member.pendingReview ?? 0) > 0 && (
        <Tooltip
          content="The matcher thinks another account may be this person. Click to review it."
          docsHref={docsUrl('members/review')}
        >
          <button
            type="button"
            disabled={busy}
            onClick={() => void review()}
            className="mt-0.5 text-fine text-muted"
          >
            <span className="font-mono text-cap font-semibold text-accent-text">
              {member.pendingReview}
            </span>{' '}
            <span className="tip-trigger">
              possible duplicate{member.pendingReview === 1 ? '' : 's'}
            </span>
          </button>
        </Tooltip>
      )}
    </>
  );
}
/** Measure at most three labels, leaving space for the exact overflow count. */
function SourceChips({ sources }: { sources: { kind: string; label: string; title: string }[] }) {
  const list = useRef<HTMLSpanElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(Math.min(3, sources.length));
  const labels = sources.map((source) => source.label);
  const labelKey = JSON.stringify(labels);
  // biome-ignore lint/correctness/useExhaustiveDependencies: remeasure when the rendered source labels change.
  useLayoutEffect(() => {
    const container = list.current;
    const sizing = measure.current;
    if (!container || !sizing) return;
    const measureFit = () => {
      const width = container.getBoundingClientRect().width;
      const chips = [...sizing.querySelectorAll<HTMLElement>('[data-source-measure="chip"]')];
      let count = chips.length;
      while (count > 1) {
        const used = chips
          .slice(0, count)
          .reduce((sum, chip) => sum + chip.getBoundingClientRect().width, 0);
        const more = sizing.querySelector<HTMLElement>(`[data-overflow="${count}"]`);
        const overflow = more ? more.getBoundingClientRect().width + 4 : 0;
        if (used + (count - 1) * 4 + overflow <= width) break;
        count -= 1;
      }
      setShown(count);
    };
    measureFit();
    const observer = new ResizeObserver(measureFit);
    observer.observe(container);
    // Also remeasure when a web font changes the intrinsic label widths.
    for (const child of sizing.children) observer.observe(child);
    return () => observer.disconnect();
  }, [labelKey]);
  return (
    <span
      ref={list}
      data-source-list
      className="relative flex min-w-0 items-center gap-1 overflow-hidden"
    >
      <span
        ref={measure}
        aria-hidden="true"
        className="pointer-events-none invisible absolute flex w-max gap-1"
      >
        {labels.slice(0, 3).map((label, index) => (
          <span
            key={label}
            data-source-measure="chip"
            className="inline-flex max-w-full shrink-0 items-center gap-1 whitespace-nowrap rounded-chip px-1 text-fine text-muted"
          >
            <SourceIcon decorative kind={sources[index]?.kind ?? ''} size={12} />
            {label}
          </span>
        ))}
        {[1, 2, 3]
          .filter((count) => count < labels.length)
          .map((count) => (
            <span
              key={count}
              data-source-measure="count"
              data-overflow={count}
              className="shrink-0 whitespace-nowrap text-fine text-muted"
            >
              +{labels.length - count}
            </span>
          ))}
      </span>
      {labels.slice(0, shown).map((label, index) => (
        <span
          key={label}
          title={sources[index]?.title ?? label}
          className="inline-flex min-w-0 items-center gap-1 rounded-chip px-1 text-fine text-muted"
        >
          <SourceIcon decorative kind={sources[index]?.kind ?? ''} size={12} />
          <span className="truncate">{label}</span>
        </span>
      ))}
      {labels.length > shown && (
        <span className="shrink-0 whitespace-nowrap text-fine text-muted" title={labels.join(', ')}>
          +{labels.length - shown}
        </span>
      )}
    </span>
  );
}

/** Browser-facing statuses only: server hints may contain terminal instructions. */
function memberReadFailure(code: string | undefined) {
  const copy: Record<string, { message: string; detail: string }> = {
    USAGE: {
      message: "This filter can't be read.",
      detail: 'Edit the filter or clear it to see members again.',
    },
    FORBIDDEN: {
      message: "You don't have access to this workspace's members.",
      detail: 'Ask a workspace owner to check your access.',
    },
    UNAUTHENTICATED: {
      message: 'Your session has ended.',
      detail: 'Sign in again to read members.',
    },
    DATABASE: {
      message: "The database isn't answering.",
      detail: 'Ask your instance owner to check database setup and availability.',
    },
    CONFIG: {
      message: 'Members are unavailable on this instance.',
      detail: 'Ask your instance owner to check the workspace setup.',
    },
    RATE_LIMITED: { message: 'Too many requests.', detail: 'Wait a minute before retrying.' },
  };
  return {
    ...(copy[code ?? ''] ?? {
      message: 'Something went wrong in Datum.',
      detail: 'Retry, or ask your instance owner to check the service.',
    }),
    docs: docsUrl(
      code === 'USAGE'
        ? 'segments/filters'
        : code === 'FORBIDDEN' || code === 'UNAUTHENTICATED'
          ? 'admin/workspace'
          : 'self-hosting/doctor',
    ),
    retry: code !== 'USAGE' && code !== 'FORBIDDEN' && code !== 'UNAUTHENTICATED',
  };
}

function Labels({ member, segmentIds }: { member: MemberRow; segmentIds: Map<string, string> }) {
  const labels: { key: string; name: string; content: ReactNode }[] = [
    ...(member.tags ?? []).map((tag) => ({
      key: `tag:${tag}`,
      name: tag,
      content: (
        <Link
          from="/members"
          to="/members"
          search={(previous) => ({ ...previous, tag })}
          className={`${chip} bg-wash py-0.5 text-ink hover:underline`}
        >
          <span className="truncate">{tag}</span>
        </Link>
      ),
    })),
    ...segmentNames(member).map((name) => {
      const id = segmentIds.get(name.toLowerCase());
      const style = `${chip} py-0.5 text-muted`;
      return {
        key: `segment:${name}`,
        name,
        content: id ? (
          <Link
            from="/members"
            to="/members"
            search={(previous) => ({ ...previous, segment: id })}
            className={`${style} hover:underline`}
          >
            <span className="truncate">{name}</span>
          </Link>
        ) : (
          <span className={style}>{name}</span>
        ),
      };
    }),
  ];
  return (
    <span className="flex items-center gap-1 overflow-hidden">
      {labels.slice(0, 2).map((label) => (
        <span key={label.key} className="min-w-0 truncate">
          {label.content}
        </span>
      ))}
      {labels.length > 2 && (
        <span
          className="shrink-0 text-fine text-muted"
          title={labels.map((l) => l.name).join(', ')}
        >
          +{labels.length - 2}
        </span>
      )}
    </span>
  );
}

function segmentNames(member: MemberRow): string[] {
  const segments: unknown = member.segments;
  if (!Array.isArray(segments)) return [];
  return segments.flatMap((segment) =>
    typeof segment === 'string'
      ? [segment]
      : segment && typeof segment.name === 'string'
        ? [segment.name as string]
        : [],
  );
}
