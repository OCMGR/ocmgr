import { useEffect, useState } from 'react';
import type { RoutingRule } from '../api/client.js';
import { useMember, useMembers } from '../api/queries.js';
export function MemberCondition({
  value,
  saved,
  placeholder = 'Choose a member',
  disabled,
  onChange,
}: {
  value: string;
  saved?: RoutingRule['member'];
  placeholder?: string;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [settled, setSettled] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSettled(query.trim()), 180);
    return () => clearTimeout(timer);
  }, [query]);
  const results = useMembers(settled, {});
  const people = results.data?.pages.flatMap((page) => page.members) ?? [];
  const savedName = saved?.id === value ? saved.name : undefined;
  const held = value && !people.some((m) => m.memberId === value);
  const profile = useMember(held && !savedName ? value : undefined);
  return (
    <>
      <input
        type="search"
        aria-label="Find a member"
        placeholder="Search names"
        value={query}
        disabled={disabled}
        className="w-32 bg-transparent text-base"
        onChange={(e) => setQuery(e.target.value)}
      />
      <select
        aria-label="Member"
        value={value}
        disabled={disabled || settled !== query.trim()}
        className="max-w-48 bg-transparent text-base"
        onChange={(e) => {
          onChange(e.target.value);
          setQuery('');
        }}
      >
        <option value="">
          {results.isError ? 'Search unavailable' : results.isPending ? 'Loading…' : placeholder}
        </option>
        {held && (
          <option value={value}>
            {savedName ?? profile.data?.name ?? profile.data?.handle ?? 'Selected member'}
          </option>
        )}
        {people.map((m) => (
          <option key={m.memberId} value={m.memberId}>
            {m.name ?? m.handle ?? 'Unnamed member'}
            {m.handle && m.name && m.name !== m.handle ? ` · ${m.handle}` : ''}
          </option>
        ))}
      </select>
    </>
  );
}
