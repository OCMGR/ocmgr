import { Link } from '@tanstack/react-router';
import { type ReactNode, useId } from 'react';
import { SearchInput } from './Field.js';
import { IntegrationIcon } from './IntegrationIcon.js';
import { cx } from './primitives.js';
import { StatusDot } from './StatusDot.js';

export type Integration = {
  kind: string;
  name: string;
  description: string;
  category: string;
  credential?: string;
  connected?: boolean;
  disabledReason?: string;
};

export function CatalogueToolbar({
  area,
  groups,
  category,
  onCategory,
  search,
  onSearch,
}: {
  area: 'sources' | 'destinations';
  groups: { key: string; label: string; count: number }[];
  category: string;
  onCategory: (value: string) => void;
  search: string;
  onSearch: (value: string) => void;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <div className="flex max-w-full flex-wrap gap-0.5 rounded-lg bg-wash p-0.5">
        {groups.map(({ key, label, count }) => (
          <button
            key={key}
            type="button"
            aria-pressed={category === key}
            className={cx(
              'pressable rounded-control px-2.5 py-1.5 text-base',
              category === key ? 'raised bg-raised font-semibold' : 'text-muted hover:text-ink',
            )}
            onClick={() => onCategory(key)}
          >
            {label} {count}
          </button>
        ))}
      </div>
      <SearchInput
        label={area === 'sources' ? 'Search connectors' : 'Search destinations'}
        placeholder={'Search ' + area}
        value={search}
        onChange={(e) => onSearch(e.target.value)}
        className="w-full md:w-[286px]"
      />
    </div>
  );
}

export function IntegrationGrid({
  children,
  single = false,
}: {
  children: ReactNode;
  single?: boolean;
}) {
  return (
    <div
      className={cx('grid min-w-0 grid-cols-1 gap-3.5', !single && 'md:grid-cols-2 lg:grid-cols-3')}
    >
      {children}
    </div>
  );
}

export function IntegrationTile({
  item,
  selected = false,
  compact = false,
  filtered = false,
  onSelect,
}: {
  item: Integration;
  selected?: boolean;
  compact?: boolean;
  filtered?: boolean;
  onSelect?: () => void;
}) {
  const TitleRow = onSelect ? 'span' : 'div';
  const Title = onSelect ? 'span' : 'h3';
  const descriptionId = useId();
  const actionId = useId();
  const className = cx(
    'flex min-w-0 flex-col gap-2 rounded-panel border bg-ground text-left shadow-xs hover:border-accent focus-visible:outline-accent',
    compact ? 'min-h-[148px] px-4 py-3.5' : 'min-h-[171px] px-5 py-[18px]',
    selected ? 'border-accent ring-2 ring-accent-wash' : 'border-rule',
    item.disabledReason && 'cursor-not-allowed bg-panel hover:border-rule',
  );
  const content = (
    <>
      <TitleRow className="flex min-h-[34px] w-full items-center gap-3">
        <IntegrationIcon kind={item.kind} />
        <Title className="min-w-0 text-[16px] leading-[22px] font-semibold tracking-[-0.015em]">
          {item.name}
        </Title>
        {item.connected && (
          <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-fine text-muted">
            <StatusDot tone="healthy" />
            Connected
          </span>
        )}
      </TitleRow>
      <span id={descriptionId} className="grow text-[14px] leading-5 text-muted">
        {item.description}
      </span>
      <span className="flex w-full flex-wrap items-center justify-between gap-1.5">
        <span className="rounded-chip bg-wash px-2 py-0.5 text-fine text-muted">
          {filtered && item.credential ? item.credential : item.category}
        </span>
        <span
          id={actionId}
          className={cx(
            'text-base font-medium',
            item.disabledReason ? 'text-muted' : 'text-accent-text',
          )}
        >
          {item.disabledReason ??
            (selected ? 'Selected ✓' : item.connected ? 'Add another →' : 'Set up →')}
        </span>
      </span>
    </>
  );
  return onSelect ? (
    <button
      type="button"
      disabled={!!item.disabledReason}
      aria-label={item.name}
      aria-describedby={`${descriptionId} ${actionId}`}
      aria-pressed={selected || undefined}
      className={className}
      onClick={onSelect}
    >
      {content}
    </button>
  ) : (
    <Link
      to="/sources/connect/$kind"
      params={{ kind: item.kind }}
      aria-current={selected ? 'page' : undefined}
      className={className}
    >
      {content}
    </Link>
  );
}

// Keep the starting selection varied even when a registry groups similar tools together.
const featured = {
  sources: [
    'discord',
    'discourse',
    'teams',
    'piece:posthog',
    'piece:reddit',
    'csv',
    'slack',
    'github',
    'piece:hubspot',
    'piece:zoom',
  ],
  destinations: [
    'piece:salesforce',
    'bigquery',
    'claude_routine',
    'amplitude',
    'piece:postgres',
    'webhook',
    'piece:hubspot',
    'piece:snowflake',
    'piece:google-sheets',
  ],
};

export function prioritize(items: Integration[], kinds: string[]) {
  const ranks = new Map(kinds.map((kind, i) => [kind, i]));
  return [...items].sort(
    (a, b) => (ranks.get(a.kind) ?? kinds.length) - (ranks.get(b.kind) ?? kinds.length),
  );
}

export function Explore({
  area,
  items,
  onSelect,
  onBrowse,
}: {
  area: 'sources' | 'destinations';
  items: Integration[];
  onSelect?: (item: Integration) => void;
  onBrowse?: () => void;
}) {
  const suggested = prioritize(
    items.filter((i) => !i.connected && !i.disabledReason),
    featured[area],
  ).slice(0, 6);
  if (!suggested.length) return null;
  const browse = 'Browse all ' + items.length + ' ' + area + ' →';
  return (
    <section className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-section font-semibold">Explore {area}</h2>
        {onBrowse ? (
          <button
            type="button"
            className="text-base font-medium text-accent-text"
            onClick={onBrowse}
          >
            {browse}
          </button>
        ) : (
          <Link className="text-base font-medium text-accent-text" to="/sources/connect">
            {browse}
          </Link>
        )}
      </div>
      <IntegrationGrid>
        {suggested.map((item) => (
          <IntegrationTile
            key={item.kind}
            item={item}
            compact
            {...(onSelect ? { onSelect: () => onSelect(item) } : {})}
          />
        ))}
      </IntegrationGrid>
    </section>
  );
}
