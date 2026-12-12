import type { ReactNode } from 'react';
import { dayMonthYear } from '../../lib/language.js';
import { cx } from '../../ui/primitives.js';

/** One padded lane shared by routines and agent-owned subscriptions. */
export function AgentRuleRow({
  title,
  summary,
  agent,
  logo,
  status,
  kind,
  lastDelivered,
  attention,
  open,
  locked,
  children,
}: {
  title: string;
  summary: string;
  agent: string;
  logo?: string | undefined;
  status: string;
  kind: string;
  lastDelivered?: string | null | undefined;
  attention?: boolean;
  open?: boolean;
  locked?: boolean;
  children: ReactNode;
}) {
  return (
    <details className="routing-agent-row group border-b border-rule" open={open || undefined}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: summary has native keyboard activation; prevent closing an active editor. */}
      <summary
        className="routing-agent-grid min-h-row cursor-pointer list-none items-center px-6 py-2 text-cell hover:bg-wash [&::-webkit-details-marker]:hidden"
        onClick={(event) => {
          if (locked) event.preventDefault();
        }}
      >
        <span className="min-w-0 pr-5">
          <span className="block truncate text-row font-medium" title={title}>
            {title}
          </span>
          <span className="mt-1 block truncate text-fine text-muted" title={summary}>
            {summary}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-2">
          {logo && <img src={logo} alt="" className="h-[18px] w-[18px] shrink-0 dark:invert" />}
          <span className="truncate" title={agent}>
            {agent}
          </span>
        </span>
        <span className="min-w-0">
          <span className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className={cx(
                'h-1.5 w-1.5 shrink-0 rounded-full',
                attention
                  ? 'bg-ink'
                  : status === 'Active' || status === 'Enabled'
                    ? 'bg-healthy'
                    : 'bg-faint',
              )}
            />
            {status}
          </span>
          <span className="mt-1 block text-fine text-muted">{kind}</span>
        </span>
        <span className="routing-last text-right text-muted">
          {lastDelivered ? dayMonthYear(lastDelivered) : 'Not yet'}
        </span>
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          className="routing-chevron justify-self-end text-muted group-open:rotate-90"
        >
          <path d="m6 4 4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      </summary>
      <div className="flex flex-col gap-6 bg-panel p-6 text-cell">{children}</div>
    </details>
  );
}

export function AgentRuleHeadings() {
  return (
    <div
      aria-hidden="true"
      className="routing-agent-grid routing-column-headings h-thead items-center border-b border-rule px-6 text-fine text-muted"
    >
      <span>Rule</span>
      <span>Agent</span>
      <span>Status</span>
      <span className="text-right">Last delivered</span>
      <span />
    </div>
  );
}

/** Short display labels; unknown events retain their exact name. */
export function agentTrigger(name: string): string {
  return (
    (
      {
        'member.created': 'New member',
        'member.updated': 'Member updated',
        'member.merged': 'Members merged',
        'member.redacted': 'Member redacted',
        'activity.created': 'New activity',
        'segment.entered': 'Joins segment',
        'segment.left': 'Leaves segment',
        '*': 'All events',
      } as Record<string, string>
    )[name] ?? name
  );
}
