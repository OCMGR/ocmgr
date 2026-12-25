/**
 * Who opened a tracked link (ADR 0046): passive classification from the
 * `User-Agent` alone, as data.
 *
 * The redirect never shows an interstitial or a challenge, because that would
 * break the link for people, so this is the whole of the defence and it is
 * honest about its limit: an email scanner running a real browser from a
 * residential range will sometimes count as a click. Every row is still
 * stored with its class; counts and the resolver read only `browser` and
 * `unknown` rows that are not `suspect`.
 *
 * Order matters and is the order of the lists below: a scanner is checked
 * before a preview, and a preview before a crawler, because most unfurlers
 * name themselves `…bot` and several scanners and unfurlers carry a full
 * browser string beside their own token (BingPreview, iMessage's
 * `facebookexternalhit`, Teams' `MicrosoftPreview`).
 */

export type LinkUaClass = 'browser' | 'bot' | 'preview' | 'scanner' | 'unknown';

export interface UserAgentRule {
  /** Matched against the whole `User-Agent`, case-insensitively. */
  pattern: RegExp;
  /** Who it is, for the fixture test and for a reader of this list. */
  name: string;
}

/**
 * Email security link-checkers, by the tokens their vendors document or their
 * fetches carry. Most of them also send a browser string, which is why this
 * list runs first.
 */
export const SCANNER_AGENTS: readonly UserAgentRule[] = [
  { pattern: /BingPreview/i, name: 'Microsoft Safe Links / Outlook (BingPreview)' },
  { pattern: /SafeLinks/i, name: 'Microsoft Defender Safe Links' },
  { pattern: /Microsoft Office Existence Discovery/i, name: 'Microsoft Office link check' },
  { pattern: /\bms-office\b|MSOffice \d/i, name: 'Microsoft Office link check' },
  { pattern: /Proofpoint|urldefense/i, name: 'Proofpoint URL Defense' },
  { pattern: /Mimecast/i, name: 'Mimecast URL Protect' },
  { pattern: /Barracuda/i, name: 'Barracuda Link Protection' },
  { pattern: /Trend ?Micro/i, name: 'Trend Micro' },
  { pattern: /Symantec|Broadcom/i, name: 'Symantec Email Security' },
  { pattern: /Forcepoint/i, name: 'Forcepoint' },
  { pattern: /Sophos/i, name: 'Sophos' },
  { pattern: /FireEye|Trellix/i, name: 'Trellix (FireEye)' },
  { pattern: /Zscaler/i, name: 'Zscaler' },
  { pattern: /Cisco ?(Secure|Email|IronPort)/i, name: 'Cisco Secure Email' },
  { pattern: /SpamTitan|Hornet ?Security|Libraesva/i, name: 'mail gateway' },
];

/** Unfurlers and chat clients: the request that draws a card under a pasted link. */
export const PREVIEW_AGENTS: readonly UserAgentRule[] = [
  { pattern: /Slackbot|Slack-ImgProxy/i, name: 'Slack' },
  { pattern: /Discordbot/i, name: 'Discord' },
  { pattern: /Twitterbot/i, name: 'X (Twitter)' },
  { pattern: /facebookexternalhit|Facebot/i, name: 'Facebook, Messenger, iMessage' },
  { pattern: /LinkedInBot/i, name: 'LinkedIn' },
  { pattern: /TelegramBot/i, name: 'Telegram' },
  { pattern: /WhatsApp/i, name: 'WhatsApp' },
  { pattern: /Iframely/i, name: 'Iframely (Notion, Atlassian, Medium)' },
  { pattern: /Embedly/i, name: 'Embedly' },
  { pattern: /redditbot/i, name: 'Reddit' },
  { pattern: /SkypeUriPreview|MicrosoftPreview/i, name: 'Microsoft Teams, Skype' },
  { pattern: /Mastodon/i, name: 'Mastodon' },
  { pattern: /Bluesky Cardyb/i, name: 'Bluesky' },
  { pattern: /Mattermost/i, name: 'Mattermost' },
  { pattern: /Rocket\.Chat/i, name: 'Rocket.Chat' },
  { pattern: /Zulip/i, name: 'Zulip' },
  { pattern: /Google-PageRenderer|Google Chat|GoogleDocs/i, name: 'Google Chat, Docs' },
  { pattern: /vkShare/i, name: 'VK' },
  { pattern: /Viber/i, name: 'Viber' },
  // Not a bare `Snapchat/…` or `Line/…`: those are people in the apps' own browsers.
  { pattern: /SnapchatAds|Snap URL Preview/i, name: 'Snapchat' },
  { pattern: /Pinterestbot/i, name: 'Pinterest' },
  { pattern: /Line-poker/i, name: 'LINE' },
  { pattern: /Applebot/i, name: 'Apple (Spotlight, Siri suggestions)' },
];

