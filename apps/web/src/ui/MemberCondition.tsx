/**
 * Pick one member by searching for them.
 *
 * A community can hold hundreds of thousands of members, so this never lists
 * them up front: nothing is fetched until somebody types, and then only the
 * first few matches show under the box. The chosen member's name stays in the
 * box; a × clears it.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { RoutingRule } from '../api/client.js';
import { useMember, useMembers } from '../api/queries.js';
import { cx } from './primitives.js';
import { usePopover } from './usePopover.js';

const SHOWN = 8;

export function MemberCondition({
  value,
  saved,
  placeholder = 'Search members',
  disabled,
  onChange,
}: {
  value: string;
  saved?: RoutingRule['member'];
  /** What the empty box says, e.g. "All members" where empty means no filter. */
  placeholder?: string;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  // null while the box shows the chosen member rather than a search.
  const [query, setQuery] = useState<string | null>(null);
  const [settled, setSettled] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  useEffect(() => {
    const timer = setTimeout(() => {
      setSettled(query?.trim() ?? '');
      setActive(0);
    }, 180);
    return () => clearTimeout(timer);
  }, [query]);
  const typed = query?.trim() ?? '';
  const open = typed !== '';
  const results = useMembers(settled, {}, { enabled: open && settled !== '' });
  const waiting = settled !== typed || results.isPending;
  const people = open && !waiting ? (results.data?.pages[0]?.members ?? []).slice(0, SHOWN) : [];
  const savedName = saved?.id === value ? saved.name : undefined;
  const profile = useMember(value && !savedName ? value : undefined, []);
  const chosen = value
    ? (savedName ?? profile.data?.name ?? profile.data?.handle ?? 'Selected member')
    : '';
  const close = useCallback(() => setQuery(null), []);
  const position = usePopover(open, input, list, close, 'left', 'below');
  const pick = (id: string) => {
    onChange(id);
    setQuery(null);
  };
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <input
        ref={input}
        type="text"
        role="combobox"
        aria-label="Member"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={people[active] ? `${listId}-${active}` : undefined}
        autoComplete="off"
        placeholder={placeholder}
        value={query ?? chosen}
        disabled={disabled}
        className="w-40 min-w-0 bg-transparent text-base text-ink outline-none"
        onFocus={(e) => e.currentTarget.select()}
        onBlur={close}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (!open) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : -1;
            setActive((i) => (people.length ? (i + step + people.length) % people.length : 0));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            const person = people[active];
            if (person) pick(person.memberId);
          } else if (e.key === 'Tab') {
            // Leave the box as usual; the popover would otherwise keep focus.
            e.stopPropagation();
            close();
          }
        }}
      />
      {value && query === null && (
        <button
          type="button"
          aria-label="Clear member"
          disabled={disabled}
          className="px-1 text-muted hover:text-ink"
          onClick={() => {
            onChange('');
            input.current?.focus();
          }}
        >
          ×
        </button>
      )}
      {open &&
        createPortal(
          <div
            ref={list}
            id={listId}
            role="listbox"
            aria-label="Matching members"
            style={position}
            className="popover-enter floating fixed z-50 flex w-72 max-w-[calc(100vw-16px)] flex-col overflow-y-auto rounded-panel bg-ground p-1"
          >
            {waiting ? (
              <div className="px-2.5 py-1.5 text-base text-muted">Searching…</div>
            ) : results.isError ? (
              <div className="px-2.5 py-1.5 text-base text-muted">Search unavailable</div>
            ) : people.length === 0 ? (
              <div className="px-2.5 py-1.5 text-base text-muted">No members match</div>
            ) : (
              people.map((m, i) => (
                <div
                  key={m.memberId}
                  id={`${listId}-${i}`}
                  role="option"
                  // Focus stays in the box (aria-activedescendant); arrows and Enter work there.
                  tabIndex={-1}
                  aria-selected={i === active}
                  className={cx(
                    'cursor-pointer truncate rounded-control px-2.5 py-1.5 text-base text-ink',
                    i === active && 'bg-wash',
                  )}
                  onMouseEnter={() => setActive(i)}
                  // Keep focus in the box so its blur does not close the list first.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(m.memberId)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') pick(m.memberId);
                  }}
                >
                  {m.name ?? m.handle ?? 'Unnamed member'}
                  {m.handle && m.name && m.name !== m.handle && (
                    <span className="text-muted"> · {m.handle}</span>
                  )}
                </div>
              ))
            )}
          </div>,
          document.body,
        )}
    </span>
  );
}
