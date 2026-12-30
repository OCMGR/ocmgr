import {
  cloneElement,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { isEnter } from '../lib/enter.js';

export type Placement =
  | 'top'
  | 'bottom'
  | 'left'
  | 'right'
  | 'top-start'
  | 'top-end'
  | 'bottom-start'
  | 'bottom-end';
export interface TooltipProps {
  content: ReactNode;
  docsHref?: string;
  docsLabel?: string;
  placement?: Placement;
  mark?: 'auto' | 'text' | 'none';
  disabledReason?: boolean;
  /**
   * The list this row is picked from. People move across a list to choose, not
   * to read, so its explanations wait longer, never follow on from one row to
   * the next, and open beside the list rather than over its rows. With no
   * room around the list, they show inside it, after its last row.
   */
  list?: RefObject<HTMLElement | null>;
  /** Where a list that scrolls shows them instead, outside the part that scrolls. */
  dock?: RefObject<HTMLElement | null>;
  children: ReactElement | string;
}

let current: (() => void) | undefined;
let ownsKey: ((event: KeyboardEvent) => boolean) | undefined;
/** Modal capture handlers defer to the open explanation before closing/trapping. */
export function tooltipOwnsKey(event: KeyboardEvent): boolean {
  return current !== undefined && (ownsKey?.(event) ?? false);
}
let lastClosed = -Infinity;
const LIST_DELAY = 700;
/** The widest bubble, with a gap on each side. */
const BESIDE = 260 + 16;
/** The side of a list with room for any explanation, so a list uses one place for all of them. */
export function roomBeside({ left, right }: { left: number; right: number }) {
  if (right + BESIDE <= window.innerWidth) return 'right';
  return left >= BESIDE ? 'left' : undefined;
}
let mounted = 0;
const interactive =
  'button, a[href], input, select, textarea, [role="button"], [role="switch"], [role="menuitem"], [role="radio"], [role="tab"]';
const tabbable =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]';
type TriggerProps = HTMLAttributes<HTMLElement> & { ref?: Ref<HTMLElement> };