/** Crawlers, headless browsers and HTTP libraries. */
export const BOT_AGENTS: readonly UserAgentRule[] = [
  { pattern: /Googlebot|AdsBot-Google|Mediapartners-Google|APIs-Google/i, name: 'Google' },
  { pattern: /bingbot|msnbot/i, name: 'Bing' },
  { pattern: /HeadlessChrome|PhantomJS|Puppeteer|Playwright|Selenium/i, name: 'headless browser' },
  {
    pattern:
      /^(curl|Wget|python-requests|python-urllib|Python\/|aiohttp|httpx|Go-http-client|Java\/|okhttp|libwww-perl|axios|node-fetch|undici|Apache-HttpClient|Ruby|PostmanRuntime|insomnia)/i,
    name: 'HTTP library',
  },
  { pattern: /GPTBot|ChatGPT-User|OAI-SearchBot|ClaudeBot|Claude-User|anthropic-ai/i, name: 'AI' },
  { pattern: /CCBot|PerplexityBot|Bytespider|meta-externalagent|Amazonbot/i, name: 'AI crawler' },
  { pattern: /Baiduspider|YandexBot|DuckDuckBot|Sogou|Exabot|SeznamBot/i, name: 'search engine' },
  { pattern: /AhrefsBot|SemrushBot|MJ12bot|DotBot|PetalBot|BLEXBot|DataForSeoBot/i, name: 'SEO' },
  /*
   * The generic tokens: a word `bot`, a `…bot/1.0` product, a crawler, or a
   * `+https://…` contact URL, which only automated agents carry. Not a bare
   * `bot` substring, which would catch a phone model (`CUBOT P50`).
   */
  {
    pattern: /\bbot\b|[a-z]bot\/\d|crawl|spider|slurp|scraper|\+https?:\/\//i,
    name: 'generic',
  },
];

/**
 * How much of a `User-Agent` is read. The header is a stranger's and arrives
 * before any limiter; no real browser string comes near this, and every test
 * below runs on at most this many characters.
 */
export const USER_AGENT_CAP = 512;

const BROWSER_PREFIX = 'Mozilla/5.0 (';
const BROWSER_TOKEN = /(?:Chrome|CriOS|Safari|Firefox|FxiOS|Edg|OPR)\//;

/**
 * `Mozilla/5.0 (<something>)` followed by a browser's product token. Read in two
 * linear steps: a single pattern for this shape backtracks quadratically on a
 * run of closing parentheses.
 */
function browserShaped(ua: string): boolean {
  if (!ua.startsWith(BROWSER_PREFIX)) return false;
  const close = ua.indexOf(')', BROWSER_PREFIX.length + 1);
  return close !== -1 && BROWSER_TOKEN.test(ua.slice(close + 1));
}

/**
 * Classify one request. `HEAD` is always a preview: no person issues one, and
 * link checkers and unfurlers that only want the status do.
 */
export function classifyUserAgent(
  userAgent: string | null | undefined,
  method = 'GET',
): LinkUaClass {
  if (method.toUpperCase() === 'HEAD') return 'preview';
  const ua = (userAgent ?? '').slice(0, USER_AGENT_CAP).trim();
  if (ua === '') return 'unknown';
  if (SCANNER_AGENTS.some((rule) => rule.pattern.test(ua))) return 'scanner';
  if (PREVIEW_AGENTS.some((rule) => rule.pattern.test(ua))) return 'preview';
  if (BOT_AGENTS.some((rule) => rule.pattern.test(ua))) return 'bot';
  return browserShaped(ua) ? 'browser' : 'unknown';
}

/**
 * A browser string a server farm sends more often than a person does: a
 * desktop Linux build that is not Android or ChromeOS. It decides nothing on
 * its own; the redirect uses it, with a missing `Accept-Language`, only for a
 * personal click that lands within seconds of its batch's first click
 * (`suspect: 'scanner_burst'`).
 */
export function datacenterShapedUserAgent(userAgent: string | null | undefined): boolean {
  const ua = (userAgent ?? '').slice(0, USER_AGENT_CAP);
  return /X11; Linux x86_64/.test(ua) && !/Android|CrOS/.test(ua);
}

/** Classes a count or the resolver may read: everything else is kept and excluded. */
export const COUNTED_UA_CLASSES: readonly LinkUaClass[] = ['browser', 'unknown'];
