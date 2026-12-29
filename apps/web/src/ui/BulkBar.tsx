import type { ReactNode } from 'react';
import { Tooltip } from './Tooltip.js';
import { popoverOwnsKey } from './usePopover.js';

export interface BulkAction {
  id: string;
  label: string;
  onClick: () => void;
  href?: string;
  busyLabel?: string;
  disabledReason?: string;
  tooltip?: string;
  docsHref?: string;
  admin?: boolean;
}
/** Place in a position:relative Main; selection and mutations stay with the caller. */
export function BulkBar({
  count,
  all = false,
  actions,
  onClear,
  busy,
  progress,
  selectAll,
}: {
  count: number;
  all?: boolean;
  actions: readonly BulkAction[];
  onClear: () => void;
  busy?: string;
  progress?: string;
  /** Existing 'Select all N' affordance, when every loaded row is selected. */
  selectAll?: ReactNode;
}) {
  const selected = `${all ? 'All ' : ''}${count.toLocaleString('en-GB')} selected`;
  return (
    <>
      <span role="status" aria-live="polite" className="sr-only">
        {count > 0 ? selected : ''}
      </span>
      {count > 0 && (
        <div
          role="toolbar"
          aria-label="Bulk actions"
          data-bulk-bar=""
          aria-busy={!!busy}
          onKeyDown={(event) => {
            // Escape in an open menu closes the menu, not the selection.
            if (event.key === 'Escape' && !busy && !popoverOwnsKey(event.nativeEvent)) {
              event.preventDefault();
              event.stopPropagation();
              onClear();
            }
          }}
          className="floating absolute bottom-[76px] left-1/2 flex max-w-[calc(100%-32px)] -translate-x-1/2 flex-wrap items-center gap-0.5 rounded-panel bg-solid p-1.5 pl-4 text-cell text-solid-ink"
        >
          <span className="whitespace-nowrap font-semibold" aria-live="polite">
            {progress ?? selected}
          </span>
          {selectAll && (
            <fieldset disabled={!!busy} className="px-2 text-accent-on-solid">
              {selectAll}
            </fieldset>
          )}
          <Divider />
          {actions.map((action) => {
            const button =
              action.href && !busy && !action.disabledReason ? (
                <a
                  key={action.id}
                  href={action.href}
                  className="rounded-control px-2.5 py-1.5 text-base text-solid-ink hover:bg-[color-mix(in_srgb,var(--color-solid-ink)_12%,transparent)]"
                >
                  {action.label}
                </a>
              ) : (
                <button
                  key={action.id}
                  type="button"
                  disabled={!!busy || !!action.disabledReason}
                  onClick={action.onClick}
                  className="rounded-control px-2.5 py-1.5 text-base text-solid-ink hover:bg-[color-mix(in_srgb,var(--color-solid-ink)_12%,transparent)] disabled:opacity-45"
                >
                  {busy === action.id ? (action.busyLabel ?? action.label) : action.label}
                  {action.admin && (
                    <span className="ml-2 font-mono text-cap text-faint">ADMIN</span>
                  )}
                </button>
              );
            const explanation = action.disabledReason ?? action.tooltip;
            return explanation ? (
              <Tooltip
                key={action.id}
                content={explanation}
                {...(action.docsHref ? { docsHref: action.docsHref } : {})}
                disabledReason={!!busy || !!action.disabledReason}
              >
                {button}
              </Tooltip>
            ) : (
              <span key={action.id}>{button}</span>
            );
          })}
          <Divider />
          <button
            type="button"
            disabled={!!busy}
            onClick={onClear}
            className="rounded-control px-2.5 py-1.5 text-base text-faint hover:bg-[color-mix(in_srgb,var(--color-solid-ink)_12%,transparent)] disabled:opacity-45"
          >
            Clear
          </button>
        </div>
      )}
    </>
  );
}
function Divider() {
  return (
    <span
      className="mx-2 h-[18px] w-px shrink-0 bg-[color-mix(in_srgb,var(--color-solid-ink)_25%,transparent)]"
      aria-hidden="true"
    />
  );
}
