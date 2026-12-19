import { useState } from 'react';
import { type Report, ReportTagLimitError, useSaveReport } from '../api/reports.js';
import { SearchInput } from '../ui/Field.js';
import { Control, FilterChip, Menu, MenuItem, Tag, TagIcon } from '../ui/primitives.js';
import { useToast } from '../ui/Toast.js';

export type TagFilter = string | null | undefined; // null selects untagged, undefined selects all
export type TagSelection = { kind: 'edit'; report: Report } | { kind: 'bulk'; ids: string[] };
type TagOption = { name: string; count: number };
export function reportTags(reports: Report[]) {
  const tags = new Map<string, TagOption>();
  for (const report of reports) {
    for (const name of report.tags ?? []) {
      const key = name.toLowerCase();
      const tag = tags.get(key);
      if (tag) tag.count++;
      else tags.set(key, { name, count: 1 });
    }
  }
  return [...tags.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function TagChoices({
  options,
  total,
  untagged,
  onPick,
}: {
  options: TagOption[];
  total: number;
  untagged: number;
  onPick: (tag: TagFilter) => void;
}) {
  const [search, setSearch] = useState('');
  const visible = options.filter(({ name }) =>
    name.toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <div className="flex w-[280px] max-w-full flex-col">
      <SearchInput
        label="Find a tag"
        placeholder="Find a tag"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className="mx-3 my-2"
      />
      <MenuItem selected onClick={() => onPick(undefined)}>
        All reports <span className="ml-auto">{total}</span>
      </MenuItem>
      <MenuItem onClick={() => onPick(null)}>
        Untagged <span className="ml-auto">{untagged}</span>
      </MenuItem>
      <span className="mt-1 border-t border-rule px-3 pt-3 pb-1 text-fine text-muted">
        Shared tags
      </span>
      {visible.map(({ name, count }) => (
        <button
          type="button"
          role="menuitem"
          key={name}
          className="flex items-center gap-2 px-3 py-2 text-base hover:bg-wash"
          onClick={() => onPick(name)}
        >
          <TagIcon />
          <span className="min-w-0 truncate">{name}</span>
          <span className="ml-auto text-fine text-muted">{count}</span>
        </button>
      ))}
      {!visible.length && (
        <p className="px-3 py-2 text-base text-muted">
          {search ? 'No matching tags' : 'No tags yet'}
        </p>
      )}
    </div>
  );
}

export function ReportTagFilter({
  reports,
  tag,
  onChange,
}: {
  reports: Report[];
  tag: TagFilter;
  onChange: (tag: TagFilter) => void;
}) {
  if (tag !== undefined)
    return <FilterChip label={tag ?? 'Untagged'} onRemove={() => onChange(undefined)} />;
  return (
    <Menu
      align="left"
      label={
        <>
          <TagIcon />
          Tags
        </>
      }
    >
      {(close) => (
        <TagChoices
          options={reportTags(reports)}
          total={reports.length}
          untagged={reports.filter((r) => !r.tags?.length).length}
          onPick={(choice) => {
            onChange(choice);
            close();
          }}
        />
      )}
    </Menu>
  );
}

export function ReportStar({ report }: { report: Report }) {
  const save = useSaveReport();
  const toast = useToast();
  return (
    <button
      type="button"
      aria-pressed={!!report.starred}
      aria-label={`Star ${report.name}`}
      title={report.starred ? 'Remove from your starred reports' : 'Star for yourself'}
      disabled={save.isPending}
      className="inline-flex size-8 shrink-0 items-center justify-center rounded-control text-muted hover:bg-wash hover:text-accent aria-pressed:text-accent disabled:opacity-50 max-md:size-10"
      onClick={() =>
        save.mutate(
          { id: report.id, starred: !report.starred },
          { onError: (e) => toast({ tone: 'error', message: e.message }) },
        )
      }
    >
      <svg
        aria-hidden="true"
        width="18"
        height="18"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
        fill={report.starred ? 'currentColor' : 'none'}
      >
        <path d="M12 2.8 14.95 8.74 21.55 9.7 16.78 14.35 17.9 20.91 12 17.81 6.1 20.91 7.22 14.35 2.45 9.7 9.05 8.74Z" />
      </svg>
    </button>
  );
}

function tagLimitMessage(report: Report, selection: TagSelection) {
  const name = `“${report.name}”`;
  if (selection.kind === 'edit') return `${name} would exceed 20 tags. Remove a tag and try again.`;
  if ((report.tags ?? []).length >= 20) {
    return selection.ids.length > 1
      ? `${name} already has 20 tags. Deselect this report to continue.`
      : `${name} already has 20 tags. Edit its tags to remove one before adding another.`;
  }
  return selection.ids.length > 1
    ? `${name} would exceed 20 tags. Choose fewer tags or deselect this report.`
    : `${name} would exceed 20 tags. Choose fewer tags and try again.`;
}

export function ReportTagEditor({
  selection,
  reports,
  onCancel,
  clearError,
  onSave,
  pending,
  error,
  untagged,
}: {
  selection: TagSelection;
  reports: Report[];
  onCancel: () => void;
  clearError: () => void;
  onSave: (tags: string[]) => void;
  pending: boolean;
  error: Error | null;
  untagged: boolean;
}) {
  const single = selection.kind === 'edit' ? selection.report : undefined;
  const count = selection.kind === 'bulk' ? selection.ids.length : 1;
  const [chosen, setChosen] = useState<string[]>(single?.tags ?? []);
  const [search, setSearch] = useState('');
  const input = search.trim();
  const options = reportTags(reports);
  const key = input.toLowerCase();
  const selected = (name: string) => chosen.some((t) => t.toLowerCase() === name.toLowerCase());
  const toggle = (name: string) => {
    if (error instanceof ReportTagLimitError) clearError();
    setChosen(
      selected(name)
        ? chosen.filter((t) => t.toLowerCase() !== name.toLowerCase())
        : [...chosen, name],
    );
    setSearch('');
  };
  const exact = options.find((o) => o.name.toLowerCase() === key);
  const canCreate = !!input && !selected(input) && !exact;
  const label = `${count} ${count === 1 ? 'report' : 'reports'}`;
  const limit = chosen.length >= 20;
  const targets = new Set(selection.kind === 'bulk' ? selection.ids : []);
  const overflow = reports.find(
    (report) =>
      targets.has(report.id) &&
      (report.tags ?? []).filter((name) => !selected(name)).length + chosen.length > 20,
  );
  const rejected = error instanceof ReportTagLimitError ? error : null;
  const failed =
    rejected &&
    (single || reports.find((report) => report.id === rejected.reportId && targets.has(report.id)));
  const blocked = failed ?? overflow;
  return (
    <section className="report-detail" aria-label="Organize reports">
      <h2>
        {single
          ? `Edit tags for ${single.name}`
          : count
            ? `Add tags to ${label}`
            : 'Select reports to tag'}
      </h2>
      <p className="mt-2 text-row text-muted">
        Everyone in this workspace can use these tags to find reports.
      </p>
      <fieldset
        disabled={pending}
        className="raised my-6 flex min-w-0 flex-col gap-3 rounded-sheet bg-raised p-5"
      >
        {chosen.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {chosen.map((name) => (
              <Tag key={name} onRemove={() => toggle(name)}>
                {name}
              </Tag>
            ))}
          </div>
        )}
        <SearchInput
          label="Find or create a tag"
          placeholder="Find or create a tag"
          value={search}
          maxLength={60}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              input &&
              !selected(input) &&
              !limit &&
              !e.nativeEvent.isComposing
            )
              toggle(exact?.name ?? input);
          }}
        />
        {canCreate && (
          <button
            type="button"
            disabled={limit}
            className="text-left text-base font-medium break-all text-accent-text"
            onClick={() => toggle(input)}
          >
            + Create “{input}”
          </button>
        )}
        <div className="flex justify-between px-3 text-fine text-muted">
          <span>Shared tags</span>
          <span>Reports</span>
        </div>
        <div className="max-h-[40vh] overflow-auto">
          {options
            .filter((o) => o.name.toLowerCase().includes(key))
            .map(({ name, count }) => (
              <label
                key={name}
                className="flex cursor-pointer items-center gap-3 rounded-control px-3 py-3 text-row hover:bg-wash has-checked:bg-accent-wash"
              >
                <input
                  type="checkbox"
                  aria-label={name}
                  className="size-4 shrink-0 accent-accent"
                  disabled={limit && !selected(name)}
                  checked={selected(name)}
                  onChange={() => toggle(name)}
                />
                <span className="min-w-0 break-words">{name}</span>
                <span className="ml-auto text-base text-muted">{count}</span>
              </label>
            ))}
          {!options.length && !input && (
            <p className="p-3 text-base text-muted">
              Type a name above to create the first report tag.
            </p>
          )}
        </div>
        {limit && !blocked && (
          <p className="text-fine text-muted">A report can have up to 20 tags.</p>
        )}
      </fieldset>
      {blocked && (
        <p role="alert" className="report-error">
          {rejected?.progress}
          {tagLimitMessage(blocked, selection)}
        </p>
      )}
      {error && !rejected && (
        <p role="alert" className="report-error">
          {error.message}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {untagged && chosen.length > 0 && (
          <span className="mr-auto text-base text-muted">
            Tagged reports will leave the Untagged list.
          </span>
        )}
        <Control variant="ghost" onClick={onCancel} disabled={pending}>
          Cancel
        </Control>
        <Control
          variant="accent"
          disabled={pending || !!overflow || !count || (!single && !chosen.length) || canCreate}
          onClick={() => onSave(chosen)}
        >
          {pending
            ? 'Saving…'
            : single
              ? 'Save tags'
              : chosen.length
                ? `Add ${chosen.length} ${chosen.length === 1 ? 'tag' : 'tags'} to ${label}`
                : 'Add tags'}
        </Control>
      </div>
    </section>
  );
}
