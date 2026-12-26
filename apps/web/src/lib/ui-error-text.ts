/**
 * Server refusals in the words of the screen the person is looking at.
 *
 * The API writes its error messages and hints for whoever called it: a REST
 * caller is told which route to send (`PATCH /v1/connections/{id}`), a terminal
 * which command to run. Agents and scripts depend on that wording, so it stays
 * on the server; the browser is the one caller that cannot act on it. This
 * rewrites the refusals that come with a known screen action (a Slack
 * connection that cannot post, a direct message to someone outside the team)
 * and drops REST or CLI instructions from everything else, keeping what went
 * wrong.
 */

const NETWORK = /failed to fetch|fetch failed|networkerror|load failed/i;
export const UI_NETWORK_ERROR = "Couldn't reach Datum. Check your connection and try again.";

export function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError && NETWORK.test(error.message);
}

const KEEP_RULE_OFF = 'Until then, keep the rule switched off when you save it.';

/** A sentence that only makes sense to a REST client or at a terminal. */
const API_ONLY =
  /\b(?:GET|POST|PATCH|PUT|DELETE) \/|openapi\.json|`ocmgr\b|\bocmgr [a-z-]+ [a-z-]+|\bCLI:|(?:^|[\s(`])--[a-z][a-z-]+|\benabled: false\b|credentials\.token|\{id\}/;

function sentences(text: string): string[] {
  return text
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z`(])/)
    .filter((s) => s.length > 0);
}

function withoutApiSentences(text: string): string[] {
  return sentences(text).filter((s) => !API_ONLY.test(s));
}

/** Known refusals with a screen action, matched on the server's wording. */
function knownRefusal(text: string): string | undefined {
  if (/^connection \S+ is not in this workspace\.?$/i.test(text.trim()))
    return 'This connection is no longer available in this workspace. Choose another connection in Sources.';
  const scope = /cannot post to Slack: (.+?)\. Add the `([^`]+)` bot scope/s.exec(text);
  if (scope) {
    const detail = scope[1]?.replace(/^the token holds /, 'its token holds ');
    return (
      `This Slack connection can't post yet: ${detail}. ` +
      `In your Slack app, add the ${scope[2]} bot scope under OAuth & Permissions and reinstall the app. ` +
      'Then open the connection in Sources, choose Reconnect Slack or Replace token, and verify it. ' +
      KEEP_RULE_OFF
    );
  }
  if (/has no Slack bot token stored/.test(text))
    return (
      'This Slack connection has no bot token yet, so a rule cannot post through it. ' +
      'Open the connection in Sources and choose Reconnect Slack, or Replace token to paste its xoxb- bot token, then verify it. ' +
      KEEP_RULE_OFF
    );
  if (/cannot be a routing destination: (?:a Slack export|it is a Slack \*export\*)/.test(text))
    return (
      'A Slack export is a ZIP file and cannot post messages. ' +
      'Connect the Slack app from Sources and point the rule at that connection instead.'
    );
  const kind = /cannot be a routing destination: it is an? ([\w:-]+) connection/.exec(text);
  if (kind)
    return `This is a ${kind[1]} connection. Choose Slack or Microsoft Teams to post routing cards.`;
  const user = /^Slack user (\S+) is not on your team\b/.exec(text);
  if (user)
    return (
      `This Slack account isn't on your team, and a rule only direct-messages your own staff, never the community. ` +
      'Add your team’s email domain under Settings → Workspace, or give them the team tag on their member page. ' +
      'To tell the community about something, post to a channel instead.'
    );
  const unknown = /^Slack user (\S+) is not anybody this workspace has ingested\b/.exec(text);
  if (unknown)
    return (
      `Datum hasn't synced this Slack account yet, so it can't tell whether they are on your team. ` +
      'Open the Slack connection in Sources and run an import to refresh its member list, then pick them again.'
    );
  return undefined;
}

/** What a mistyped or cut-off link says instead of "Invalid UUID". */
export const NOT_AN_ID = 'That link isn’t complete. Check the address and open it again.';

/** "the same value already exists in tags (tags_live_name)" is a table, not an answer. */
function plainConflict(text: string): string | undefined {
  const conflict =
    /^(?:the same value|(\w+) "(.*)") already exists(?: in \w+)?(?: \((\w+)\))?\.?$/s.exec(text);
  if (!conflict) return undefined;
  const [, column = '', value, constraint = ''] = conflict;
  if (/name|label|slug|custom_fields/.test(column || constraint))
    return `${value ? `“${value}”` : 'That name'} is already in use. Choose another.`;
  return 'That already exists.';
}

/** "display_name" and "displayName" as "Display name". */
function fieldName(path: string): string {
  const words = path
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .toLowerCase()
    .replace(/\burl\b/g, 'URL')
    .replace(/\bid\b/g, 'ID');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * "invalid input: url: Invalid URL" names the request's field for a script.
 * On a screen the field is a box somebody just filled in. A path into a list
 * or a saved filter is left as it is: the filter builder reads it to mark the
 * row it is about.
 */
export function plainInput(text: string): string {
  const conflict = plainConflict(text);
  if (conflict !== undefined) return conflict;
  const problems = /^invalid input: (.+)$/s.exec(text)?.[1]?.split('; ');
  const parts = problems?.map((problem) => /^([A-Za-z_]+|\(root\)): (.+)$/s.exec(problem));
  if (!parts?.every((part) => part !== null)) return text;
  return parts
    .map(([, path = '', message = '']) => {
      if (path === '(root)') return `${message.replace(/[.!?]+$/, '')}.`;
      if (path === 'id' && message === 'Invalid UUID') return NOT_AN_ID;
      if (message === 'Invalid URL')
        return `${fieldName(path)}: enter the full address, starting with https://.`;
      return `${fieldName(path)}: ${message.replace(/[.!?]+$/, '')}.`;
    })
    .join(' ');
}

/** A server message (or a test's `reason`) as the browser should show it. */
export function uiErrorText(text: string): string {
  const known = knownRefusal(text);
  if (known !== undefined) return known;
  const kept = withoutApiSentences(text);
  // Never empty: what went wrong is worth more than nothing.
  if (kept.length === 0) return sentences(text)[0] ?? text;
  return kept.join(' ');
}

/** A server hint for the browser, or nothing when it was only REST or CLI steps. */
export function uiHint(hint: string | undefined): string | undefined {
  if (hint === undefined) return undefined;
  const known = knownRefusal(hint);
  if (known !== undefined) return known;
  const kept = withoutApiSentences(hint);
  return kept.length === 0 ? undefined : kept.join(' ');
}

/** The text a toast or an inline error shows for a failed request. */
export function uiErrorMessage(err: unknown, fallback = 'That did not go through.'): string {
  if (isNetworkError(err)) return UI_NETWORK_ERROR;
  return err instanceof Error ? uiErrorText(err.message) : fallback;
}
