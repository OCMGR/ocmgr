import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import { docsUrl } from '../lib/docs.js';
import { errorCopy } from '../lib/error-copy.js';
import { cx } from './primitives.js';
import { Tooltip } from './Tooltip.js';

export interface MaskedEmailProps {
  /** Include workspace, member, and (in review) account scope to reset on navigation. */
  identityKey: string;
  masked: readonly string[];
  /** Caller supplies an audited get_member fields:['emails'] read, scoped
   * to the pair's accounts in review, without using the query cache. */
  reveal: () => Promise<readonly string[]>;
  mono?: boolean;
}
export function MaskedEmail(props: MaskedEmailProps) {
  return <Addresses key={props.identityKey} {...props} />;
}
function Addresses({ masked, reveal, mono = false }: MaskedEmailProps) {
  const canWrite = useCanWrite();
  const [addresses, setAddresses] = useState<readonly string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const show = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await reveal();
      if (alive.current) setAddresses(result);
    } catch (failure) {
      if (alive.current)
        setError(
          failure instanceof ApiError && failure.code === 'FORBIDDEN'
            ? "You can't see addresses in this workspace."
            : errorCopy(failure).message,
        );
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-base text-ink">
      <span className={cx(mono && 'font-mono')}>
        {(canWrite ? (addresses ?? masked) : masked).join(', ') || '—'}
      </span>
      {addresses !== null ? (
        <button
          type="button"
          className="text-accent-text hover:underline"
          onClick={() => setAddresses(null)}
        >
          Hide
        </button>
      ) : (
        canWrite &&
        masked.length > 0 && (
          <Tooltip
            content="Reveals addresses; the reveal is logged."
            docsHref={docsUrl('members/profiles')}
          >
            <button
              type="button"
              disabled={busy}
              className="text-accent-text hover:underline disabled:opacity-45"
              onClick={() => void show()}
            >
              {busy ? 'Showing…' : 'Show'}
            </button>
          </Tooltip>
        )
      )}
      {error && (
        <span role="status" className="text-muted">
          {error}
        </span>
      )}
    </div>
  );
}
