import { type ReactNode, useState } from 'react';
import { docsUrl } from '../../lib/docs.js';
import { Checkbox } from '../../ui/Checkbox.js';
import { Field, inputClass } from '../../ui/Field.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { useConfirmation } from './use-confirmation.js';

export type Confirmation =
  | { kind: 'undo'; linkId: string; label: string }
  | { kind: 'split'; identityId: string; label: string };

/**
 * The one dialog both writes share.
 *
 * It asks for a reason rather than for confirmation. "Are you sure?" produces a
 * click; "why?" produces a sentence that the next person to read the audit row
 * can use — and the pause it costs is the same pause a confirmation would have
 * bought.
 */
export function ConfirmDialog({
  confirmation,
  busy,
  onClose,
  onRun,
  children,
}: {
  children?: ReactNode;
  confirmation: Confirmation;
  busy: boolean;
  onClose: () => void;
  onRun: (reason: string, neverAgain: boolean, dryRun?: boolean) => Promise<void>;
}) {
  const [dryRun, setDryRun] = useState(false);
  const { undo, reason, setReason, neverAgain, setNeverAgain, failure, setFailure } =
    useConfirmation({ confirmation });

  return (
    <Overlay
      title={undo ? 'Undo this merge' : 'Split this identity out'}
      onClose={() => {
        if (!busy) onClose();
      }}
      width="max-w-[560px]"
    >
      {children}
      <p className="font-mono text-base text-ink [overflow-wrap:anywhere]">{confirmation.label}</p>
      <Field label="Reason, stored on the audit row">
        <input
          disabled={busy}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className={inputClass}
        />
      </Field>
      {!undo && (
        <Checkbox
          disabled={busy}
          checked={neverAgain}
          onChange={(e) => setNeverAgain(e.target.checked)}
          label={
            <Tooltip
              content="Records that this account is not any of its former siblings."
              docsHref={docsUrl('members/matching')}
            >
              <span>And never propose it again</span>
            </Tooltip>
          }
        />
      )}
      {!undo && (
        <Checkbox
          checked={dryRun}
          disabled={busy}
          onChange={(e) => setDryRun(e.target.checked)}
          label="Preview without saving"
        />
      )}
      {failure !== null && <p className="text-base text-ink">{failure}</p>}
      <div className="flex items-center gap-2">
        <Control
          variant="solid"
          disabled={busy || reason.trim() === ''}
          onClick={() => {
            setFailure(null);
            onRun(reason.trim(), neverAgain, dryRun).catch((err: unknown) =>
              setFailure(err instanceof Error ? err.message : String(err)),
            );
          }}
        >
          {busy ? 'Working…' : dryRun ? 'Preview split' : undo ? 'Undo this merge' : 'Split it out'}
        </Control>
        <Control variant="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </Control>
      </div>
    </Overlay>
  );
}
