/**
 * URL canonicalisation and profile references.
 *
 * A profile ref is the source-neutral name of an account:
 *   `github:login`, `twitter:handle`, `linkedin:slug`, `site:host`
 * The same ref is produced whether the URL came from a Slack profile field, a
 * GitHub bio, a Discourse "website" field or a CSV column, so refs from
 * different sources meet on the `url` blocking key and the `xref` signal.
 */

import { linkedinProfileSlug } from './linkedin.js';
import { stripTrailingCharacters } from './suffix.js';

const URL_PUNCTUATION = '.,;:!?)]}>\'"';

export type ProfilePlatform = 'github' | 'twitter' | 'linkedin' | 'site';

export interface ProfileRef {
  platform: ProfilePlatform;
  /** Login / handle / slug / host, already lowercased. */
  id: string;
  /** `platform:id` */
  ref: string;
}

/** Enterprise Managed User logins append an underscore and the enterprise shortcode. */
export function isGithubLogin(value: string): boolean {
  return /^[a-z\d-]+(?:_[a-z\d]+)?$/i.test(value);
}

export const GITHUB_RESERVED: ReadonlySet<string> = new Set([
  'about',
  'apps',
  'blog',
  'collections',
  'contact',
  'customer-stories',
  'enterprise',
  'events',
  'explore',
  'features',
  'issues',
  'join',
  'login',
  'logout',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'organizations',
  'pricing',
  'pulls',
  'search',
  'security',
  'settings',
  'signup',
  'site',
  'sponsors',
  'team',
  'topics',
  'trending',
  'users',
]);

export const TWITTER_RESERVED: ReadonlySet<string> = new Set([
  'i',
  'home',
  'search',
  'explore',
  'intent',
  'hashtag',
  'share',
  'settings',
  'login',
  'signup',
  'messages',
  'notifications',
  'compose',
  'tos',
  'privacy',
  'about',
]);

export const TWITTER_HOSTS: ReadonlySet<string> = new Set([
  'twitter.com',
  'x.com',
  'mobile.twitter.com',
]);

/** Parse a URL leniently: tolerates a missing scheme and trailing punctuation. */
export function parseUrl(raw: string): URL | null {
  let s = stripTrailingCharacters(raw.trim(), URL_PUNCTUATION);
  if (s.length === 0) return null;
  if (s.startsWith('mailto:') || s.startsWith('tel:')) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname.replace(/\.$/, '').includes('.')) return null;
  // `jsmith77@gmail.com` typed into a website field parses as user `jsmith77`
  // at host `gmail.com`, which would make every such address the site
  // `gmail.com` and a shared-URL anchor between strangers. A URL carrying
  // userinfo is an address or a credential, never somebody's profile.
  if (url.username !== '' || url.password !== '') return null;
  return url;
}

/** Hostname, lowercased, with a leading `www.` removed. */
export function canonicalHost(url: URL): string {
  return url.hostname
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '');
}

/**
 * Path with a trailing slash removed and no query/fragment. Root path is `''`.
 *
 * A hash-bang on the root (`twitter.com/#!/alice`, the AJAX-era form) *is* the
 * path: dropping it with the rest of the fragment would leave only the host,
 * making every such profile the same `site:twitter.com`.
 */
function canonicalPath(url: URL): string {
  let path = url.pathname;
  if ((path === '' || path === '/') && url.hash.startsWith('#!/')) {
    path = url.hash.slice(2).split('?')[0] as string;
  }
  const p = stripTrailingCharacters(path, '/');
  return p === '' || p === '/' ? '' : p;
}

/**
 * `host/path` with no scheme, `www.`, query, fragment or trailing slash. The host is
 * lowercased; the path keeps its case. `null` when unparseable.
 */
export function canonicalUrl(raw: string): string | null {
  const url = parseUrl(raw);
  if (url === null) return null;
  return `${canonicalHost(url)}${canonicalPath(url)}`;
}

