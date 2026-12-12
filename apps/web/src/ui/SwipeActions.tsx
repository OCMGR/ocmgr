import { type CSSProperties, type ReactNode, useRef, useState } from 'react';
import { cx, MenuItem, MoreMenu } from './primitives.js';

/** A phone row can reveal actions by dragging; its menu remains keyboard accessible. */
export function SwipeActions({
  children,
  label,
  actions,
}: {
  children: ReactNode;
  label: string;
  actions: { label: string; onClick: () => void }[];
}) {
  const [offset, setOffset] = useState(0);
  const tray = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; start: number; horizontal: boolean } | null>(null);
  const moved = useRef(false);
  const position = useRef(0);
  const move = (next: number) => {
    position.current = next;
    setOffset(next);
  };
  return (
    <div className="relative overflow-hidden md:contents">
      <div
        ref={tray}
        inert={offset === 0}
        className="absolute inset-y-0 right-0 flex w-41 md:hidden"
      >
        {actions.map((action, i) => (
          <button
            key={action.label}
            type="button"
            onClick={() => {
              move(0);
              action.onClick();
            }}
            className={cx(
              'min-w-0 flex-1 px-2 text-base font-medium',
              i ? 'bg-ink text-ground' : 'bg-wash text-ink',
            )}
          >
            {action.label}
          </button>
        ))}
      </div>
      <div
        className="relative flex items-center bg-ground max-md:touch-pan-y max-md:translate-x-(--swipe-offset) md:contents"
        style={{ '--swipe-offset': `${offset}px` } as CSSProperties}
        onPointerDown={(event) => {
          moved.current = false;
          if (
            !actions.length ||
            !window.matchMedia?.('(max-width: 767px)').matches ||
            event.button !== 0 ||
            (event.target as Element).closest('button')
          )
            return;
          drag.current = {
            x: event.clientX,
            y: event.clientY,
            start: position.current,
            horizontal: false,
          };
        }}
        onPointerMove={(event) => {
          const active = drag.current;
          if (!active) return;
          const dx = event.clientX - active.x;
          const dy = event.clientY - active.y;
          if (!active.horizontal) {
            if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) {
              drag.current = null;
              return;
            }
            if (Math.abs(dx) < 8) return;
            active.horizontal = true;
            event.currentTarget.setPointerCapture?.(event.pointerId);
          }
          moved.current = true;
          move(Math.max(-(tray.current?.offsetWidth || 164), Math.min(0, active.start + dx)));
        }}
        onPointerUp={() => {
          if (!drag.current) return;
          const width = tray.current?.offsetWidth || 164;
          move(position.current < -width / 3 ? -width : 0);
          drag.current = null;
        }}
        onPointerCancel={() => {
          moved.current = false;
          drag.current = null;
          move(0);
        }}
        onClickCapture={(event) => {
          if (moved.current) {
            event.preventDefault();
            event.stopPropagation();
            moved.current = false;
          }
        }}
      >
        {children}
        {actions.length > 0 && (
          <span className="shrink-0 pr-2 md:hidden">
            <MoreMenu label={`Actions for ${label}`}>
              {(close) =>
                actions.map((action) => (
                  <MenuItem
                    key={action.label}
                    onClick={() => {
                      close();
                      move(0);
                      action.onClick();
                    }}
                  >
                    {action.label}
                  </MenuItem>
                ))
              }
            </MoreMenu>
          </span>
        )}
      </div>
    </div>
  );
}
