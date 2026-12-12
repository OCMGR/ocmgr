import { type ReactNode, useRef } from 'react';
import { cx } from './primitives.js';
import { Tooltip } from './Tooltip.js';

export interface ViewChip {
  id: string;
  label: string;
  /** null/undefined means unknown, never zero. */
  count?: number | string | null;
  tooltip?: string;
  docsHref?: string;
}
/** Data and exact URL matching belong to the screen; this primitive never reads. */
export function ViewChips({
  views,
  selected,
  onChange,
  outlined = false,
  trailing,
  phone = false,
}: {
  views: readonly ViewChip[];
  selected: string | null;
  onChange: (id: string) => void;
  outlined?: boolean;
  trailing?: ReactNode;
  phone?: boolean;
}) {
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  return (
    <div
      className={cx(
        'flex items-center gap-1.5',
        // A phone row scrolls sideways; nothing in it may squeeze to fit.
        phone && 'max-md:w-max max-md:[&>*]:shrink-0 max-md:[&_button]:whitespace-nowrap',
      )}
    >
      <div role="radiogroup" aria-label="Views" className="flex items-center gap-1.5">
        {views.map((view, index) => {
          const chosen = selected === view.id;
          const tooltip = view.count == null ? 'Count unavailable' : view.tooltip;
          const button = (
            // biome-ignore lint/a11y/useSemanticElements: Radio chips need roving focus and rich labels.
            <button
              key={view.id}
              type="button"
              role="radio"
              aria-checked={chosen}
              ref={(node) => {
                if (node) buttons.current.set(view.id, node);
                else buttons.current.delete(view.id);
              }}
              tabIndex={chosen || (!views.some((v) => v.id === selected) && index === 0) ? 0 : -1}
              onClick={() => onChange(view.id)}
              onKeyDown={(event) => {
                const delta =
                  event.key === 'ArrowRight' || event.key === 'ArrowDown'
                    ? 1
                    : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                      ? -1
                      : 0;
                const next =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? views.length - 1
                      : delta
                        ? (index + delta + views.length) % views.length
                        : null;
                if (next === null) return;
                event.preventDefault();
                const id = views[next]?.id;
                if (id) {
                  onChange(id);
                  buttons.current.get(id)?.focus();
                }
              }}
              className={cx(
                'pressable inline-flex items-center gap-2 px-2.5 text-base',
                phone && 'max-md:h-9 max-md:rounded-full max-md:whitespace-nowrap max-md:px-3.5',
                phone &&
                  (chosen
                    ? 'max-md:bg-ink max-md:text-ground [&_span]:max-md:text-ground'
                    : 'max-md:bg-wash'),
                outlined
                  ? 'rounded-chip border border-input-rule py-1'
                  : 'rounded-control py-[5px]',
                chosen ? 'bg-accent-wash font-semibold text-accent-text' : 'text-ink hover:bg-wash',
              )}
            >
              <span className={view.tooltip ? 'tip-trigger' : undefined}>{view.label}</span>
              <span
                className={cx(
                  'font-mono text-cap',
                  chosen && view.count != null ? 'text-accent-text' : 'text-muted',
                )}
              >
                {view.count == null
                  ? '–'
                  : typeof view.count === 'number'
                    ? view.count.toLocaleString('en-GB')
                    : view.count}
              </span>
            </button>
          );
          return tooltip ? (
            <Tooltip
              key={view.id}
              content={tooltip}
              {...(view.docsHref ? { docsHref: view.docsHref } : {})}
              mark="none"
            >
              {button}
            </Tooltip>
          ) : (
            <span key={view.id}>{button}</span>
          );
        })}
      </div>
      {trailing && (
        <>
          <span className="mx-1 h-4 w-px bg-rule" aria-hidden="true" />
          {trailing}
        </>
      )}
    </div>
  );
}
