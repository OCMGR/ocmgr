import { useBlocker } from '@tanstack/react-router';
import { useEffect } from 'react';
import { Overlay } from './Overlay.js';
import { Control } from './primitives.js';

/** The question before a secret that is shown once is put away unsaved. */
export function KeepCredential({ onStay, onLeave }: { onStay: () => void; onLeave: () => void }) {
  return (
    <Overlay title="Keep your new credential" onClose={onStay} width="max-w-[480px]">
      <p className="text-base leading-5 text-muted">
        This credential is shown only once. Copy it before leaving, or leave without keeping it.
      </p>
      <div className="flex justify-end gap-2">
        <Control onClick={onStay}>Stay here</Control>
        <Control variant="accent" onClick={onLeave}>
          Leave without keeping it
        </Control>
      </div>
    </Overlay>
  );
}

/** Section links unmount their forms. Protect drafts and one-time credentials. */
export function SettingsLeaveGuard({
  dirty,
  pending = false,
  secret = false,
  revealed = false,
  onLeave,
  onBlocked,
}: {
  dirty: boolean;
  pending?: boolean;
  /** Shown once and never re-fetchable: a minted API key, a portal link. */
  secret?: boolean;
  /**
   * A *stored* credential currently on screen — the webhook URL that ends with
   * a source's secret. Unlike `secret`, it can be fetched again, so the dialog
   * says so rather than warning about a loss that is not one.
   */
  revealed?: boolean;
  /** Leaving is confirmed: drop what the parent still holds, such as a secret. */
  onLeave?: () => void;
  /** A navigation was held for an answer. */
  onBlocked?: () => void;
}) {
  const guarded = dirty || pending || secret || revealed;
  const blocker = useBlocker({
    disabled: !guarded,
    enableBeforeUnload: guarded,
    shouldBlockFn: ({ current, next }) =>
      current.pathname !== next.pathname ||
      JSON.stringify(current.search) !== JSON.stringify(next.search),
    withResolver: true,
  });

  const blocked = blocker.status === 'blocked';
  useEffect(() => {
    if (blocked) onBlocked?.();
  }, [blocked, onBlocked]);

  // Saving can finish while the dialog is open. Stay on the result so it can
  // be read; a key response must never be lost to a queued navigation.
  useEffect(() => {
    if (!guarded && blocker.status === 'blocked') blocker.reset();
  }, [guarded, blocker]);

  if (!guarded || blocker.status !== 'blocked') return null;
  const leave = () => {
    blocker.proceed();
    onLeave?.();
  };
  if (secret && !pending) return <KeepCredential onStay={blocker.reset} onLeave={leave} />;
  return (
    <Overlay
      title={pending ? 'Please wait' : revealed ? 'A credential is on screen' : 'Unsaved changes'}
      onClose={blocker.reset}
      width="max-w-[480px]"
    >
      <p className="text-base leading-5 text-muted">
        {pending
          ? 'Your request is still running. Stay here until the result is ready.'
          : revealed
            ? 'The webhook URL on screen contains this source’s secret. Copy it before leaving — or leave it, and ask for it again when you need it.'
            : 'Leaving this section will discard your changes.'}
      </p>
      <div className="flex justify-end gap-2">
        <Control onClick={blocker.reset}>Stay here</Control>
        {!pending && (
          <Control variant="accent" onClick={leave}>
            {revealed ? 'Leave' : 'Discard changes'}
          </Control>
        )}
      </div>
    </Overlay>
  );
}
