/**
 * One toast at a time, bottom-left so it does not cover the review queue.
 * The default lifetime is eight seconds. Callers provide an action only
 * when it is available over the API, and detail can explain what would
 * reverse a change (ADR 0019).
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { cx } from './primitives.js';

export interface ToastSpec {
  message: string;
  /** The greyed second line: what the reverse would be, when there is none. */
  detail?: string;
  action?: { label: string; run: () => Promise<void> | void };
  tone?: 'plain' | 'error';
  /** Milliseconds; the undo window is 8s. */
  ttl?: number;
  /**
   * No enter animation. For a toast a keyboard decision raises (M, N, S in
   * the review queue): a reviewer clearing a hundred pairs must not watch a
   * hundred twelve-pixel rises.
   */
  instant?: boolean;
}

interface Live extends ToastSpec {
  id: number;
  /** Set for the last 150ms: the toast is fading out and must not be replaced by itself. */
  leaving?: boolean;
}

/** How long the exit takes; matches `--motion-exit` in theme.css. */
export const LEAVE_MS = 150;

const ToastContext = createContext<(spec: ToastSpec) => void>(() => {});

export const useToast = () => useContext(ToastContext);

export const UNDO_MS = 8_000;

export function ToastHost({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<Live | null>(null);

  const show = useCallback((spec: ToastSpec) => {
    const id = Date.now() + Math.random();
    setToast({ ...spec, id });
  }, []);

  const dismiss = useCallback((id: number) => {
    setToast((current) =>
      current?.id === id && !current.leaving ? { ...current, leaving: true } : current,
    );
  }, []);

  // The visible/exit timer belongs to this toast's lifetime. Replacing it or
  // unmounting the host cancels every pending callback, including the fade-out.
  useEffect(() => {
    if (toast === null) return;
    const { id, leaving, ttl } = toast;
    const timer = setTimeout(
      () => {
        setToast((current) =>
          current?.id !== id ? current : leaving ? null : { ...current, leaving: true },
        );
      },
      leaving ? LEAVE_MS : (ttl ?? UNDO_MS),
    );
    return () => clearTimeout(timer);
  }, [toast]);

  const value = useMemo(() => show, [show]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        className="pointer-events-none fixed bottom-5 left-4 right-4 z-50 max-md:bottom-[calc(var(--mobile-bottom-bar-h,0px)+12px)] md:left-5 md:right-auto max-md:[:root:has([data-bulk-bar])_&]:top-[calc(env(safe-area-inset-top)+12px)] max-md:[:root:has([data-bulk-bar])_&]:bottom-auto flex flex-col gap-2"
        aria-live="polite"
      >
        {toast !== null && (
          <div
            key={toast.id}
            className={cx(
              'floating flex max-w-none md:max-w-[440px] items-start gap-4 rounded-panel border px-3.5 py-3',
              toast.instant === true ? undefined : 'toast-enter',
              toast.leaving === true ? 'toast-leave pointer-events-none' : 'pointer-events-auto',
              // The float shadow already draws the 1px ring; a border on top is a second edge.
              toast.tone === 'error'
                ? 'border-transparent bg-ground'
                : 'border-transparent bg-solid text-solid-ink',
            )}
          >
            <div className="flex flex-col gap-1">
              <span
                className={cx(
                  'text-base',
                  toast.tone === 'error' ? 'font-semibold text-ink' : 'font-semibold',
                )}
              >
                {toast.message}
              </span>
              {toast.detail !== undefined && (
                <span
                  className={cx('text-fine', toast.tone === 'error' ? 'text-muted' : 'opacity-70')}
                >
                  {toast.detail}
                </span>
              )}
            </div>
            {toast.action !== undefined && (
              <button
                type="button"
                className={cx(
                  'ml-auto shrink-0 text-base font-semibold underline underline-offset-2',
                  toast.tone === 'error' ? 'text-accent-text' : 'text-solid-ink',
                )}
                onClick={() => {
                  const action = toast.action;
                  dismiss(toast.id);
                  void action?.run();
                }}
              >
                {toast.action.label}
              </button>
            )}
          </div>
        )}
      </div>
    </ToastContext.Provider>
  );
}
