import type { ReactNode } from 'react';
import { docsUrl } from '../lib/docs.js';
import { Menu, MenuItem } from './primitives.js';
import { Tooltip } from './Tooltip.js';

/** URL vocabulary; undefined is community, true is everyone, 'only' is staff. */
export type ScopeValue = 'community' | 'everyone' | 'team';
const labels = { community: 'Community', everyone: 'Everyone', team: 'Team only' } as const;
const allScopes: readonly ScopeValue[] = ['community', 'everyone', 'team'];
const explanation =
  'Community excludes staff and members whose accounts are all classified as bots. Staff have a verified team-domain email or the team tag.';
export function scopeFromSearch(team?: boolean | 'only'): ScopeValue {
  return team === 'only' ? 'team' : team === true ? 'everyone' : 'community';
}
export function scopeSearch(value: ScopeValue): true | 'only' | undefined {
  return value === 'team' ? 'only' : value === 'everyone' ? true : undefined;
}
export function Scope({
  value,
  onChange,
  options = allScopes,
  extra,
}: {
  value: ScopeValue;
  onChange: (value: ScopeValue) => void;
  options?: readonly ScopeValue[] | undefined;
  extra?: (close: () => void) => ReactNode;
}) {
  return (
    <Menu
      label={labels[value]}
      align="left"
      triggerClassName="pressable inline-flex h-control items-center gap-1.5 rounded-control border border-input-rule px-2.5 py-1.5 text-base text-ink hover:bg-wash"
    >
      {(close) => (
        <>
          {options.map((option) => (
            <MenuItem
              key={option}
              selected={option === value}
              onClick={() => {
                onChange(option);
                close();
              }}
            >
              {labels[option]}
            </MenuItem>
          ))}
          {extra?.(close)}
        </>
      )}
    </Menu>
  );
}

export function ScopeStatus({
  value = 'community',
  teamExcluded,
  teamExcludedLabel,
  compact = false,
}: {
  value?: ScopeValue;
  teamExcluded: number;
  teamExcludedLabel?: string;
  compact?: boolean;
}) {
  if (compact && value === 'community' && teamExcluded === 0) return null;
  const n = teamExcludedLabel ?? teamExcluded.toLocaleString('en-GB');
  const text =
    value === 'team'
      ? 'team only'
      : value === 'everyone'
        ? `includes ${n} team`
        : `${compact ? '' : 'community only'}${teamExcluded > 0 ? `${compact ? '' : ', '}excludes ${n} team` : ''}`;
  return (
    <Tooltip content={explanation} docsHref={docsUrl('admin/workspace', 'what-team-changes')}>
      <span className="text-base text-muted">{text}</span>
    </Tooltip>
  );
}
