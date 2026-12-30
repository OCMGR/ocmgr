/**
 * Confirmation for actions that cannot be undone by clicking again, such as
 * removing a workspace member or revoking a key. A neighbouring action can
 * be pressed by muscle memory, so name the subject and the consequence,
 * with Cancel first and the action second, as in `BulkConfirm`.
 */
import { type ReactNode, useId } from 'react';
import { Overlay } from './Overlay.js';
import { Control, cx } from './primitives.js';

export function Confirm({
  title,
  subject,
  action,
  busy = false,
  disabled = false,
  hold = false,
  onClose: close,
  onConfirm,
  children,
}: {
  /** The question, naming what is about to happen to which thing. */
  title: string;
  /** Identify a particular account, grant or connection above the question. */
  subject?: { icon: ReactNode; label: string; detail: string } | undefined;
  /** The verb on the button that does it. */
  action: string;
  busy?: boolean;
  /** Disable confirmation while leaving Cancel available. */
  disabled?: boolean;
  /** Stay open until the request ends: its answer holds something shown only once. */
  hold?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  const subjectId = useId();
  const messageId = useId();
  const onClose = () => {
    if (!hold) close();
  };
  const button =
    subject && 'min-h-11 flex-1 justify-center max-md:text-row-m md:min-h-8 md:flex-none';
  return (
    <Overlay
      title={title}
      onClose={onClose}
      width={subject ? 'max-w-[448px]' : 'max-w-[480px]'}
      describedBy={subject ? `${subjectId} ${messageId}` : undefined}
      heading={
        subject && (
          <div
            id={subjectId}
            className="flex items-start gap-2 text-base leading-5 text-ink wrap-anywhere"
          >
            <span className="mt-px flex shrink-0">{subject.icon}</span>
            <div className="min-w-0">
              <span className="font-medium">{subject.label}</span>
              <span aria-hidden="true" className="mx-2 text-muted max-md:hidden">
                /
              </span>
              <bdi className="block max-w-full align-top text-muted md:inline-block">
                {subject.detail}
              </bdi>
            </div>
          </div>
        )
      }
    >
      {subject ? (
        <div className="wrap-anywhere">
          <h2 className="mb-1.5 font-semibold text-section-m tracking-[-0.015em] text-ink">
            {title}
          </h2>
          <p id={messageId} className="text-row leading-5 text-muted">
            {children}
          </p>
        </div>
      ) : (
        <p className="text-base leading-5 text-muted">{children}</p>
      )}
      <div className={cx('flex justify-end gap-2', subject && 'mt-1.5')}>
        <Control
          variant="ghost"
          className={cx(button, subject && 'font-medium max-md:bg-wash max-md:text-ink md:px-3')}
          disabled={hold}
          onClick={onClose}
        >
          Cancel
        </Control>
        <Control
          variant="solid"
          className={cx(button, subject && 'md:px-3.5')}
          disabled={busy || disabled}
          onClick={onConfirm}
        >
          {busy ? `${action}…` : action}
        </Control>
      </div>
    </Overlay>
  );
}
