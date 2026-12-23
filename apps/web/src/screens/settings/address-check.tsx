import { FactList, FactRow } from '../../ui/Facts.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { ResultDot } from '../../ui/StatusDot.js';
import { message } from './shared.js';

/**
 * What Datum read from an address somebody typed: an identity provider's
 * issuer or a gateway client's keys. The keys it found are the ones it pins.
 */
export function AddressCheck({
  title,
  checking,
  keysUrl,
  error,
  onRetry,
}: {
  title: string;
  /** Said while the address is being read: "Checking issuer…" */
  checking: string;
  /** Undefined until the address has answered. */
  keysUrl: string | null | undefined;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-labelledby="address-check-heading">
      <h3 id="address-check-heading" className="text-fine font-medium text-muted">
        {title}
      </h3>
      {error ? (
        <ErrorLine onRetry={onRetry}>{message(error)}</ErrorLine>
      ) : keysUrl !== undefined ? (
        <FactList className="rounded-panel bg-panel p-4">
          <FactRow label="Signing keys">
            <span className="font-mono text-fine">{keysUrl}</span> · pinned
          </FactRow>
          <FactRow label="Check">
            <ResultDot tone="healthy">Public, reachable</ResultDot>
          </FactRow>
        </FactList>
      ) : (
        <p role="status" className="text-fine text-muted">
          {checking}
        </p>
      )}
    </section>
  );
}
