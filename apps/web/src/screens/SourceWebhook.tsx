import type { MutationState } from '@tanstack/react-query';
import { useState } from 'react';
import type { Connection, Json200 } from '../api/client.js';
import { CopyButton } from '../ui/Copy.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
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
            setRevealed(false);
            onPrepare();
          }}
        >
          {pending ? 'Preparing webhook…' : result ? 'Refresh webhook URL' : 'Webhook URL'}
        </Control>
      </div>
      {state?.status === 'error' && (
        <ErrorLine>
          Could not prepare the webhook URL. Try again or ask your operator to check the connection.
        </ErrorLine>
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
              <Field label="Webhook URL">
                <TextInput
                  aria-label={`Webhook URL for ${connection.name}`}
                  readOnly
                  mono
                  /*
                   * The masked string is a different value, not a CSS trick: a
                   * `type="password"` field still carries the secret in the
                   * DOM, which is where a screen-share, a screenshot tool and
                   * an extension all read from.
                   */
                  value={secret && !revealed ? maskWebhookUrl(result.url) : result.url}
                  className="w-full"
                  onFocus={(event) => event.currentTarget.select()}
                />
              </Field>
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
                <CopyButton
                  value={result.url}
                  label={`Copy webhook URL for ${connection.name}`}
                  failed={
                    secret && !revealed
                      ? 'Could not copy. Reveal the URL and copy it by hand.'
                      : undefined
                  }
                >
                  Copy URL
                </CopyButton>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
