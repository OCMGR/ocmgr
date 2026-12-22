import { Control, cx } from './primitives.js';

/**
 * The one shape for "this part didn't load" (DESIGN.md, "Load error"): what
 * failed as one muted sentence, "Couldn't load deliveries.", and an outline
 * "Try again" beside it. `block` fills an empty table or panel and centres
 * itself; `inline` sits in a card, a rail or a toolbar. A whole screen that
 * fails uses `ScreenFailure`. `reason` adds the server's own sentence, for a
 * read that can be refused as well as fail.
 *
 * A failed load is not a danger: the words stay muted and there is no red
 * (theme.css's colour rule).
 */
export function LoadError({
  what,
  reason,
  onRetry,
  layout = 'inline',
  className,
}: {
  /** The thing that failed, as a plural noun: "deliveries", "members". */
  what: string;
  reason?: string | undefined;
  onRetry?: () => void;
  layout?: 'inline' | 'block';
  className?: string;
}) {
  const block = layout === 'block';
  return (
    <div
      className={cx(
        'flex items-center',
        block ? 'flex-col justify-center gap-3 px-6 py-10' : 'gap-2.5',
        className,
      )}
    >
      <p role="alert" className="text-base text-muted">
        Couldn’t load {what}.{reason && ` ${reason}`}
      </p>
      {onRetry && <Control onClick={onRetry}>Try again</Control>}
    </div>
  );
}