/** `decodeURIComponent` that leaves a malformed escape (`%E0%A4%A`) as written instead of throwing. */
function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Profile ref for a URL, or `null` when it is not a URL at all. */
export function profileRefFromUrl(raw: string): ProfileRef | null {
  const url = parseUrl(raw);
  if (url === null) return null;
  const host = canonicalHost(url);
  const segments = canonicalPath(url).slice(1).split('/').map(safeDecode);

  if (host === 'github.com' || host === 'gist.github.com') {
    const login = segments[0]?.toLowerCase();
    if (segments.length === 1 && login && !GITHUB_RESERVED.has(login) && isGithubLogin(login)) {
      return { platform: 'github', id: login, ref: profileRef('github', login) };
    }
    return { platform: 'site', id: host, ref: `site:${host}` };
  }

  if (TWITTER_HOSTS.has(host)) {
    const handle = segments[0]?.replace(/^@/, '').toLowerCase();
    if (
      segments.length === 1 &&
      handle &&
      !TWITTER_RESERVED.has(handle) &&
      /^[a-z0-9_]+$/.test(handle)
    ) {
      return { platform: 'twitter', id: handle, ref: `twitter:${handle}` };
    }
    return { platform: 'site', id: host, ref: `site:${host}` };
  }

  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    const slug =
      segments.length === 2 && segments[0] === 'in'
        ? linkedinProfileSlug(`in/${segments[1]}`)?.toLowerCase()
        : undefined;
    if (slug) {
      return { platform: 'linkedin', id: slug, ref: `linkedin:${slug}` };
    }
    return { platform: 'site', id: 'linkedin.com', ref: 'site:linkedin.com' };
  }

  return { platform: 'site', id: host, ref: `site:${host}` };
}

/**
 * Whether two links are one page, from their `canonicalUrl` form. Paths differ
 * by case (`/Event` and `/event`), except where the path is a GitHub, Twitter
 * or LinkedIn login: `github.com/Ada` and `github.com/ada` are one profile.
 */
export function samePageKey(canonical: string): string {
  const ref = profileRefFromUrl(canonical);
  return ref === null || ref.platform === 'site' ? canonical : canonical.toLowerCase();
}

/**
 * Value for the `url` blocking key: the profile ref for known platforms, otherwise
 * the canonical `host/path` prefixed with `site:` so a personal blog post and the
 * blog root do not collide.
 */
export function urlKey(raw: string, purpose: 'profile' | 'mention' = 'profile'): string | null {
  const ref = profileRefFromUrl(raw);
  if (ref === null) return null;
  if (ref.platform !== 'site') return ref.ref;
  // A site key drops the query. When the query is what names the account
  // (`member.php?u=12`), every account on the site would share one key.
  if (namesAccountInQuery(raw)) return null;
  // Content on a profile service, such as a repository or a tweet, is still
  // a usable URL for display but supplies no account key, even on old rows.
  if (purpose === 'profile' && PLATFORM_ROOTS.has(ref.id)) return null;
  const canon = canonicalUrl(raw);
  if (canon === null || (PLATFORM_ROOTS.has(ref.id) && !canon.includes('/'))) return null;
  return `site:${canon}`;
}

/**
 * Query parameters that commonly carry an account ID or name: forum and CMS
 * member pages (`member.php?u=12`, `memberlist.php?mode=viewprofile&u=2`,
 * `index.php?action=profile;u=3`, `index.php?showuser=4`), Hacker News
 * (`user?id=jane`) and Facebook (`profile.php?id=…`).
 */
const ACCOUNT_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'account',
  'account_id',
  'accountid',
  'author',
  'author_id',
  'authorid',
  'handle',
  'id',
  'login',
  'member',
  'member_id',
  'memberid',
  'nick',
  'nickname',
  'profile',
  'profile_id',
  'profileid',
  'screen_name',
  'showuser',
  'u',
  'uid',
  'user',
  'user_id',
  'userid',
  'username',
]);

function namesAccountInQuery(raw: string): boolean {
  const url = parseUrl(raw);
  if (url === null) return false;
  // `;` separates parameters in older forum software as well as `&`.
  for (const part of url.search.slice(1).split(/[&;]/)) {
    const equals = part.indexOf('=');
    if (equals <= 0 || equals === part.length - 1) continue;
    const name = safeDecode(part.slice(0, equals).replace(/\+/g, ' '));
    if (ACCOUNT_QUERY_PARAMS.has(name.trim().toLowerCase())) return true;
  }
  return false;
}

export const PLATFORM_ROOTS: ReadonlySet<string> = new Set([
  'github.com',
  'gist.github.com',
  ...TWITTER_HOSTS,
  'linkedin.com',
]);

/** Build a profile ref from a known platform and id (e.g. a GitHub login). */
export function profileRef(platform: ProfilePlatform, id: string): string {
  const login = id.trim().toLowerCase();
  // Numeric logins need a namespace distinct from legacy github:<OAuth ID> refs.
  const namespace = platform === 'github' && /^\d+$/.test(login) ? 'github-login' : platform;
  return `${namespace}:${login}`;
}

