/**
 * The member's tracked links (ADR 0046): the one line saying how they
 * first came, and their own clicks beside — never inside — the
 * contribution history, because a click is not a contribution (the ADR 0044
 * rule). Both are absent while links are off, so nothing renders then.
 */
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api, type Member, unwrap } from '../../api/client.js';
import { useLinkSettings } from '../../api/links.js';
import { sourceName } from '../../lib/language.js';
import { basisWord, reportedLabel, viaLabel } from '../../ui/LinkVia.js';
import { railHeading } from './parts.js';

const day = (value: string) =>
  new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** How they first came, off the member read: a tracked link, or what the source reported. */
export function FirstVia({ first }: { first: Member['firstCameVia'] }) {
  if (first?.link)
    return (
      <p className="text-base text-muted" data-testid="first-via">
        First came via{' '}
        <Link
          to="/links/$id"
          params={{ id: first.link.linkId }}
          className="text-ink hover:underline"
        >
          {viaLabel(first.link)}
        </Link>{' '}
        ({basisWord(first.link)})
      </p>
    );
  if (first?.reported)
    return (
      <p className="text-base text-muted" data-testid="first-via">
        First came via <span className="text-ink">{reportedLabel(first.reported)}</span>, reported
        by {sourceName(first.source)}
      </p>
    );
  return null;
}

/** Their own clicks, newest first: `list_member_link_clicks`. */
export function LinkClicks({ memberId }: { memberId: string }) {
  const { enabled } = useLinkSettings();
  const page = useQuery({
    queryKey: ['member-link-clicks', memberId],
    enabled,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/members/{id}/link-clicks', {
          signal,
          params: { path: { id: memberId }, query: { limit: 20 } },
        }),
      ),
  });
  const clicks = page.data?.clicks ?? [];
  if (!enabled || clicks.length === 0) return null;
  return (
    <section className="flex flex-col gap-2" aria-label="Link clicks">
      <h3 className={railHeading}>
        Link clicks · {clicks.length}
        {page.data?.nextCursor ? '+' : ''}
      </h3>
      {clicks.map((click) => (
        <div
          key={click.id}
          className="grid min-h-8 grid-cols-[minmax(0,1fr)_auto_52px] items-center gap-3 border-b border-rule py-1.5 text-cell"
        >
          <Link
            to="/links/$id"
            params={{ id: click.linkId }}
            className="truncate hover:text-accent-text hover:underline"
          >
            {viaLabel(click)}
          </Link>
          <span className="text-fine text-muted">{click.via === 'qr' ? 'QR scan' : 'Click'}</span>
          <time className="text-right font-mono text-fine text-muted" dateTime={click.clickedAt}>
            {day(click.clickedAt)}
          </time>
        </div>
      ))}
    </section>
  );
}
