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
import type { MemberSearch, RoutingRule } from '../api/client.js';
import { type MemberFilter, useMember, useMembers } from '../api/queries.js';
import { isEnter } from '../lib/enter.js';
import { cx } from './primitives.js';
import { usePopover } from './usePopover.js';

const SHOWN = 8;
type Person = MemberSearch['members'][number];
const label = (person: Person) => person.name ?? person.handle ?? 'Unnamed member';

export function MemberCondition({
  value,
  saved,
  team,
  placeholder = 'Search members',
  disabled,
  boxed = false,
  onChange,
}: {
  value: string;
  saved?: RoutingRule['member'];
  team?: MemberFilter['team'];
  /** What the empty box says, e.g. "All members" where empty means no filter. */
  placeholder?: string;
  disabled: boolean;
  /** In a toolbar the box has the outline its neighbours have; in a sentence it has none. */
  boxed?: boolean;
  onChange: (id: string) => void;
}) {
  // null while the box shows the chosen member rather than a search.
  const [query, setQuery] = useState<string | null>(null);
  const [settled, setSettled] = useState('');
  const [activeId, setActiveId] = useState<string>();
  const [picked, setPicked] = useState<{ id: string; name: string }>();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const typed = query?.trim() ?? '';
  const open = !disabled && typed !== '';
  useEffect(() => {
    if (!open) {
      setSettled('');
      return;
    }
    const timer = setTimeout(() => setSettled(typed), 180);
    return () => clearTimeout(timer);
  }, [open, typed]);
  const results = useMembers(settled, { team }, { enabled: open && settled === typed });
  const waiting = settled !== typed || results.isPending;
  // A failed refetch can still carry cached data. Enter must only pick a visible option.
  const people =
    open && !waiting && !results.isError
      ? (results.data?.pages[0]?.members ?? []).slice(0, SHOWN)
      : [];
  const active = Math.max(
    0,
    people.findIndex((m) => m.memberId === activeId),
  );
  const activeOption = people[active] ? `${listId}-${active}` : undefined;
  useEffect(() => {
    if (activeOption) document.getElementById(activeOption)?.scrollIntoView({ block: 'nearest' });
  }, [activeOption]);
  const savedName =
    picked?.id === value ? picked.name : saved?.id === value ? saved.name : undefined;
  const profile = useMember(value && !savedName ? value : undefined, []);
  const chosen = value
    ? (savedName ?? profile.data?.name ?? profile.data?.handle ?? 'Selected member')
    : '';
  const close = useCallback(() => setQuery(null), []);
  useEffect(() => {
    if (disabled) close();
    else if (query === null && document.activeElement === input.current) input.current?.select();
  }, [disabled, close, query]);
  const position = usePopover(open, input, list, close, 'left', 'below');
  const pick = (person: Person) => {
    setPicked({ id: person.memberId, name: label(person) });
    onChange(person.memberId);
    close();
  };
  return (
    <span
      className={cx(
        'inline-flex min-w-0 items-center gap-1',
        boxed &&
          'h-control rounded-control border border-input-rule bg-ground px-2.5 focus-within:border-accent',
      )}
    >
      <input
        ref={input}
        type="text"
        role="combobox"
        aria-label="Member"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeOption}
        autoComplete="off"
        placeholder={placeholder}
        value={query ?? chosen}
        disabled={disabled}
        className={cx(
          'w-40 min-w-0 bg-transparent text-base text-ink',
          boxed && 'outline-none placeholder:text-muted',
        )}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={close}
        onChange={(e) => {
          setActiveId(undefined);
          setQuery(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape' && query !== null) {
            e.preventDefault();
            e.stopPropagation();
            close();
            return;
          }
          if (!open) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : -1;
            if (people.length)
              setActiveId(people[(active + step + people.length) % people.length]?.memberId);
          } else if (isEnter(e)) {
            e.preventDefault();
            const person = people[active];
            if (person) pick(person);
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
            setPicked(undefined);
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
            style={position}
            className="popover-enter floating fixed z-50 flex w-72 max-w-[calc(100vw-16px)] flex-col overflow-y-auto rounded-panel bg-ground p-1"
          >
            {!people.length && (
              <div role="status" className="px-2.5 py-1.5 text-base text-muted">
                {waiting
                  ? 'Searching…'
                  : results.isError
                    ? 'Search unavailable'
                    : 'No members match'}
              </div>
            )}
            <div id={listId} role="listbox" aria-label="Matching members" aria-busy={waiting}>
              {people.map((m, i) => (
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
                  onMouseEnter={() => setActiveId(m.memberId)}
                  // Keep focus in the box so its blur does not close the list first.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(m)}
                  onKeyDown={(e) => {
                    if (isEnter(e)) pick(m);
                  }}
                >
                  {label(m)}
                  {m.handle && m.name && m.name !== m.handle && (
                    <span className="text-muted"> · {m.handle}</span>
                  )}
                </div>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </span>
  );
}