/** Index inline Markdown link labels, including nested and escaped brackets.
 * The scanner can then skip a label in one step without rescanning incomplete links. */
function markdownDestinations(text: string): Map<number, number> {
  const destinations = new Map<number, number>();
  if (!text.includes('](')) return destinations;
  const open: number[] = [];
  for (const token of text.matchAll(/\\[[\]\\]|[[\]]/g)) {
    if (token[0] === '[') open.push(token.index);
    if (token[0] !== ']') continue;
    const start = open.pop();
    if (start !== undefined && text[token.index + 1] === '(') {
      destinations.set(start, token.index + 2);
    }
  }
  return destinations;
}

const TITLE_CLOSE: Readonly<Record<string, string>> = { '"': '"', "'": "'", '(': ')' };

/**
 * Finds the end of a Markdown link from the end of its destination: past an
 * optional title and the closing parenthesis. `undefined` when the link does
 * not close there.
 *
 * Give it rising indexes. It looks for each title's closing mark once and
 * remembers what follows it, so links with unclosed titles, or with one closing
 * mark between them, cannot each read the same text again.
 */
function linkEnds(text: string): (index: number) => number | undefined {
  const spaces = /\s*/y;
  const skipSpaces = (index: number): number => {
    spaces.lastIndex = index;
    spaces.test(text);
    return spaces.lastIndex;
  };
  const closing = (index: number): number | undefined => {
    const end = skipSpaces(index);
    return text[end] === ')' ? end + 1 : undefined;
  };
  const titles = new Map<string, { close: number; end: number | undefined }>();
  return (index) => {
    const start = skipSpaces(index);
    if (text[start] === ')') return start + 1;
    const mark = start > index ? TITLE_CLOSE[text[start] ?? ''] : undefined;
    if (mark === undefined) return undefined;
    let title = titles.get(mark);
    if (title === undefined || title.close <= start) {
      let close = start + 1;
      let end: number | undefined;
      while (close < text.length && text[close] !== mark) {
        // A backslash does not escape a line break: the title stays unclosed.
        if (text[close] === '\\' && /[\n\r\u2028\u2029]/.test(text[close + 1] ?? '')) break;
        close += text[close] === '\\' ? 2 : 1;
      }
      if (text[close] === mark) end = closing(close + 1);
      title = { close: close < text.length ? close : Number.POSITIVE_INFINITY, end };
      titles.set(mark, title);
    }
    return title.end;
  };
}

/** URLs and bare profile paths mentioned in free text. A Markdown connector can
 * supply reference ranges by opening bracket, with a URL only for a used link. */
