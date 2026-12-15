import type { MutationState } from '@tanstack/react-query';
import { useState } from 'react';
import type { Connection, Json200 } from '../api/client.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

/** Detect a secret-bearing URL when the server response omits urlContainsSecret. */
export function webhookUrlCarriesSecret(url: string, kind?: string): boolean {
  try {
    const parts = new URL(url, 'https://ocmgr.invalid').pathname.split('/').filter(Boolean);
    return kind === 'circle' || (parts[0] === 'webhooks' && parts.length > 3);
  } catch {
    return false;
  }
}

/** Everything up to the secret, then dots. The secret never reaches the DOM. */
export function maskWebhookUrl(url: string): string {
  const cut = url.lastIndexOf('/');
  return cut === -1 ? '••••••••••••' : `${url.slice(0, cut + 1)}••••••••••••`;
}

export type PreparedWebhook = Json200<'prepare_connection_webhook'>;

/** Displays the caller's most recent preparation for this connection. */
export function SourceWebhook({
  connection,
  state,
  onPrepare,
}: {
  connection: Pick<Connection, 'kind' | 'name'>;
  state: Pick<MutationState<PreparedWebhook, Error, string>, 'status' | 'data'> | undefined;
  onPrepare: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const result = state?.status === 'success' ? state.data : undefined;
  const pending = state?.status === 'pending';
  const secret =
    result?.url !== undefined &&
    result.url !== null &&
    (result.urlContainsSecret ?? webhookUrlCarriesSecret(result.url, connection.kind));
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {/* Navigating away while the secret is on screen is a navigation that
          loses something, the same way the minted-key panel's is. */}
      <SettingsLeaveGuard dirty={false} revealed={secret && revealed} />
      <div>
        <Control
          disabled={pending}
          onClick={() => {
            setCopied(false);
            setCopyError(false);
            setRevealed(false);
            onPrepare();
          }}
        >
          {pending ? 'Preparing webhook…' : result ? 'Refresh webhook URL' : 'Webhook URL'}
        </Control>
      </div>
      {state?.status === 'error' && (
        <p role="alert" className="text-fine text-muted">
          Could not prepare the webhook URL. Try again or ask your operator to check the connection.
        </p>
      )}
      {result && (
        <div className="flex min-w-0 flex-col gap-2 rounded-panel border border-rule p-3">
          <p
            role={result.status === 'unavailable' ? 'alert' : 'status'}
            className="text-fine text-muted"
          >
            {result.hint}
          </p>
          {result.url && (
            <>
              {secret && (
                <p role="status" className="text-fine text-ink">
                  Treat this URL as a credential; keep it private.
                </p>
              )}
              <label className="flex min-w-0 flex-col gap-1 text-fine text-muted">
                Webhook URL
                <input
                  aria-label={`Webhook URL for ${connection.name}`}
                  readOnly
                  /*
                   * The masked string is a different value, not a CSS trick: a
                   * `type="password"` field still carries the secret in the
                   * DOM, which is where a screen-share, a screenshot tool and
                   * an extension all read from.
                   */
                  value={secret && !revealed ? maskWebhookUrl(result.url) : result.url}
                  className="w-full min-w-0 rounded border border-rule bg-ground p-2 font-mono text-fine text-ink"
                  onFocus={(event) => event.currentTarget.select()}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                {secret && (
                  <Control
                    onClick={() => setRevealed(!revealed)}
                    aria-label={
                      revealed
                        ? `Hide webhook URL for ${connection.name}`
                        : `Reveal webhook URL for ${connection.name}`
                    }
                  >
                    {revealed ? 'Hide' : 'Reveal'}
                  </Control>
                )}
                {/* Copy works while it is still hidden: the clipboard is the
                    reason to ask for the URL, and showing it is not. */}
                <Control
                  aria-label={
                    copied
                      ? `Copied webhook URL for ${connection.name}`
                      : `Copy webhook URL for ${connection.name}`
                  }
                  onClick={async () => {
                    try {
                      if (!result.url) return;
                      await navigator.clipboard.writeText(result.url);
                      setCopied(true);
                      setCopyError(false);
                    } catch {
                      setCopyError(true);
                    }
                  }}
                >
                  {copied ? 'Copied' : 'Copy URL'}
                </Control>
              </div>
              {copyError && (
                <p role="status" className="text-fine text-muted">
                  {secret
                    ? 'Reveal the URL above and copy it manually.'
                    : 'Select the URL above and copy it manually.'}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
