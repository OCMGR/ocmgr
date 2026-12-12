/**
 * The tracked link behind a conversion (ADR 0046), wherever a person or a row
 * already is: "via Newsletter · issue-12" on a feed row, "First came via …" on
 * a member. Every value here arrives on an existing read and is absent while
 * links are off, so nothing renders then.
 */
import { Link } from '@tanstack/react-router';
import type { ActivityEvent } from '../api/client.js';
import { bare, channelLabel } from '../api/links.js';

export type LinkVia = NonNullable<ActivityEvent['attribution']>;
type Labelled = Pick<LinkVia, 'url' | 'channel' | 'campaign' | 'content'>;

/** "Newsletter · issue-12": the channel, then the most specific label, else the short link. */
export function viaLabel(link: Labelled): string {
  return `${channelLabel(link.channel)} · ${link.content ?? link.campaign ?? bare(link.url)}`;
}

/** Exact when the source reported it; inferred from the person's own click otherwise. */
export const basisWord = (via: Pick<LinkVia, 'exact'>): string => (via.exact ? 'exact' : 'likely');

/** A small "via …" tag for a conversion row. */
export function ViaTag({ via }: { via: LinkVia }) {
  return (
    <Link
      to="/links/$id"
      params={{ id: via.linkId }}
      title={via.exact ? 'Reported by the source' : 'Inferred from their own click just before'}
      className="text-cap text-accent-text hover:underline"
    >
      via {viaLabel(via)}
      {via.exact ? '' : ' (likely)'}
    </Link>
  );
}
