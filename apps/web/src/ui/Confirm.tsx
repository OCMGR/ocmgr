/**
 * Confirmation for actions that cannot be undone by clicking again, such as
 * removing a workspace member or revoking a key. A neighbouring action can
 * be pressed by muscle memory, so name the subject and the consequence,
 * with Cancel first and the action second, as in `BulkConfirm`.
 */
import type { ReactNode } from 'react';
import { Overlay } from './Overlay.js';
import { Control } from './primitives.js';

export function Confirm({
  title,
  action,
  busy = false,
  onClose,
  onConfirm,
  children,
}: {
  /** The question, naming what is about to happen to which thing. */
  title: string;
  /** The verb on the button that does it. */
  action: string;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  return (
    <Overlay title={title} onClose={onClose} width="max-w-[480px]">
      <p className="text-base leading-5 text-muted">{children}</p>
      <div className="flex justify-end gap-2">
        <Control variant="ghost" onClick={onClose}>
          Cancel
        </Control>
        <Control variant="solid" disabled={busy} onClick={onConfirm}>
          {busy ? `${action}…` : action}
        </Control>
      </div>
    </Overlay>
  );
}
