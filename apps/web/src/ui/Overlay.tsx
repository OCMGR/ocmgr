/**
 * One modal, used by the breakdown, the bulk dialog, the reason prompt and the
 * keyboard help. `Escape` closes, the panel takes focus so the queue's J/K
 * stop firing while it is open, and the backdrop is a wash rather than a
 * dimming layer. The panel arrives by the motion rule in `theme.css`: 0.97 to
 * 1 and 0 to 1 over 200ms, from its own centre because a dialog is anchored
 * to nothing; it leaves at once, because when a decision is made the eye has
 * already moved on.
 */
import { type ReactNode, useEffect, useRef } from 'react';
import { CrossIcon, cx } from './primitives.js';
import { tooltipOwnsKey } from './Tooltip.js';
import { dismissPopoversOutside, popoverOwnsKey } from './usePopover.js';

/*
 * Open dialogs, oldest first. ⌘K can open over another dialog, and every
 * panel listens on `document` in the capture phase, where `stopPropagation`
 * does not stop another listener on the same node. Only the top dialog
 * handles Escape so dismissing the palette preserves work underneath.
 */
const stack: { panel: HTMLElement | null }[] = [];

export function Overlay({
  title,
  heading,
  describedBy,
  onClose,
  children,
  width = 'max-w-[680px]',
  instant = false,
  side = false,
  form = false,
  description,
  mobile = 'sheet',
  hideMobileHeading = false,
}: {
  title: string;
  /** Custom heading beside Close. The title still names the dialog. */
  heading?: ReactNode;
  describedBy?: string | undefined;
  /** Phone dialogs share a bottom sheet; Search uses the full viewport. */
  mobile?: 'sheet' | 'fullscreen';
  hideMobileHeading?: boolean;
  /** Compact header and edge-to-edge content for a form with its own field/footer spacing. */
  form?: boolean;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  width?: string;
  /**
   * No enter animation. For a dialog a keyboard shortcut opens (the search
   * palette on ⌘K): something used a hundred times a day must arrive at once,
   * or the animation is a delay the person pays on every press.
   */
  instant?: boolean;
  /**
   * A sheet down the right edge rather than a centred dialog: for the detail
   * of one row in a log, where the list stays readable beside it.
   */
  side?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  // Capture before React commits autoFocus children (Search has one).
  const initialOpener = useRef(document.activeElement as HTMLElement | null);
  /*
   * Read the latest `onClose` when Escape is pressed. Callers pass inline
   * arrows, so depending on them would rerun the effect on each background
   * render, restoring focus to the opener and taking it out of the active field.
   */
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    /*
     * Remember what had focus, and give it back on the way out.
     *
     * Without this, closing the breakdown leaves focus on `<body>`: the next
     * Tab starts again from the workspace switcher at the top of the sidebar,
     * which for somebody working the queue by keyboard means every `E` costs
     * them their place in the document. Restoring is one line and it is the
     * difference between a dialog and a trapdoor.
     */
    let opener = initialOpener.current;
    // Keyboard shortcuts can open a modal without the outside pointer event
    // that normally dismisses menus. Do not leave a background picker owning
    // Escape/Tab or restoring focus behind the new dialog.
    if (panel.current) opener = dismissPopoversOutside(panel.current, opener) ?? opener;
    initialOpener.current = opener;
    // Keyboard-opened overlays take the panel so the opening key cannot type
    // into an autoFocus field. Explicitly opened forms preserve that field.
    const preserveFieldFocus =
      form || (mobile === 'fullscreen' && window.matchMedia?.('(max-width: 767px)').matches);
    if (!preserveFieldFocus || !panel.current?.contains(document.activeElement))
      panel.current?.focus();
    const self = { panel: panel.current };
    // A dialog rendered inside this one mounted first, and is the one on top.
    const inside = stack.findIndex((o) => o.panel !== null && self.panel?.contains(o.panel));
    stack.splice(inside === -1 ? stack.length : inside, 0, self);
    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== self || tooltipOwnsKey(e) || popoverOwnsKey(e)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        close.current();
        return;
      }
      /*
       * Keep Tab inside the panel while it is open.
       *
       * A modal you can tab out of is a modal in appearance only — the reviewer
       * ends up typing into the queue behind it with no way to tell. The cycle
       * is computed on each press rather than cached, because these panels
       * gain and lose controls as they run (bulk accept grows a progress line,
       * the reason box a Save).
       */
      if (e.key !== 'Tab' || panel.current === null) return;
      const focusable = [
        ...panel.current.querySelectorAll<HTMLElement>(
          'a[href], summary, button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ].filter((element) => {
        for (let node: HTMLElement | null = element; node; node = node.parentElement) {
          if (
            node.hidden ||
            getComputedStyle(node).display === 'none' ||
            getComputedStyle(node).visibility === 'hidden'
          )
            return false;
          if (node === panel.current) break;
        }
        return true;
      });
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      if (!panel.current.contains(active)) {
        // Focus got out (a toast, a control that was removed): bring it back.
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (active === first || active === panel.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      stack.splice(stack.indexOf(self), 1);
      // `isConnected`: the opener is often a row that the decision just removed
      // from the list, and focusing a detached element silently does nothing —
      // worse, it leaves focus on the body while looking like it worked.
      if (opener?.isConnected === true) opener.focus();
    };
  }, [form, mobile]);

  return (
    <div
      className={cx(
        'fixed inset-0 z-40 flex mobile-overlay',
        mobile === 'fullscreen' && 'mobile-overlay-fullscreen',
        hideMobileHeading && 'mobile-overlay-no-heading',
        side ? 'justify-end' : 'items-start justify-center overflow-y-auto px-6 py-16',
      )}
    >
      {/*
       * The backdrop is a real button rather than a div with a click handler:
       * clicking away is a genuine action, so it should be one a screen reader
       * and a keyboard can reach. It sits behind the panel and carries no text,
       * which is what `aria-label` is for.
       */}
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className={cx('fixed inset-0 -z-10 cursor-default bg-ink/15', !instant && 'backdrop-enter')}
      />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={cx(
          'mobile-overlay-panel floating flex w-full flex-col bg-ground outline-none',
          form ? 'overflow-clip' : 'gap-4 p-6',
          side
            ? 'h-full max-w-[560px] overflow-y-auto border-l border-rule'
            : `${form || heading ? 'rounded-sheet' : 'rounded-panel'} ${width}`,
          !instant && !side && 'dialog-enter',
          side && !instant && 'sheet-enter',
        )}
      >
        {mobile === 'sheet' && (
          <div
            aria-hidden="true"
            className="mx-auto h-1.25 w-9 shrink-0 rounded-full bg-faint md:hidden"
          />
        )}
        <div
          className={cx(
            'mobile-overlay-heading flex items-start justify-between',
            form ? 'gap-3 pl-6 pr-4 pt-5' : 'gap-4',
          )}
        >
          <div className={cx('flex min-w-0 flex-col gap-1', form && 'pt-1')}>
            {heading ?? (
              <h2 className={cx('font-semibold text-ink', form ? 'text-section' : 'text-head')}>
                {title}
              </h2>
            )}
            {description && <p className="text-cell text-muted">{description}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className={cx(
              'flex size-control shrink-0 items-center justify-center rounded-control text-muted hover:bg-wash hover:text-ink',
              !form && (heading ? '-my-1.5 -mr-2' : '-mt-1 -mr-1.5'),
            )}
          >
            <CrossIcon />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * The end of a side sheet (DESIGN.md, "Sheet footer"): it stays in view while
 * the form scrolls, with a hairline above, a muted note on the left and the
 * buttons on the right. The note wraps, and goes above the buttons when both
 * don't fit.
 */
export function SheetFooter({ note, children }: { note?: ReactNode; children: ReactNode }) {
  return (
    <div className="sticky -bottom-6 z-10 -mx-6 mt-auto -mb-6 flex flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-rule bg-ground px-6 py-3 max-md:-bottom-(--sheet-bottom) max-md:-mx-4 max-md:-mb-(--sheet-bottom) max-md:px-4 max-md:pb-(--sheet-bottom)">
      {note != null && (
        <span className="min-w-0 grow basis-[200px] text-fine text-muted">{note}</span>
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}
