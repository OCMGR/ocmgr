import { type ReactNode, useEffect, useId, useRef } from 'react';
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
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  // Creation and rotation can start several screens below this panel. Focus
  // reads out its name and what to do with it. The value is not in a live
  // region, so a screen reader never says it unasked.
  useEffect(() => {
    panel.current?.focus();
  }, []);
  return (
    <section
      ref={panel}
      tabIndex={-1}
      aria-labelledby={`${id}-title`}
      aria-describedby={children == null ? undefined : `${id}-help`}
      className="flex flex-col gap-3 rounded-panel border border-accent bg-accent-wash p-4"
    >
      <div className="flex flex-col gap-1">
        <p id={`${id}-title`} className="text-base font-semibold text-ink">
          {title}
        </p>
        {children != null && (
          <p id={`${id}-help`} className="text-base text-muted">
            {children}
          </p>
        )}
      </div>
      <code className="rounded-control border border-rule bg-ground px-3 py-2 font-mono text-fine break-all text-ink">
        {value}
      </code>
      <div className="flex flex-wrap items-center gap-2">
        <CopyButton value={value}>{copy}</CopyButton>
        <Control variant="ghost" onClick={onDone}>
          {done}
        </Control>
      </div>
    </section>
  );
}
