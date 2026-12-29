import type { ConnectorSetup, Verification } from '../api/sources.js';
import { webHref } from '../lib/href.js';
import { cx } from '../ui/primitives.js';
import { ResultDot } from '../ui/StatusDot.js';

// These booleans describe a chosen configuration, not whether access worked.
// Keep this explicit: an unknown false verification flag still needs attention.
const BOOLEAN_FACTS = {
  keyed: { label: 'Application key', yes: 'Configured', no: 'Optional — public API quota' },
  trustEmails: {
    label: 'Email trust',
    yes: 'Self-registered accounts trusted',
    no: 'Unverified by default',
  },
  chatIngestionEnabled: { label: 'Chat collection', yes: 'On', no: 'Off' },
};

function isBooleanFact(key: string): key is keyof typeof BOOLEAN_FACTS {
  return Object.hasOwn(BOOLEAN_FACTS, key);
}

function verificationEntry([key, value]: [string, unknown]): [string, unknown] {
  const check = CHECKS[key];
  if (key === 'timestampsNeedOffset' && check?.invert && typeof value === 'boolean')
    return [check.label, !value];
  return [key, value];
}

export function VerifyFacts({ result }: { result: Verification }) {
  const entries = Object.entries(result.details).map(verificationEntry);
  return (
    <div
      className="flex flex-col gap-3 rounded-panel border border-rule bg-panel p-3"
      role="status"
    >
      {/* The status never wraps. A message too long to sit beside it goes under it. */}
      <div className="flex flex-wrap items-start gap-x-2 gap-y-1 text-base">
        <ResultDot
          tone={result.ok ? 'healthy' : 'danger'}
          className="shrink-0 whitespace-nowrap font-semibold"
        >
          {result.ok ? 'OK' : 'Needs attention'}
        </ResultDot>
        <span className="min-w-0 flex-[1_1_200px] wrap-anywhere text-muted">{result.message}</span>
      </div>
      <dl className="flex flex-col gap-2 empty:hidden">
        {entries.map(([key, value]) => (
          <div key={key} className="flex min-w-0 items-start gap-2 text-fine">
            <span
              className={cx(
                'mt-1 size-[7px] shrink-0 rounded-[2px]',
                isBooleanFact(key)
                  ? 'bg-faint'
                  : value === true
                    ? 'bg-healthy'
                    : value === false
                      ? 'bg-danger'
                      : 'bg-faint',
              )}
            />
            <dt className="w-28 shrink-0 wrap-anywhere text-muted">
              {isBooleanFact(key)
                ? BOOLEAN_FACTS[key].label
                : key === 'chatWrite'
                  ? result.details.provider === 'teams'
                    ? 'ChannelMessage.Send'
                    : 'chat:write'
                  : key === 'imWrite'
                    ? result.details.provider === 'teams'
                      ? 'Chat.ReadWrite'
                      : 'im:write'
                    : key === 'chatAccess'
                      ? FACTS.chatAccess
                      : key}
            </dt>
            <dd className="min-w-0 break-words font-mono text-ink">
              {isBooleanFact(key) && typeof value === 'boolean'
                ? value
                  ? BOOLEAN_FACTS[key].yes
                  : BOOLEAN_FACTS[key].no
                : key === 'chatAccess'
                  ? chatAccessText(value)
                  : factText(value)}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** Only actual web addresses become links; descriptor placeholders remain readable copy. */
export function HumanSteps({ steps }: { steps: ConnectorSetup['humanSteps'] }) {
  return (
    <ol className="flex list-decimal flex-col gap-4 pl-5 text-base text-muted">
      {steps.map((step) => {
        const href = webHref(step.human_url);
        return (
          <li key={`${step.what_to_say}-${step.human_url}`}>
            <p className="whitespace-pre-wrap">{step.what_to_say}</p>
            {href ? (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="mt-1 block break-all font-mono text-fine text-accent-text"
              >
                {step.human_url}
              </a>
            ) : (
              <code className="mt-1 block break-all text-fine">{step.human_url}</code>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** One line of "what this connection can do": a capability the last check proved or refuted. */
export type CheckRow = { key: string; label: string; ok: boolean; code?: string };

/**
 * The verify keys a person can read as a capability. `code` is the provider's
 * own name for it (a Slack scope), set in mono beside the plain label, so the
 * sentence is for the reader and the scope is for whoever fixes the install.
 * `invert` is a flag whose `true` is the bad answer.
 */
const CHECKS: Record<string, { label: string; code?: string; invert?: boolean }> = {
  emailScope: { label: 'Read email addresses for matching', code: 'users:read.email' },
  chatWrite: { label: 'Post cards to channels', code: 'chat:write' },
  imWrite: { label: 'Send direct messages to your team', code: 'chat:write + im:write' },
  emailAccess: { label: 'Read email addresses for matching' },
  emailSeenOnProbe: { label: 'Saw email addresses on a sample of accounts' },
  adminApi: { label: 'Use the admin API' },
  admin: { label: 'Act as an admin' },
  staff: { label: 'Act as staff' },
  teamIdMatches: { label: 'Pinned to the workspace its token belongs to' },
  manifestStale: { label: 'App manifest is up to date', invert: true },
  webhookConfigured: { label: 'Receive signed webhooks' },
  timestampsNeedOffset: { label: 'Read the dates on threads and replies', invert: true },
  coverageVerified: { label: 'Coverage verified' },
};

const FACTS: Record<string, string> = {
  team: 'Workspace',
  botUser: 'Bot user',
  login: 'Signed in as',
  org: 'Organization',
  baseUrl: 'Base URL',
  userId: 'User id',
  auth: 'Authenticates with',
  probedUsers: 'Accounts sampled',
  humansProbed: 'People sampled',
  configuredTeamId: 'Pinned workspace',
  missingScopes: 'Missing scopes',
  missingPermissions: 'Missing permissions',
  webhookPath: 'Webhook path',
  installationId: 'Installation id',
  chatAccess: 'Chat access',
};

const CHAT_ACCESS: Record<string, string> = {
  verified: 'Verified',
  unsupported: 'Unsupported: Circle left out the room’s community or space',
  mismatch: 'Refused: the room is not in the selected space',
};

/** A Circle chat check is one status; the room ids and per-field checks beside it are not facts. */
function chatAccessText(value: unknown): string {
  const status = (value as { status?: unknown } | null)?.status;
  return typeof status === 'string' ? (CHAT_ACCESS[status] ?? readableKey(status)) : 'Unknown';
}

/** `rateLimitRemaining` → "Rate limit remaining": an unknown key still reads as words. */
export function readableKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The booleans of a verify result, plus the workspace pin, as capabilities. */
export function checkRows(
  details: Record<string, unknown>,
  { kind, paired }: { kind: string; paired: boolean },
): CheckRow[] {
  const rows: CheckRow[] = [];
  const scopes = details.scopes;
  // Slack reports its granted scopes; the reading ones are what every import needs.
  if (kind === 'slack' && Array.isArray(scopes) && scopes.length > 0)
    rows.push({
      key: 'read',
      label: 'Read members and channels',
      ok: scopes.includes('users:read') && scopes.includes('channels:read'),
      code: 'users:read',
    });
  const known = Object.keys(CHECKS).filter((key) => typeof details[key] === 'boolean');
  const other = Object.keys(details).filter(
    (key) => !(key in CHECKS) && !isBooleanFact(key) && typeof details[key] === 'boolean',
  );
  for (const key of [...known, ...other]) {
    const check = CHECKS[key];
    const code =
      kind === 'teams' && key === 'chatWrite'
        ? 'ChannelMessage.Send'
        : kind === 'teams' && key === 'imWrite'
          ? 'Chat.ReadWrite'
          : check?.code;
    const value =
      key === 'imWrite'
        ? details.imWrite === true && details.chatWrite === true
        : (details[key] as boolean);
    rows.push({
      key,
      label: check?.label ?? readableKey(key),
      ok: check?.invert ? !value : value,
      ...(code ? { code } : {}),
    });
  }
  if (typeof details.teamId === 'string')
    rows.push({
      key: 'teamId',
      label: paired ? 'Paired with the Slack export as one workspace' : 'Slack workspace',
      ok: true,
      code: details.teamId,
    });
  return rows;
}

/** Everything else the last check reported, as label and value. Empty answers are left out. */
/** A check's value in words: `{members: true, pages: 3}` reads "Members: yes, Pages: 3". */
function factText(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (value === null || value === undefined) return 'none';
  if (Array.isArray(value)) return value.length ? value.map(factText).join(', ') : 'none';
  if (typeof value === 'object')
    return Object.entries(value)
      .map(([key, inner]) => `${readableKey(key)}: ${factText(inner)}`)
      .join(', ');
  return String(value);
}

export function factRows(
  details: Record<string, unknown>,
): { key: string; label: string; value: string }[] {
  return Object.entries(details).flatMap(([key, value]) => {
    if (isBooleanFact(key) && typeof value === 'boolean')
      return [
        {
          key,
          label: BOOLEAN_FACTS[key].label,
          value: value ? BOOLEAN_FACTS[key].yes : BOOLEAN_FACTS[key].no,
        },
      ];
    if (typeof value === 'boolean' || key === 'teamId' || value === null || value === undefined)
      return [];
    if (Array.isArray(value) && value.length === 0) return [];
    if (key === 'chatAccess')
      return [{ key, label: FACTS.chatAccess as string, value: chatAccessText(value) }];
    return [{ key, label: FACTS[key] ?? readableKey(key), value: factText(value) }];
  });
}

export function VerifyChecks({ rows }: { rows: CheckRow[] }) {
  return (
    <ul className="flex flex-col rounded-panel border border-rule" aria-label="Checks">
      {rows.map((row) => (
        <li
          key={row.key}
          className="flex items-center gap-3 border-b border-rule px-4 py-3 last:border-b-0"
          data-ok={row.ok}
        >
          <span
            className={cx(
              'flex size-[18px] shrink-0 items-center justify-center rounded-full',
              row.ok ? 'bg-healthy/10 text-healthy' : 'bg-danger/10 text-danger',
            )}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path
                d={row.ok ? 'M2 5.2 4.2 7.2 8 3' : 'M3 3l4 4M7 3 3 7'}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span className="sr-only">{row.ok ? 'Yes:' : 'No:'}</span>
          </span>
          <span className="min-w-0 grow text-row text-ink">{row.label}</span>
          {row.code !== undefined && (
            <code className="shrink-0 font-mono text-fine text-muted">{row.code}</code>
          )}
        </li>
      ))}
    </ul>
  );
}
