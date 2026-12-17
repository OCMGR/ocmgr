import type { ReactNode } from 'react';
import { docsUrl } from '../../lib/docs.js';
import { displayUrl, safeHref } from '../../lib/href.js';
import { ChevronDown } from '../../ui/primitives.js';
import { Tooltip } from '../../ui/Tooltip.js';

export function Sources({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group/sources mt-2 text-cell text-muted">
      <summary className="flex cursor-pointer list-none items-center gap-2 hover:text-ink">
        {label}
        <span className="group-open/sources:rotate-180">
          <ChevronDown />
        </span>
      </summary>
      <div className="mt-2 space-y-2 [overflow-wrap:anywhere]">{children}</div>
    </details>
  );
}

export function ProfileRow({
  label,
  children,
  wide = false,
  detail = false,
  action,
}: {
  label: string;
  children: ReactNode;
  wide?: boolean;
  detail?: boolean;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-[5px] [overflow-wrap:anywhere]">
      <span
        className={`text-cell text-muted ${detail ? 'w-full sm:w-32' : wide ? 'w-full' : 'w-[92px]'}`}
      >
        {label}
      </span>
      <div className="min-w-0 flex-1 text-nav text-ink">{children}</div>
      {action}
    </div>
  );
}

/**
 * One URL off a member's profile.
 *
 * These are the least trustworthy strings in the product: a GitHub "blog"
 * field, a Slack profile link, a column of a CSV somebody exported from a tool
 * they no longer run. A scheme this app will not follow is shown as text with
 * the reason next to it, rather than dropped — the operator can still see what
 * the source claimed, which is often the interesting part.
 */
export function ProfileLink({ url }: { url: string }) {
  const href = safeHref(url);
  if (href === undefined) {
    return (
      <Tooltip
        content="Not a web address; shown without a link."
        docsHref={docsUrl('members/profiles')}
      >
        <span className="font-mono text-fine text-ink">{displayUrl(url, Infinity)}</span>
      </Tooltip>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      title={displayUrl(url, Infinity)}
      className="block max-w-full [overflow-wrap:anywhere] text-nav text-accent-text hover:underline"
    >
      {displayUrl(url, Infinity).replace(/^www\.linkedin\.com\//, 'linkedin.com/')}
      <span aria-hidden="true">&nbsp;↗</span>
    </a>
  );
}
