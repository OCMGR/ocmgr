import type { ReactNode } from 'react';
import { CopyButton } from './Copy.js';
import { Control } from './primitives.js';

/**
 * A secret Datum shows one time (DESIGN.md, "Secret"): what it is, the whole
 * value on the accent wash, a copy button and the button that puts it away.
 * The value wraps rather than scrolling, so nobody saves half of it.
 */
export function SecretOnce({
  title,
  value,
  copy = 'Copy secret',
  done = 'I’ve saved it',
  children,
  onDone,
}: {
  title: ReactNode;
  value: string;
  /** The copy button's words: "Copy" and at most two more. */
  copy?: string;
  /** The button that puts it away: "Done" for a link to send rather than to keep. */
  done?: string;
  /** What to do with it, in one or two sentences. */
  children?: ReactNode;
  onDone: () => void;
}) {
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-panel border border-accent bg-accent-wash p-4"
    >
      <div className="flex flex-col gap-1">
        <p className="text-base font-semibold text-ink">{title}</p>
        {children != null && <p className="text-base text-muted">{children}</p>}
      </div>
      <code className="rounded-control border border-rule bg-ground px-3 py-2 font-mono text-fine break-all text-ink">
        {value}
      </code>
      <div className="flex items-center gap-2">
        <CopyButton value={value}>{copy}</CopyButton>
        <Control variant="ghost" onClick={onDone}>
          {done}
        </Control>
      </div>
    </div>
  );
}
