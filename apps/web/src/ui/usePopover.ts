import { type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { tooltipOwnsKey } from './Tooltip.js';

type Popover = { anchor: HTMLElement | null; panel: HTMLElement | null; close: () => void };
const popovers = new Set<Popover>();
const topPopover = () => [...popovers].at(-1);
function contains(popover: Popover, target: Node): boolean {
  return !!(
    popover.anchor?.contains(target) ||
    popover.panel?.contains(target) ||
    [...popovers].some(
      (child) =>
        child !== popover &&
        child.anchor &&
        popover.panel?.contains(child.anchor) &&
        contains(child, target),
    )
  );
}
/** A newly opened modal owns the keyboard; only its own pickers may stay open. */
export function dismissPopoversOutside(
  root: HTMLElement,
  active: Element | null,
): HTMLElement | null {
  const owned = [...popovers].filter((popover) => popover.anchor && root.contains(popover.anchor));
  const dismissed = [...popovers].filter((popover) => {
    const anchor = popover.anchor;
    return !anchor || !owned.some((owner) => contains(owner, anchor));
  });
  // A focused menu item disappears with its portal. Restore to the outermost
  // dismissed trigger after the modal closes, including nested menu chains.
  const opener = active ? dismissed.find((popover) => contains(popover, active))?.anchor : null;
  for (const popover of dismissed) popover.close();
  return opener ?? null;
}

/** A modal leaves Escape/Tab to its active picker, just as it does for tooltips. */
export function popoverOwnsKey(event: KeyboardEvent): boolean {
  return !!topPopover() && (event.key === 'Escape' || event.key === 'Tab');
}

/** Body portals escape scroll clipping; sibling pickers are exclusive. */
export function usePopover(
  open: boolean,
  anchor: RefObject<HTMLElement | null>,
  panel: RefObject<HTMLElement | null>,
  dismiss: () => void,
  align: 'left' | 'right' = 'left',
  placement: 'above' | 'below' = 'below',
  {
    gap = 4,
    matchAnchorWidth = false,
    viewport = 'always',
    anchorParent = false,
  }: {
    /** Preserve the caller's existing trigger gap and percentage width after portalling. */
    gap?: number;
    matchAnchorWidth?: boolean;
    /** Legacy inline menus retain their exact desktop placement; phones may flip/clamp. */
    viewport?: 'always' | 'phone';
    /** Inline panels aligned to their containing block, which can be wider than the button. */
    anchorParent?: boolean;
  } = {},
) {
  const onDismiss = useRef(dismiss);
  onDismiss.current = dismiss;
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    maxHeight: number | undefined;
    width?: number;
  }>({ top: 0, left: 0, maxHeight: 480 });
  useLayoutEffect(() => {
    if (!open) return;
    const close = () => onDismiss.current();
    for (const other of popovers) {
      if (!anchor.current || !other.panel?.contains(anchor.current)) other.close();
    }
    const self = { anchor: anchor.current, panel: panel.current, close };
    popovers.add(self);
    const reposition = () => {
      const a = (
        anchorParent ? anchor.current?.parentElement : anchor.current
      )?.getBoundingClientRect();
      if (!a || !panel.current) return;
      // The panel scales in, so its box on screen is still too small. The
      // layout size isn't affected.
      const box = panel.current.getBoundingClientRect();
      const p = {
        width: panel.current.offsetWidth || box.width,
        height: panel.current.offsetHeight || box.height,
      };
      const constrain = viewport === 'always' || window.innerWidth < 768;
      const below = window.innerHeight - a.bottom - 12;
      const above = a.top - 12;
      const upwards = !constrain
        ? placement === 'above'
        : placement === 'above'
          ? above >= p.height || above > below
          : below < p.height && above > below;
      const maxHeight = Math.max(80, Math.min(480, upwards ? above : below));
      setPosition({
        top: upwards
          ? constrain
            ? Math.max(8, a.top - Math.min(p.height, maxHeight) - gap)
            : a.top - p.height - gap
          : a.bottom + gap,
        left: !constrain
          ? align === 'left'
            ? a.left
            : a.right - p.width
          : Math.max(
              8,
              Math.min(
                align === 'left' ? a.left : a.right - p.width,
                window.innerWidth - p.width - 8,
              ),
            ),
        maxHeight: constrain ? maxHeight : undefined,
        ...(matchAnchorWidth ? { width: a.width } : {}),
      });
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !contains(self, event.target)) close();
    };
    const onEscape = (event: KeyboardEvent) => {
      // While a word is being composed, Escape belongs to the input method.
      if (event.isComposing || topPopover() !== self || tooltipOwnsKey(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        anchor.current?.focus();
      } else if (event.key === 'Tab') {
        const focusable = [
          ...(panel.current?.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]',
          ) ?? []),
        ];
        const active = document.activeElement;
        if (active === anchor.current && !event.shiftKey) {
          event.preventDefault();
          focusable[0]?.focus();
        } else if (
          (event.shiftKey && active === focusable[0]) ||
          (!event.shiftKey && active === focusable.at(-1))
        ) {
          event.preventDefault();
          close();
          anchor.current?.focus();
        }
      }
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    if (panel.current) observer.observe(panel.current);
    // Portals do not inherit a form fieldset's disabled state. Close the
    // picker when saving freezes its original controls.
    const disabledObserver = new MutationObserver(() => {
      if (anchor.current?.matches(':disabled')) close();
    });
    for (let parent = anchor.current; parent; parent = parent.parentElement) {
      if (parent === anchor.current || parent.tagName === 'FIELDSET') {
        disabledObserver.observe(parent, { attributes: true, attributeFilter: ['disabled'] });
      }
    }
    window.addEventListener('resize', reposition);
    document.addEventListener('scroll', reposition, true);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', onEscape);
    return () => {
      popovers.delete(self);
      observer.disconnect();
      disabledObserver.disconnect();
      window.removeEventListener('resize', reposition);
      document.removeEventListener('scroll', reposition, true);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', onEscape);
    };
  }, [open, anchor, panel, align, placement, gap, matchAnchorWidth, viewport, anchorParent]);
  return position;
}
