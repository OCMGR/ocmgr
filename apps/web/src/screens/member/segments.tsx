import { Link } from '@tanstack/react-router';
import type { Member } from '../../api/client.js';
import { useCanWrite } from '../../api/permissions.js';
import { dayMonthYear } from '../../lib/language.js';
import { ago } from '../../lib/since.js';
import { Select } from '../../ui/Field.js';
import { Menu, MenuItem, SegmentsIcon, TagIcon } from '../../ui/primitives.js';
import { StatusChip } from '../../ui/StatusChip.js';
import { PanelHeader, PanelRow, panelAction, panelFooter, profileCard } from './parts.js';
import { useMemberSegments } from './use-segments.js';

/** Who put a tag on. A teammate goes unnamed to a viewer, or once they have left. */
function addedBy(by: Member['tagAssignments'][number]['addedBy']): string {
  switch (by?.type) {
    case 'user':
      return ` by ${by.name ?? 'a teammate'}`;
    case 'api_key':
      return ' via API';
    case 'operator':
      return ' from the terminal';
    case 'system':
      return ' automatically';
    default:
      return '';
  }
}

export function MemberSegments({ member, onAddTag }: { member: Member; onAddTag: () => void }) {
  const { memberId, tags, tagAssignments } = member;
  const canWrite = useCanWrite();
  const { segments, membership, toast, adding, setAdding, candidates, setStatus, vocabularyOf } =
    useMemberSegments({ value: member.segments });
  /*
   * Every call reports through its own promise. `mutate`'s per-call callbacks
   * belong to the latest call only, so concurrent removals or status changes
   * would otherwise lose earlier toasts and refusals.
   */
  const refused = (e: unknown) =>
    toast({ message: e instanceof Error ? e.message : String(e), tone: 'error' });

  /*
   * The chip sets the status (ADR 0036, decision 6): a menu of the segment's
   * own vocabulary beside the membership reason, for a segment that has one. A filter member
   * keeps it without being pinned into the segment.
   */
  const statusMenu = (segment: { id: string; name: string; status?: string }) => {
    const vocabulary = segment.id === '' ? [] : vocabularyOf(segment.id);
    if (vocabulary.length === 0) return null;
    if (!canWrite)
      return segment.status ? <StatusChip status={segment.status} vocabulary={vocabulary} /> : null;
    return (
      <Menu
        label={
          segment.status === undefined ? (
            <span className="text-badge text-muted">Status</span>
          ) : (
            <span
              className="flex min-w-0 max-w-28"
              title={vocabulary.find((v) => v.key === segment.status)?.label ?? segment.status}
            >
              <StatusChip status={segment.status} vocabulary={vocabulary} />
            </span>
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
    <section className={`${profileCard} flex flex-col gap-3`} data-testid="member-segments">
      <PanelHeader title="Segments & tags" />
      {segments.map((segment) => {
        const manual = segment.kind !== 'filter';
        const reason = segment.kind === 'both' ? 'Manual and filter' : manual ? 'Manual' : 'Filter';
        const menu = statusMenu(segment);
        const name = (
          <span
            title={
              segment.enteredAt ? `In this segment since ${ago(segment.enteredAt)}` : undefined
            }
          >
            {segment.name}
          </span>
        );
        return (
          <PanelRow
            key={`segment-${segment.id || segment.name}`}
            icon={
              <span className="text-muted">
                <SegmentsIcon />
              </span>
            }
            title={
              segment.id === '' ? (
                name
              ) : (
                <Link
                  to="/segments"
                  search={{ open: segment.id, tab: manual ? 'members' : 'filter' }}
                  className="hover:underline"
                >
                  {name}
                </Link>
              )
            }
            action={
              canWrite &&
              manual && (
                <button
                  type="button"
                  aria-label={`Remove from segment ${segment.name}`}
                  className="-my-1 flex size-7 shrink-0 items-center justify-center text-section text-muted hover:text-ink"
                  onClick={() =>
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
                  ×
                </button>
              )
            }
          >
            <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
              {reason}
              {segment.enteredAt && (
                <>
                  {' '}
                  ·{' '}
                  <time className="whitespace-nowrap" dateTime={segment.enteredAt}>
                    entered {dayMonthYear(segment.enteredAt)}
                  </time>
                </>
              )}
              {menu ?? (segment.status && <span>· {segment.status}</span>)}
            </div>
          </PanelRow>
        );
      })}
      {tags.map((tag, index) => {
        // By place, not by name: two masked names can read the same.
        const listed = tagAssignments?.[index];
        const assignment = listed?.name === tag ? listed : undefined;
        return (
          <PanelRow
            // biome-ignore lint/suspicious/noArrayIndexKey: two masked names can read the same.
            key={`tag-${index}-${tag}`}
            icon={
              <span className="text-muted">
                <TagIcon />
              </span>
            }
            title={tag}
          >
            Tag
            {assignment && (
              <>
                {' '}
                ·{' '}
                <time className="whitespace-nowrap" dateTime={assignment.addedAt}>
                  added {dayMonthYear(assignment.addedAt)}
                </time>
                {addedBy(assignment.addedBy)}
              </>
            )}
          </PanelRow>
        );
      })}
      {!segments.length && !tags.length && (
        <p className="text-cell text-muted">No segments or tags yet.</p>
      )}
      {canWrite && (
        <div className={panelFooter}>
          {adding ? (
            <Select
              autoFocus
              label="Add to a segment"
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
              className="max-w-full"
            >
              <option value="">Choose a segment…</option>
              {candidates.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          ) : (
            <button type="button" onClick={() => setAdding(true)} className={panelAction}>
              + Segment
            </button>
          )}
          <button type="button" onClick={onAddTag} className={panelAction}>
            + Tag
          </button>
        </div>
      )}
    </section>
  );
}
