/**
 * The tracked link behind a conversion (ADR 0046), wherever a person or a row
 * already is: "via Newsletter · issue-12" on a feed row, "First came via …" on
 * a member. Every value here arrives on an existing read and is absent while
 * links are off, so nothing renders then.
 */
import { Link } from '@tanstack/react-router';
import type { ActivityEvent } from '../api/client.js';
import { bare, channelLabel } from '../api/links.js';
import { sourceName } from '../lib/language.js';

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

export type ReportedSource = NonNullable<ActivityEvent['reportedSource']>;

const NETWORKS: Record<NonNullable<ReportedSource['adNetwork']>, string> = {
  google: 'Google Ads',
  linkedin: 'LinkedIn Ads',
  // Meta marks every link on Facebook and Instagram, so this may not be an ad.
  meta: 'Facebook or Instagram',
  reddit: 'Reddit Ads',
  tiktok: 'TikTok Ads',
  x: 'X Ads',
  yandex: 'Yandex Ads',
};

/** `utm_source` values whose own spelling is not just a capital letter. */
const SOURCES: Record<string, string> = {
  github: 'GitHub',
  linkedin: 'LinkedIn',
  tiktok: 'TikTok',
  twitter: 'X',
  whatsapp: 'WhatsApp',
  youtube: 'YouTube',
};

function sourceLabel(source: string): string {
  if (Object.hasOwn(SOURCES, source)) return SOURCES[source] as string;
  return source.includes('.') ? source : source.charAt(0).toUpperCase() + source.slice(1);
}

/** "LinkedIn · spring-launch": the ad network or the UTM source, then the campaign. */
export function reportedLabel({ adNetwork, source, campaign }: ReportedSource): string {
  const from =
    adNetwork !== null && (adNetwork !== 'meta' || source === null)
      ? NETWORKS[adNetwork]
      : source === null
        ? null
        : sourceLabel(source);
  return [from, campaign].filter((part) => part !== null).join(' · ');
}

/** The same small tag for a source no tracked link stands behind, so it links nowhere. */
export function ReportedTag({ from, on }: { from: ReportedSource; on: string }) {
  return (
    <span
      className="text-cap text-muted"
      // A mapped or pushed source is only "generic" here, which would name the wrong thing.
      title={on === 'generic' ? undefined : `Reported by ${sourceName(on)}`}
    >
      via {reportedLabel(from)}
    </span>
  );
}