export function extractUrls(
  text: string,
  markdownReferences?: ReadonlyMap<number, { end: number; url?: string }>,
): string[] {
  const out = new Set<string>();
  const destinations = markdownDestinations(text);
  // At a prose or markup boundary, consume any token that starts a path,
  // query or fragment. Only HTTP(S) and bare profile URLs are returned.
  // This also protects references inside relative and scheme-relative links.
  const starts = /\[|(?<![^\s<(["'`])[^\s<>"'`()[\]/?#]*[/?#]/g;
  const urlPrefix =
    /^(?:https?:\/\/|(?:www\.)?(?:github\.com|twitter\.com|x\.com|linkedin\.com\/in)\/)./i;
  const linkEnd = linkEnds(text);
  for (let m = starts.exec(text); m !== null; m = starts.exec(text)) {
    let start = m.index;
    let end = starts.lastIndex;
    let markdown = false;
    let angled = false;
    if (m[0] === '[') {
      const span = markdownReferences?.get(start);
      if (span && span.end > start) {
        if (span.url && urlPrefix.test(span.url)) out.add(span.url);
        starts.lastIndex = span.end;
        continue;
      }
      // A label can display a different profile from the actual destination.
      // A bracket within an already started URI is consumed by the URI loop below.
      const destination = destinations.get(m.index);
      if (destination === undefined) continue;
      markdown = true;
      start = destination;
      while (start < text.length && /\s/.test(text[start] as string)) start++;
      angled = text[start] === '<';
      if (angled) start++;
      end = start;
    }
    const wrapped = markdown ? !angled : text[start - 1] === '(';
    let depth = 0;
    let contentEnd = end;
    for (; end < text.length; end++) {
      const char = text[end] as string;
      if (/[\s<>"`]/u.test(char)) break;
      // Only the closing parenthesis of the surrounding prose or Markdown
      // ends the link. Parentheses and apostrophes are legal URI characters.
      if (wrapped && char === '\\' && /[()\\]/.test(text[end + 1] ?? '')) {
        end++;
        contentEnd = end + 1;
        continue;
      }
      if (char === ')' && wrapped && depth === 0) break;
      if (char === '(') depth++;
      if (char === ')' && depth > 0) {
        depth--;
        contentEnd = end + 1;
      } else if (!URL_PUNCTUATION.includes(char)) contentEnd = end + 1;
    }
    const url = text.slice(start, contentEnd);
    if (urlPrefix.test(url)) out.add(url);
    if (markdown) {
      // A title describes the destination and may itself mention another profile.
      end = linkEnd(angled && text[end] === '>' ? end + 1 : end) ?? end;
    }
    starts.lastIndex = end;
  }
  return [...out];
}

/**
 * Sites where one host holds many people's pages. A bare root, or a path
 * that is not somebody's page, on one of these names nobody: two people who
 * both list `facebook.com` or `medium.com` in a website field share a habit.
 *
 * This includes hosting where a person's page is a *subdomain*
 * (`jane.github.io` is Jane's; `github.io` is nobody's), link-in-bio,
 * scheduling and funding roots, and media platforms. A path under one of
 * them is still read as a page somebody has, as on facebook.com.
 */
const MULTI_USER_HOSTS: ReadonlySet<string> = new Set([
  // Social and developer platforms.
  'behance.net',
  'bitbucket.org',
  'bsky.app',
  'codepen.io',
  'dev.to',
  'discord.com',
  'dribbble.com',
  'facebook.com',
  'flickr.com',
  'gitlab.com',
  'google.com',
  'hashnode.com',
  'huggingface.co',
  'instagram.com',
  'kaggle.com',
  'keybase.io',
  'mastodon.social',
  'medium.com',
  'npmjs.com',
  'producthunt.com',
  'pypi.org',
  'reddit.com',
  'stackoverflow.com',
  'substack.com',
  't.me',
  'threads.net',
  'tiktok.com',
  'twitch.tv',
  'unsplash.com',
  'wellfound.com',
  // Hosting where a person's site is a subdomain: the root is the platform.
  'blogspot.com',
  'carrd.co',
  'firebaseapp.com',
  'fly.dev',
  'ghost.io',
  'github.io',
  'gitlab.io',
  'glitch.me',
  'hashnode.dev',
  'herokuapp.com',
  'neocities.org',
  'netlify.app',
  'notion.site',
  'onrender.com',
  'pages.dev',
  'replit.app',
  'sites.google.com',
  'squarespace.com',
  'tumblr.com',
  'vercel.app',
  'web.app',
  'webflow.io',
  'weebly.com',
  'wixsite.com',
  'wordpress.com',
  // Link-in-bio, scheduling and funding.
  'about.me',
  'beacons.ai',
  'bio.link',
  'buymeacoffee.com',
  'cal.com',
  'calendly.com',
  'gumroad.com',
  'ko-fi.com',
  'liberapay.com',
  'linktr.ee',
  'lnk.bio',
  'opencollective.com',
  'patreon.com',
  'savvycal.com',
  // Media.
  'open.spotify.com',
  'soundcloud.com',
]);

/**
 * Hosts on which no page names one person:
 * documents and forms (a Notion wiki, a Google Form), meetings and events, chat
 * invites, and sites whose member pages carry the member in the query string,
 * which the canonical form drops (`news.ycombinator.com/user?id=jane` is
 * `news.ycombinator.com/user` for everybody). Subdomains count:
 * `acme.slack.com` is a workspace, `acme.typeform.com` a form.
 */
const NOBODY_HOSTS: readonly string[] = [
  'chat.whatsapp.com',
  'discord.gg',
  'docs.google.com',
  'drive.google.com',
  'eventbrite.com',
  'forms.gle',
  'forms.office.com',
  'lu.ma',
  'luma.com',
  'meet.google.com',
  'news.ycombinator.com',
  'notion.so',
  'slack.com',
  'typeform.com',
  'zoom.us',
];

/** First path segments that are a site's own pages rather than a person's. */
const GENERIC_PATHS: ReadonlySet<string> = new Set([
  'about',
  'account',
  'dashboard',
  'explore',
  'feed',
  'groups',
  'help',
  'home',
  'index.html',
  'login',
  'logout',
  'messages',
  'notifications',
  'pages',
  'people',
  'profile',
  'profile.php',
  'register',
  'search',
  'settings',
  'signup',
  'watch',
]);

// YouTube also has old, single-segment vanity channel URLs. Its own player,
// listing and redirect endpoints may look like those URLs once queries are removed.
const YOUTUBE_SHARED_PATHS: ReadonlySet<string> = new Set([
  'account_advanced',
  'attribution_link',
  'browse',
  'channel_switcher',
  'clip',
  'embed',
  'feeds',
  'gaming',
  'get_video_info',
  'handle',
  'hashtag',
  'live',
  'live_chat',
  'live_chat_replay',
  'oembed',
  'playlist',
  'premium',
  'redirect',
  'results',
  'shorts',
  'signin',
  'subscribe_widget',
  'subscription_center',
  'trending',
  'upload',
  'v',
  'videos_popup',
  'watch_popup',
  'watch_videos',
]);

// /@handle/live opens a particular broadcast. Only the channel homepage and
// its own listings can identify the channel.
const YOUTUBE_PROFILE_TABS: ReadonlySet<string> = new Set([
  'about',
  'channels',
  'community',
  'courses',
  'featured',
  'membership',
  'playlists',
  'podcasts',
  'posts',
  'releases',
  'search',
  'shorts',
  'store',
  'streams',
  'videos',
]);

// A Vimeo profile is /user123 or an alphanumeric vanity name. The same host
// serves videos at /123456, custom video links at /<creator>/<video-name>,
// and collections under reserved names such as /channels and /showcase.
const VIMEO_SHARED_PATHS: ReadonlySet<string> = new Set([
  'album',
  'blog',
  'categories',
  'channels',
  'create',
  'features',
  'library',
  'manage',
  'ondemand',
  'pricing',
  'review',
  'showcase',
  'upload',
  'upgrade',
  'watchlater',
]);
const VIMEO_PROFILE_TABS: ReadonlySet<string> = new Set([
  'appearances',
  'followers',
  'following',
  'likes',
  'videos',
]);

/**
 * First path segments that are an organisation's pages on *any* host:
 * `acme.com/careers` or `acme.com/events` is where a company sends everybody,
 * so two people listing it say where they work or what they attended, not
 * who they are.
 */
const ORGANISATION_PATHS: ReadonlySet<string> = new Set([
  'careers',
  'community',
  'contact',
  'event',
  'events',
  'form',
  'forms',
  'forum',
  'forums',
  'invite',
  'invites',
  'jobs',
  'join',
  'meetup',
  'meetups',
  'newsletter',
  'register',
  'sign-up',
  'signup',
  'survey',
  'tickets',
  'webinar',
  'webinars',
]);

/** Loopback, private-network and IP-literal hosts: a development server is nobody's profile. */
function isLocalOrAddressHost(host: string): boolean {
  if (host === 'localhost' || /\.(?:localhost|local|internal|test|invalid|lan)$/.test(host)) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  return host.startsWith('[') || host.includes(':');
}

/**
 * Whether a `url` key (or an `xref` ref) can name one person: a platform
 * profile ref, a personal site, or a page under a person's name on a
 * multi-user site. False for the root or a generic page of a multi-user site,
 * for the `site:` fallback of a platform that has its own profile refs, for
 * the reserved example domains, for loopback and IP hosts, for any page of a
 * document, event, meeting or invite host, for invite links (`discord.com/
 * invite/…`, `t.me/+…`, `t.me/joinchat/…`), for a Meetup group (only
 * `meetup.com/members/<id>` is a person) and for an organisation's own pages
 * (`/careers`, `/events`, `/join`…) on any host. `sharedUrlSignal` gives a
 * URL that names nobody no weight at all.
 */
export function urlKeyNamesSomeone(key: string, source: 'shared' | 'self' = 'shared'): boolean {
  if (!key.startsWith('site:')) return true;
  const rest = key.slice('site:'.length);
  const slash = rest.indexOf('/');
  const host = (slash === -1 ? rest : rest.slice(0, slash)).replace(/^(?:www|m|mobile)\./, '');
  const path = slash === -1 ? '' : rest.slice(slash + 1);
  const [head = '', second, third, fourth] = path.split('/', 4);
  // Historical site keys keep the source's spelling. Compare unreserved URI
  // characters as literals so an escaped generic page cannot anchor a merge.
  const first = head
    .replace(/%[0-9a-f]{2}/gi, (encoded) => {
      const char = String.fromCharCode(Number.parseInt(encoded.slice(1), 16));
      return /[a-z0-9._~-]/i.test(char) ? char : encoded;
    })
    .toLowerCase();
  if (
    /(?:^|\.)(?:youtu\.be|youtube-nocookie\.com|youtube\.googleapis\.com|vimeocdn\.com|vimeopro\.com)$/.test(
      host,
    )
  )
    return false;
  if (host === 'vimeo.com' || host.endsWith('.vimeo.com')) {
    return (
      host === 'vimeo.com' &&
      /^[a-z0-9]+$/.test(first) &&
      !/^\d+$/.test(first) &&
      !GENERIC_PATHS.has(first) &&
      !ORGANISATION_PATHS.has(first) &&
      !VIMEO_SHARED_PATHS.has(first) &&
      (second === undefined || (third === undefined && VIMEO_PROFILE_TABS.has(second)))
    );
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    if (host !== 'youtube.com' && host !== 'music.youtube.com') return false;
    if (first === 'channel' || first === 'user' || first === 'c')
      return (
        !!second &&
        (third === undefined || (fourth === undefined && YOUTUBE_PROFILE_TABS.has(third)))
      );
    if (first.startsWith('@'))
      return (
        first.length > 1 &&
        (second === undefined || (third === undefined && YOUTUBE_PROFILE_TABS.has(second)))
      );
    return (
      host === 'youtube.com' &&
      first.length > 0 &&
      second === undefined &&
      !GENERIC_PATHS.has(first) &&
      !ORGANISATION_PATHS.has(first) &&
      !YOUTUBE_SHARED_PATHS.has(first)
    );
  }
  // Both routes carry the account ID in the query. Reject stored keys that
  // omit it, just as urlKey refuses these URLs when creating keys.
  if (host === 'news.ycombinator.com' && first === 'user') return false;
  if ((host === 'facebook.com' || host.endsWith('.facebook.com')) && first === 'profile.php')
    return false;
  // Connectors can explicitly state an account's own page on a shared host,
  // e.g. a Slack workspace member URL.
  if (source === 'self') return true;
  if (/(?:^|\.)example\.(?:com|org|net)$/.test(host)) return false;
  if (isLocalOrAddressHost(host)) return false;
  if (PLATFORM_ROOTS.has(host) || host.endsWith('.linkedin.com')) return false;
  if (NOBODY_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return false;
  if (ORGANISATION_PATHS.has(first)) return false;
  if (host === 'meetup.com') return first === 'members' && !!second;
  if (host === 'discord.com' && (first === 'invite' || first === 'channels')) return false;
  if (host === 't.me' && (first.startsWith('+') || first === 'joinchat')) return false;
  if (!MULTI_USER_HOSTS.has(host)) return true;
  return first.length > 0 && !GENERIC_PATHS.has(first);
}

/**
 * The most identities that may hold a URL key and still have it be the reason
 * a pair auto-links, when the URL itself makes a lower bound than the scorer's
 * `sharedUrlAnchorMaxHolders`. A `t.me/<name>` is a person's username or a
 * group's, and the URL cannot say which: held by
 * at most two identities (one person's accounts in two places) it may anchor;
 * held by more it is a group, and it keeps its scaled weight without being a
 * reason to link. `undefined` when the URL sets no bound of its own.
 */
export function urlKeyAnchorMaxHolders(key: string): number | undefined {
  if (key.startsWith('site:t.me/')) return 2;
  return undefined;
}

/**
 * Whether a `url` key is a page on one of these email domains' sites: its host
 * is the domain or a parent of it (`acme.com` for `jane@eng.acme.com`). Two
 * colleagues who both list their employer's site share an employer, not a
 * page. `domains` are the identities' own non-freemail email domains; a
 * non-`site:` key (a GitHub, Twitter or LinkedIn profile) is never one.
 */
export function urlKeyOnDomains(key: string, domains: ReadonlySet<string>): boolean {
  if (!key.startsWith('site:') || domains.size === 0) return false;
  const rest = key.slice('site:'.length);
  const slash = rest.indexOf('/');
  const host = (slash === -1 ? rest : rest.slice(0, slash)).replace(/^(?:www|m|mobile)\./, '');
  if (host.length === 0) return false;
  for (const d of domains) if (d === host || d.endsWith(`.${host}`)) return true;
  return false;
}
