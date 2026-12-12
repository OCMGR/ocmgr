import { Link } from '@tanstack/react-router';
import { useCanWrite } from '../../api/permissions.js';
import { dayMonthYear } from '../../lib/language.js';
import { ago } from '../../lib/since.js';
import { Menu, MenuItem, Tag } from '../../ui/primitives.js';
import { StatusChip } from '../../ui/StatusChip.js';
import { useMemberSegments } from './use-segments.js';

/** The name, and which half of the segment this membership is. */
export function SegmentChipLabel({
  segment,
}: {
  segment: { name: string; kind: string; status?: string };
}) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="truncate">
        {segment.name}
        {segment.status ? ` · ${segment.status}` : ''}
      </span>
      <span className="text-fine text-muted">
        {segment.kind === 'both' ? 'manual and filter' : segment.kind}
      </span>
    </span>
  );
}

/**
 * The segments this person is in, under their tags.
 *
 * Each chip distinguishes filter membership from explicit membership. A filter
 * member can only be removed by changing the filter, so its chip links to the
 * segment and has no ×. Explicit membership is a decision a person can undo;
 * both `explicit` and `both` chips carry ×. Removing the manual reason from
 * `both` keeps the filter membership. The two reasons share one membership row,
 * distinguished by `kind`.
 *
 * "since <date>" is the title rather than a second line: the date matters when
 * you are looking for it and is noise the rest of the time.
 */
export function MemberSegments({ memberId, value }: { memberId: string; value: unknown }) {
  const canWrite = useCanWrite();
  const { segments, membership, toast, adding, setAdding, candidates, setStatus, vocabularyOf } =
    useMemberSegments({ value });
  /*
   * Every call reports through its own promise. `mutate`'s per-call callbacks
   * belong to the latest call only, so concurrent removals or status changes
   * would otherwise lose earlier toasts and refusals.
   */
  const refused = (e: unknown) =>
    toast({ message: e instanceof Error ? e.message : String(e), tone: 'error' });

  /*
   * The chip sets the status (ADR 0036, decision 6): a menu of the segment's
   * own vocabulary beside the chip, for a segment that has one. A filter member
   * keeps it without being pinned into the segment.
   */
  const statusMenu = (segment: { id: string; name: string; status?: string }) => {
    const vocabulary = segment.id === '' ? [] : vocabularyOf(segment.id);
    if (!canWrite || vocabulary.length === 0) return null;
    return (
      <Menu
        label={
          segment.status === undefined ? (
            <span className="text-badge text-muted">Status</span>
          ) : (
            <StatusChip status={segment.status} vocabulary={vocabulary} />
          )
        }
        align="left"
      >
        {(close) => (
          <>
            {vocabulary.map((v) => (
              <MenuItem
                key={v.key}
                selected={segment.status === v.key}
                onClick={() => {
                  close();
                  setStatus
                    .mutateAsync({ segmentId: segment.id, memberIds: [memberId], status: v.key })
                    .then(
                      () => toast({ message: `Marked “${v.label}” in “${segment.name}”.` }),
                      refused,
                    );
                }}
              >
                {v.label}
              </MenuItem>
            ))}
            {segment.status !== undefined && (
              <MenuItem
                onClick={() => {
                  close();
                  setStatus
                    .mutateAsync({ segmentId: segment.id, memberIds: [memberId], status: null })
                    .catch(refused);
                }}
              >
                Clear status
              </MenuItem>
            )}
          </>
        )}
      </Menu>
    );
  };

  return (
    <div className="flex flex-col items-start gap-1.5" data-testid="member-segments">
      {segments.map((segment) => {
        const since =
          segment.enteredAt === undefined
            ? undefined
            : `In this segment since ${ago(segment.enteredAt)}`;
        const menu = statusMenu(segment);
        // With a vocabulary the status is the menu's chip; the label need not say it twice.
        const label = menu === null ? segment : { name: segment.name, kind: segment.kind };
        if (segment.kind === 'explicit' || segment.kind === 'both') {
          return (
            <span
              key={`${segment.id}-${segment.name}`}
              title={since}
              className="flex w-full items-center gap-1"
            >
              <Tag
                removeLabel={`Remove from segment ${segment.name}`}
                onRemove={
                  !canWrite
                    ? undefined
                    : () =>
                        membership
                          .mutateAsync({
                            segmentId: segment.id === '' ? segment.name : segment.id,
                            memberIds: [memberId],
                            remove: true,
                          })
                          .then(
                            () =>
                              toast({
                                message:
                                  segment.kind === 'both'
                                    ? `Removed manual membership in “${segment.name}”; the filter still matches.`
                                    : `Removed from “${segment.name}”.`,
                              }),
                            refused,
                          )
                }
              >
                {segment.id === '' ? (
                  <SegmentChipLabel segment={label} />
                ) : (
                  <Link
                    to="/segments"
                    search={{ open: segment.id, tab: 'members' }}
                    className="hover:underline"
                  >
                    <SegmentChipLabel segment={label} />
                  </Link>
                )}
              </Tag>
              {menu}
              {segment.enteredAt && (
                <span className="ml-auto text-fine text-muted">
                  entered {dayMonthYear(segment.enteredAt)}
                </span>
              )}
            </span>
          );
        }
        return segment.id === '' ? (
          <span key={segment.name} title={since}>
            <Tag>
              <SegmentChipLabel segment={label} />
            </Tag>
          </span>
        ) : (
          <span key={segment.id} className="flex w-full items-center gap-1">
            <Link
              to="/segments"
              search={{ open: segment.id, tab: 'filter' }}
              title={since}
              className="inline-flex max-w-full items-center gap-1 rounded-chip bg-wash px-[7px] py-[2px] text-badge text-ink hover:bg-rule"
            >
              <SegmentChipLabel segment={label} />
            </Link>
            {menu}
            {segment.enteredAt && (
              <span className="ml-auto text-fine text-muted">
                entered {dayMonthYear(segment.enteredAt)}
              </span>
            )}
          </span>
        );
      })}
      {!canWrite ? null : adding ? (
        <select
          // biome-ignore lint/a11y/noAutofocus: opened by the button beside it.
          autoFocus
          aria-label="Add to a segment"
          value=""
          onChange={(e) => {
            const id = e.target.value;
            setAdding(false);
            if (id === '') return;
            const name = candidates.find((s) => s.id === id)?.name ?? 'the segment';
            membership
              .mutateAsync({ segmentId: id, memberIds: [memberId] })
              .then(() => toast({ message: `Added to “${name}”.` }), refused);
          }}
          onBlur={() => setAdding(false)}
          className="rounded-chip border border-rule bg-ground px-[7px] py-[2px] text-badge text-ink"
        >
          <option value="">Choose a segment…</option>
          {candidates.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      ) : (
        <button
          type="button"
          onClick={() => setAdding(true)}
          className="pressable rounded-chip border border-dashed border-faint px-[7px] py-[2px] text-badge text-muted hover:text-ink"
        >
          + segment
        </button>
      )}
    </div>
  );
}