/** One explanation at a time. Linked explanations are non-modal toggletips. */
export function Tooltip({
  content,
  docsHref,
  docsLabel = 'Learn more →',
  placement = 'top',
  mark = 'auto',
  disabledReason = false,
  list,
  dock,
  children,
}: TooltipProps) {
  const id = useId();
  const trigger = useRef<HTMLElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const link = useRef<HTMLAnchorElement>(null);
  const opening = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dismissed = useRef(false);
  const hovering = useRef(false);
  const touched = useRef(false);
  const isOpen = useRef(false);
  const [open, setOpen] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [isInteractive, setInteractive] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const [inside, setInside] = useState<HTMLElement | null>(null);
  const wrapped = typeof children === 'string' || disabledReason;
  const child = (wrapped ? <span>{children}</span> : children) as ReactElement<TriggerProps>;
  const original = child.props;
  const originalRef = original.ref;
  const setTrigger = useCallback(
    (node: HTMLElement | null) => {
      trigger.current = node;
      if (typeof originalRef === 'function') return originalRef(node);
      if (originalRef) originalRef.current = node;
    },
    [originalRef],
  );

  const close = useCallback(() => {
    clearTimeout(opening.current);
    clearTimeout(closing.current);
    if (!isOpen.current) return;
    isOpen.current = false;
    lastClosed = Date.now();
    if (current === close) {
      current = undefined;
      ownsKey = undefined;
    }
    setOpen(false);
    setExiting(true);
    clearTimeout(leaving.current);
    leaving.current = setTimeout(() => setExiting(false), 150);
  }, []);
  const show = () => {
    clearTimeout(opening.current);
    clearTimeout(closing.current);
    if (dismissed.current || isOpen.current) return;
    current?.();
    current = close;
    ownsKey = (event) =>
      event.key === 'Escape' ||
      (!!docsHref &&
        event.key === 'Tab' &&
        (event.target === trigger.current ||
          (event.target instanceof Node && !!bubble.current?.contains(event.target))));
    clearTimeout(leaving.current);
    setExiting(false);
    isOpen.current = true;
    setInside(null);
    setOpen(true);
  };
  const contains = useCallback(
    (target: EventTarget | null) =>
      target instanceof Node &&
      (trigger.current?.contains(target) || bubble.current?.contains(target)),
    [],
  );
  const grace = () => {
    clearTimeout(opening.current);
    clearTimeout(closing.current);
    closing.current = setTimeout(() => {
      if (
        !hovering.current &&
        !bubble.current?.contains(document.activeElement) &&
        !trigger.current?.matches(':focus-visible')
      )
        close();
    }, 100);
  };

  useLayoutEffect(() => {
    const node = trigger.current;
    if (!node) return;
    const acts = !disabledReason && node.matches(interactive);
    setInteractive(acts);
    if (!acts && !node.hasAttribute('tabindex')) node.tabIndex = 0;
  });

  useLayoutEffect(() => {
    if (!open || inside) return;
    const reposition = () => {
      if (!trigger.current || !bubble.current) return;
      const t = trigger.current.getBoundingClientRect();
      const b = bubble.current.getBoundingClientRect();
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (t.bottom <= 0 || t.top >= h || t.right <= 0 || t.left >= w) {
        close();
        return;
      }
      const around = list?.current?.getBoundingClientRect();
      if (around) {
        const beside = roomBeside(around);
        const above = around.top - b.height - 8;
        const below = around.bottom + 8;
        if (beside) {
          setPosition({
            left: beside === 'right' ? around.right + 8 : around.left - b.width - 8,
            top: Math.max(8, Math.min(t.top + (t.height - b.height) / 2, h - b.height - 8)),
          });
        } else if (!dock?.current && (above >= 8 || below + b.height + 8 <= h)) {
          setPosition({
            left: Math.max(8, Math.min(t.left, w - b.width - 8)),
            top: above >= 8 ? above : below,
          });
        } else setInside(dock?.current ?? list?.current ?? null);
        return;
      }
      let side = placement.split('-')[0];
      if (side === 'top' && t.top - b.height - 8 < 8) side = 'bottom';
      else if (side === 'bottom' && t.bottom + b.height + 8 > h - 8) side = 'top';
      else if (side === 'left' && t.left - b.width - 8 < 8) side = 'right';
      else if (side === 'right' && t.right + b.width + 8 > w - 8) side = 'left';
      let left = t.left + (t.width - b.width) / 2;
      let top = side === 'top' ? t.top - b.height - 8 : t.bottom + 8;
      if (side === 'left' || side === 'right') {
        left = side === 'left' ? t.left - b.width - 8 : t.right + 8;
        top = t.top + (t.height - b.height) / 2;
      } else if (placement.endsWith('-start')) left = t.left;
      else if (placement.endsWith('-end')) left = t.right - b.width;
      setPosition({
        left: Math.max(8, Math.min(left, w - b.width - 8)),
        top: Math.max(8, Math.min(top, h - b.height - 8)),
      });
    };
    reposition();
    window.addEventListener('resize', reposition);
    document.addEventListener('scroll', reposition, true);
    const observer = new ResizeObserver(reposition);
    if (trigger.current) observer.observe(trigger.current);
    if (bubble.current) observer.observe(bubble.current);
    return () => {
      window.removeEventListener('resize', reposition);
      document.removeEventListener('scroll', reposition, true);
      observer.disconnect();
    };
  }, [open, inside, placement, close, list, dock]);

  useEffect(() => {
    if (!open) return;
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dismissed.current = true;
      // Restore before the portal becomes inert. Latch dismissal first so the
      // trigger's focus handler cannot reopen the explanation.
      if (bubble.current?.contains(document.activeElement)) trigger.current?.focus();
      close();
    };
    const outside = (event: PointerEvent) => {
      if (!contains(event.target)) close();
    };
    document.addEventListener('keydown', dismissOnEscape, true);
    document.addEventListener('pointerdown', outside, true);
    return () => {
      document.removeEventListener('keydown', dismissOnEscape, true);
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [open, close, contains]);
  useEffect(() => {
    mounted++;
    return () => {
      clearTimeout(opening.current);
      clearTimeout(closing.current);
      clearTimeout(leaving.current);
      if (current === close) {
        current = undefined;
        ownsKey = undefined;
      }
      if (--mounted === 0) lastClosed = -Infinity;
    };
  }, [close]);

  const toggle = () => {
    if (isOpen.current) {
      dismissed.current = true;
      close();
    } else {
      dismissed.current = false;
      show();
    }
  };
  const blur: TriggerProps['onBlur'] = (event) => {
    if (!contains(event.relatedTarget)) {
      dismissed.current = false;
      close();
    }
  };
  const nextAfterTrigger = () => {
    const modal = trigger.current?.closest<HTMLElement>('[role="dialog"][aria-modal="true"]');
    const candidates = [...(modal ?? document).querySelectorAll<HTMLElement>(tabbable)].filter(
      (node) =>
        node.tabIndex >= 0 &&
        !node.closest('[inert], [hidden], [aria-hidden="true"]') &&
        !bubble.current?.contains(node) &&
        getComputedStyle(node).display !== 'none' &&
        getComputedStyle(node).visibility !== 'hidden',
    );
    const index = candidates.indexOf(trigger.current as HTMLElement);
    return candidates[index + 1] ?? (modal ? candidates[0] : undefined);
  };
  const marked = !disabledReason && (mark === 'text' || (mark === 'auto' && !isInteractive));
  const description =
    [original['aria-describedby'], open ? id : undefined].filter(Boolean).join(' ') || undefined;
  return (
    <>
      {cloneElement(child, {
        ref: setTrigger,
        className: [
          original.className,
          marked ? 'tip-trigger' : '',
          !isInteractive && !disabledReason ? 'cursor-help' : '',
          disabledReason ? 'inline-flex' : '',
        ]
          .filter(Boolean)
          .join(' '),
        ...(disabledReason ? { tabIndex: 0, 'aria-disabled': true } : {}),
        'aria-describedby': description,
        ...(docsHref ? { 'aria-expanded': open, 'aria-controls': id } : {}),
        onPointerEnter: (event) => {
          original.onPointerEnter?.(event);
          if (event.pointerType === 'touch') return;
          hovering.current = true;
          touched.current = false;
          clearTimeout(closing.current);
          if (!dismissed.current)
            opening.current = setTimeout(
              show,
              list ? LIST_DELAY : Date.now() - lastClosed < 300 ? 0 : 300,
            );
        },
        onPointerLeave: (event) => {
          original.onPointerLeave?.(event);
          hovering.current = false;
          dismissed.current = false;
          // Lifting a finger also "leaves". What a tap opened stays until the next tap.
          if (event.pointerType !== 'touch') grace();
        },
        onPointerDown: (event) => {
          original.onPointerDown?.(event);
          touched.current = event.pointerType === 'touch';
          // An unavailable menu action has no tap behaviour of its own.
          if (
            touched.current &&
            list &&
            event.currentTarget.getAttribute('aria-disabled') === 'true'
          ) {
            event.preventDefault();
            toggle();
            return;
          }
          if (isInteractive) {
            dismissed.current = true;
            close();
          }
          if (touched.current && !isInteractive && !event.defaultPrevented) {
            event.preventDefault();
            toggle();
          }
        },
        onFocus: (event) => {
          original.onFocus?.(event);
          if (!touched.current && event.currentTarget.matches(':focus-visible')) show();
        },
        onBlur: (event) => {
          original.onBlur?.(event);
          blur(event);
        },
        onKeyDown: (event) => {
          original.onKeyDown?.(event);
          if (event.defaultPrevented) return;
          touched.current = false;
          if (docsHref && open && event.key === 'Tab' && !event.shiftKey) {
            event.preventDefault();
            link.current?.focus();
          } else if (docsHref && !isInteractive && (isEnter(event) || event.key === ' ')) {
            event.preventDefault();
            toggle();
          }
        },
        ...(disabledReason
          ? { children: <span className="pointer-events-none">{children}</span> }
          : {}),
      })}
      {(open || (exiting && !inside)) &&
        createPortal(
          // biome-ignore lint/a11y/useAriaPropsSupportedByRole: Dynamic role is dialog only when it has the trigger-derived accessible name.
          <div
            ref={bubble}
            id={open ? id : undefined}
            role={docsHref ? 'dialog' : 'tooltip'}
            aria-label={
              docsHref
                ? (trigger.current?.getAttribute('aria-label') ??
                  trigger.current?.textContent ??
                  undefined)
                : undefined
            }
            aria-hidden={!open || undefined}
            inert={!open}
            className={
              inside
                ? `${dock ? 'px-1.5' : 'px-2.5'} py-1.5 text-fine font-normal whitespace-normal text-muted`
                : 'popover-enter floating fixed z-50 max-w-[260px] rounded-control bg-solid px-2.5 py-2 text-fine font-normal text-solid-ink'
            }
            style={{
              ...(inside ? {} : position),
              opacity: open ? 1 : 0,
              ...(!open
                ? { pointerEvents: 'none', transition: 'opacity var(--motion-exit) ease' }
                : {}),
            }}
            // A list's outside-pointer listener must not unmount a portalled
            // help link between pointerdown and click.
            onPointerDown={list ? (event) => event.stopPropagation() : undefined}
            onPointerEnter={(event) => {
              if (event.pointerType === 'touch') return;
              hovering.current = true;
              clearTimeout(closing.current);
            }}
            onPointerLeave={(event) => {
              if (event.pointerType === 'touch') return;
              hovering.current = false;
              grace();
            }}
            onBlur={blur}
          >
            {!inside && <span aria-hidden="true" className="absolute -inset-2 -z-10" />}
            {content}
            {docsHref && (
              <a
                ref={link}
                href={docsHref}
                aria-label={`${docsLabel} (opens in a new tab)`}
                target="_blank"
                rel="noopener noreferrer"
                className={`mt-1 block text-fine font-medium hover:underline ${inside ? 'text-accent-text' : 'text-accent-on-solid'}`}
                onKeyDown={(event) => {
                  if (event.key !== 'Tab') return;
                  if (event.shiftKey) {
                    event.preventDefault();
                    trigger.current?.focus();
                  } else {
                    const next = nextAfterTrigger();
                    if (next) {
                      event.preventDefault();
                      next.focus();
                    }
                    close();
                  }
                }}
              >
                {docsLabel}
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            )}
          </div>,
          inside ?? document.body,
        )}
    </>
  );
}
