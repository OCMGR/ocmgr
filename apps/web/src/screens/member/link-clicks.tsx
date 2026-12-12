/**
 * The member's tracked links (ADR 0046): the one line naming the link behind
 * their first conversion, and their own clicks beside — never inside — the
 * contribution history, because a click is not a contribution (the ADR 0044
 * rule). Neither is asked for while links are off, so nothing renders then.
 */
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api, unwrap } from '../../api/client.js';
import { useLinkSettings } from '../../api/links.js';
import { basisWord, viaLabel } from '../../ui/LinkVia.js';
import { railHeading } from './parts.js';

const day = (value: string) =>
  new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** Their oldest attributed conversion: `list_conversion_attributions`, oldest first, one row. */
export function FirstVia({ memberId }: { memberId: string }) {
  const { enabled } = useLinkSettings();
  const first = useQuery({
    queryKey: ['attribution', 'first', memberId],
    enabled,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/attribution/conversions', {
          signal,
          // One person's page: their own answer, whether or not they are staff.
          params: { query: { member_id: memberId, sort: 'oldest', limit: 1, team: true } },
        }),
      ),
  });
  const via = first.data?.conversions[0];
  if (!enabled || !via) return null;
  return (
    <p className="text-base text-muted" data-testid="first-via">
      First came via{' '}
      <Link to="/links/$id" params={{ id: via.linkId }} className="text-ink hover:underline">
        {viaLabel({ ...via, url: via.linkUrl })}
      </Link>{' '}
      ({basisWord(via)})
    </p>
  );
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
