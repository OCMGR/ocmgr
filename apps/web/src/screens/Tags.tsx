/**
 * Tags: the community's own labels, and who carries each one (ADR 0023).
 *
 * The list shares the Segments layout: a segment is a saved question whose
 * answer moves on its own; a tag is somebody's decision about one person that
 * stays until somebody undoes it. The two sit together in the sidebar.
 *
 * What the screen says, and why:
 *
 * - **The count links to the people.** `memberCount` is on the row (one
 *   request for the table), and clicking it opens Members filtered by the tag,
 *   which is the question "who are they" answered by the screen that can.
 * - **Creating is a form, not a side effect.** A name typed on a member's page
 *   also creates a tag (`tag_member` does that on purpose), but a tag made
 *   here gets a description, which is the thing the *next* person needs when
 *   the list has thirty names on it. Re-using a name returns the existing tag
 *   rather than a near-duplicate, so the form cannot make "Champion" beside
 *   "champion".
 * - **Deleting archives.** Every member loses the tag and the row keeps its id,
 *   so the audit rows that name it still resolve and re-creating the name
 *   revives it. The confirmation says how many people are about to lose it,
 *   because that is the number the decision is about.
 * - **`team` is not a tag like the others.** It marks somebody as one of your
 *   own and takes them out of every community count, so the form says so
 *   before anybody types it.
 */

import { segmentReferencesTag } from '@ocmgr/core/segment-filter';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { expectedFor } from '../api/edit.js';
import { useCanWrite } from '../api/permissions.js';
import { useUpdateTag } from '../api/queries.js';
import { useSegments } from '../api/segments.js';
import { type TagRow, useAllTags, useCreateTag, useDeleteTag } from '../api/tags.js';
import { counted } from '../lib/counted.js';
import { isEnter } from '../lib/enter.js';
import { isUuid } from '../lib/routing-draft.js';
import { shortAgo } from '../lib/since.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Confirm } from '../ui/Confirm.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, SearchInput, Textarea, TextInput } from '../ui/Field.js';
import { Segmented } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx, MenuItem, MoreMenu } from '../ui/primitives.js';
import { grouped, PageHeader, usePhone } from '../ui/Shell.js';
import { Skeleton } from '../ui/Skeleton.js';
import { Table, TableHead, Th } from '../ui/Table.js';
import { useToast } from '../ui/Toast.js';
import { TagsEmpty } from './empty-states.js';

const SKELETON_ROWS = ['a', 'b', 'c', 'd', 'e'] as const;

export function Tags() {
  // A fresh cache hit can show this view before the first fetch after mount.
  const [wasFirstRun, setWasFirstRun] = useState(false);
  const phone = usePhone();
  const [kind, setKind] = useState<'people' | 'companies' | 'activity'>('people');
  const canWrite = useCanWrite();
  const search = useSearch({ from: '/tags' });
  const navigate = useNavigate();
  const toast = useToast();
  const [query, setQuery] = useState('');
  const archived = search.tab === 'archived';
  const list = useAllTags(query.trim(), archived);
  // Only an empty default list needs the Archived tab's full, paginated query.
  const checkArchive =
    !archived &&
    query === '' &&
    (!phone || kind === 'people') &&
    list.isSuccess &&
    (list.fetchStatus === 'idle' || wasFirstRun) &&
    list.data.length === 0;
  const inclusive = useAllTags('', true, checkArchive);
  const tags = checkArchive ? inclusive : list;
  const settled = tags.isSuccess && tags.fetchStatus === 'idle';
  const firstRun =
    checkArchive &&
    tags.isSuccess &&
    (tags.fetchStatus === 'idle' || wasFirstRun) &&
    tags.data.length === 0;
  useEffect(() => setWasFirstRun(firstRun), [firstRun]);
  const remove = useDeleteTag();
  const [archiving, setArchiving] = useState<TagRow | null>(null);
  const allRows = (tags.data ?? [])
    .filter((tag) => (archived ? tag.deletedAt !== undefined : tag.deletedAt === undefined))
    .sort(
      (a, b) =>
        Number(b.name === 'team') - Number(a.name === 'team') || a.name.localeCompare(b.name),
    );

  const count = (tag: TagRow) =>
    kind === 'companies'
      ? tag.organisationCount
      : kind === 'activity'
        ? (tag.activity_count ?? 0)
        : tag.memberCount;
  const rows = phone
    ? allRows
        .filter((tag) => kind === 'people' || count(tag) > 0)
        .sort((a, b) => count(b) - count(a) || a.name.localeCompare(b.name))
    : allRows;
  // Keep inline edits mounted if a rename stops matching the server search.
  // Tags have no single-record GET. Read the unfiltered list for those IDs.
  const [opened, setOpened] = useState<TagRow[]>([]);
  const outside = opened.filter((tag) => !rows.some((row) => row.id === tag.id));
  const keepOpen = !archived && query.trim() !== '' && outside.length > 0;
  const unfiltered = useAllTags('', false, keepOpen);
  const visible = keepOpen
    ? [...rows, ...outside.map((tag) => unfiltered.data?.find((row) => row.id === tag.id) ?? tag)]
    : rows;
  const openNew = () => void navigate({ to: '/tags', search: { new: true } });
  const closeNew = () => void navigate({ to: '/tags', search: {} });

  return (
    <>
      <PageHeader
        title="Tags"
        inlinePhoneActions
        summary={
          firstRun
            ? undefined
            : phone
              ? 'Your own labels. They never change matching.'
              : !tags.isSuccess
                ? undefined
                : `${grouped(rows.length)} ${rows.length === 1 ? 'label' : 'labels'}`
        }
        actions={
          canWrite && (
            <Control variant={firstRun ? 'outline' : phone ? 'accent' : 'solid'} onClick={openNew}>
              New tag
            </Control>
          )
        }
      />

      {firstRun ? (
        <div className="grow overflow-y-auto">
          <TagsEmpty onCreate={canWrite ? openNew : undefined} />
        </div>
      ) : (
        <>
          <div className="flex min-h-toolbar shrink-0 flex-wrap items-center gap-3 md:gap-2 border-b border-rule px-4 md:px-6 py-2.5">
            <Segmented
              label="Which tags"
              value={archived ? 'archived' : 'all'}
              onChange={(tab) => {
                if (tab === 'archived') setOpened([]);
                void navigate({ to: '/tags', search: tab === 'archived' ? { tab } : {} });
              }}
              options={[
                { value: 'all', label: 'All tags' },
                { value: 'archived', label: 'Archived' },
              ]}
            />
            <SearchInput
              phone
              label="Search tags"
              placeholder={phone ? 'Find or create a tag' : 'Search tags'}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (phone && canWrite && isEnter(e) && query.trim()) openNew();
              }}
              className="order-first w-full md:order-none md:ml-auto md:w-[220px]"
            />
          </div>

          {phone && (
            <>
              <fieldset
                aria-label="Tag kinds"
                className="flex gap-2 overflow-x-auto px-4 py-3 [scrollbar-width:none]"
              >
                {(['people', 'companies', 'activity'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={kind === value}
                    onClick={() => setKind(value)}
                    className={cx(
                      'h-9 shrink-0 rounded-full px-3 text-base',
                      kind === value ? 'bg-ink text-ground' : 'bg-wash text-ink',
                    )}
                  >
                    {value === 'people'
                      ? 'People'
                      : value === 'companies'
                        ? 'Companies'
                        : 'Activity'}{' '}
                    {
                      allRows.filter((tag) =>
                        value === 'people'
                          ? tag.memberCount > 0
                          : value === 'companies'
                            ? tag.organisationCount > 0
                            : (tag.activity_count ?? 0) > 0,
                      ).length
                    }
                  </button>
                ))}
              </fieldset>
              <div className="flex justify-between bg-panel px-4 py-2 text-fine text-muted">
                <span>Most used</span>
                <span>
                  {kind === 'people' ? 'People' : kind === 'companies' ? 'Companies' : 'Activity'}
                </span>
              </div>
            </>
          )}
          <div className="grow overflow-y-auto">
            {tags.isError && <p className="px-6 py-6 text-nav text-ink">{tags.error.message}</p>}
            {/* Phones hide most columns; a fixed layout would still split the width
            between all of them. */}
            <Table
              label="The workspace’s tags, with what each is for, how many members carry it, and when it was first used."
              className="max-md:table-auto"
            >
              <TableHead className="hidden md:table-header-group">
                <Th width="w-[280px]">Tag</Th>
                <Th>What it is for</Th>
                <Th align="right" width="w-[110px]">
                  Activity
                </Th>
                <Th align="right" width="w-[110px]">
                  Members
                </Th>
                <Th align="right" width="w-[130px]">
                  Organizations
                </Th>
                <Th align="right" width="w-[120px]">
                  {archived ? 'Archived' : 'First used'}
                </Th>
                <Th width="w-[150px]" />
              </TableHead>
              <tbody>
                {(tags.isPending || (tags.isFetching && !rows.length)) &&
                  SKELETON_ROWS.map((row) => (
                    <tr key={row} className="h-row border-b border-rule">
                      <td className="pl-6" colSpan={7}>
                        <Skeleton className="h-3.5 w-64" />
                      </td>
                    </tr>
                  ))}
                {settled && visible.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-6 py-8 text-base text-muted">
                      {query !== ''
                        ? `No tag matches “${query}”.`
                        : phone && kind !== 'people'
                          ? 'No tags of this kind yet.'
                          : archived
                            ? 'No archived tags.'
                            : 'Every tag is archived. Open Archived to see them.'}
                    </td>
                  </tr>
                )}
                {visible.map((tag) => (
                  <Row
                    key={tag.id}
                    tag={tag}
                    kind={kind}
                    onArchive={() => setArchiving(tag)}
                    editing={opened.some((row) => row.id === tag.id)}
                    setEditing={(edit) =>
                      setOpened((current) =>
                        edit ? [...current, tag] : current.filter((row) => row.id !== tag.id),
                      )
                    }
                  />
                ))}
              </tbody>
            </Table>
          </div>
        </>
      )}

      {phone && !firstRun && (
        <p className="px-4 py-4 text-fine text-muted">
          To tag several people, select them on{' '}
          <Link to="/members" className="text-accent-text">
            Members
          </Link>
          .
        </p>
      )}
      {canWrite && search.new === true && (
        <NewTag
          initialName={phone ? query.trim() : ''}
          onClose={closeNew}
          onCreated={(name, outcome) => {
            toast({
              message:
                outcome === 'existed'
                  ? `“${name}” already existed; nothing changed.`
                  : outcome === 'restored'
                    ? `Restored “${name}”. Nobody carries it yet; apply it again to the people who should.`
                    : 'Tag created.',
            });
            closeNew();
          }}
        />
      )}

      {canWrite && archiving !== null && (
        <Confirm
          title={`Archive “${archiving.name}”?`}
          action="Archive"
          busy={remove.isPending}
          onClose={() => setArchiving(null)}
          onConfirm={() =>
            remove.mutate(
              { id: archiving.id },
              {
                onSuccess: (result) => {
                  toast({
                    message: `“${result.name}” archived; ${grouped(result.members)} ${
                      result.members === 1 ? 'member lost' : 'members lost'
                    } it.`,
                  });
                  setArchiving(null);
                },
                onError: (error) => toast({ message: error.message }),
              },
            )
          }
        >
          <ArchiveConsequences tag={archiving} />
        </Confirm>
      )}
    </>
  );
}

/**
 * What archiving does, said before it is done:
 * the assignments go and do not come back with the name, and a segment whose
 * filter or automatic status uses the tag stops updating.
 */
function ArchiveConsequences({ tag }: { tag: TagRow }) {
  const segments = useSegments();
  const using = (segments.data?.segments ?? []).filter(
    (s) => segmentReferencesTag(s.definition, tag.id) || segmentReferencesTag(s.statuses, tag.id),
  );
  return (
    <span className="flex flex-col gap-2">
      <span>
        {tag.memberCount === 0
          ? 'Nobody carries it.'
          : `${grouped(tag.memberCount)} ${tag.memberCount === 1 ? 'person loses' : 'people lose'} it.`}{' '}
        Creating the same name again restores the tag, but not who carried it. To take it off one
        person, use their page instead.
      </span>
      {using.length > 0 && (
        <span data-testid="archive-segments">
          {using.length === 1 ? 'This segment filters' : 'These segments filter'} on it and will
          stop updating until you change{using.length === 1 ? ' its filter' : ' their filters'}:{' '}
          {using.map((s, i) => (
            <span key={s.id}>
              {i > 0 && ', '}
              <Link
                to="/segments"
                search={{ open: s.id, tab: 'filter' }}
                className="text-accent-text"
              >
                {s.name}
              </Link>
            </span>
          ))}
          .
        </span>
      )}
    </span>
  );
}

function Row({
  editing,
  setEditing,
  tag,
  onArchive,
  kind,
}: {
  tag: TagRow;
  editing: boolean;
  setEditing: (editing: boolean) => void;
  onArchive: () => void;
  kind: 'people' | 'companies' | 'activity';
}) {
  const phone = usePhone();
  const canWrite = useCanWrite();
  const reserved = tag.name === 'team';
  // A legacy UUID-shaped name could select another tag by its ID.
  const tagRef = isUuid(tag.name) ? tag.id : tag.name;
  const update = useUpdateTag();
  const toast = useToast();
  const form = useEditForm(
    editing ? tag.id : '',
    { name: tag.name, description: tag.description ?? '' },
    { pending: update.isPending, equal: { name: (a, b) => a.trim() === b.trim() } },
  );
  const { name, description } = form.values;
  /*
   * Inline, because a rename is a word (ADR 0036): `update_tag`, which keeps
   * the id — everybody who carries it keeps it, every audit row that names it
   * still resolves — and refuses to rename `team`, which is why `team` has no
   * Edit here at all.
   */
  if (editing && canWrite) {
    return (
      <tr className="h-row border-b border-rule bg-wash">
        <td className="py-2 px-4 md:pl-6 align-middle" colSpan={phone ? 7 : 2}>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (update.isPending) return;
              update.mutate(
                {
                  tag: tag.id,
                  ...expectedFor(form.patch, tag),
                  ...(form.field('name').dirty ? { name: name.trim() } : {}),
                  ...(form.field('description').dirty ? { description } : {}),
                },
                {
                  onSuccess: () => {
                    toast({ message: 'Tag saved.' });
                    setEditing(false);
                  },
                  onError: (e) => toast({ message: e.message }),
                },
              );
            }}
          >
            <TextInput
              disabled={update.isPending}
              aria-label="Tag name"
              value={name}
              onChange={(e) => form.change('name', e.target.value)}
              className="w-[200px]"
            />
            <TextInput
              disabled={update.isPending}
              aria-label="What it is for"
              value={description}
              onChange={(e) => form.change('description', e.target.value)}
              className="w-full md:min-w-[240px] grow"
            />
            <Control
              type="submit"
              variant="solid"
              disabled={update.isPending || name.trim() === ''}
            >
              Save
            </Control>
            <EditConflicts
              conflicts={form.conflicts}
              labels={{ name: 'Tag name', description: 'What it is for' }}
              disabled={update.isPending}
              reset={form.resetConflicts}
              overwrite
            />
            <Control variant="ghost" disabled={update.isPending} onClick={() => setEditing(false)}>
              Cancel
            </Control>
          </form>
        </td>
        {!phone && <td colSpan={5} />}
      </tr>
    );
  }
  return (
    <tr className="group h-16 md:h-row border-b border-rule hover:bg-wash">
      <td className="py-2 pr-2 pl-4 align-middle max-md:w-full max-md:max-w-0 md:pr-4 md:pl-6">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className="truncate rounded-full bg-wash px-2.5 py-1 text-row font-medium text-ink md:rounded-none md:bg-transparent md:p-0"
            title={tag.name}
          >
            {tag.name}
          </span>
          {reserved && (
            <span
              className="shrink-0 rounded-chip bg-wash px-1.5 text-fine text-muted"
              title="Your own team. Left out of every community count."
            >
              reserved
            </span>
          )}
        </span>
        {phone && (
          <span className="mt-1 block truncate text-fine text-muted">
            {reserved ? 'Reserved · left out of counts' : tag.description}
          </span>
        )}
      </td>
      <td className="hidden md:table-cell py-2 pr-4 align-middle text-base text-muted">
        {tag.description !== undefined && tag.description !== '' ? (
          <span className="block truncate" title={tag.description}>
            {tag.description}
          </span>
        ) : reserved ? (
          <span className="block truncate">Your own team. Left out of every community count.</span>
        ) : tag.deletedAt || !canWrite ? null : (
          <button
            type="button"
            className="text-faint hover:text-muted"
            aria-label={`Say what ${tag.name} is for`}
            onClick={() => {
              setEditing(true);
            }}
          >
            Add…
          </button>
        )}
      </td>
      <td
        className={cx(
          'py-2 pr-4 text-right align-middle text-cell tabular-nums',
          phone && kind !== 'activity' && 'hidden',
          phone && 'w-16',
        )}
      >
        <Link
          to="/activity"
          search={{ view: 'all', tag: tagRef }}
          className={cx('hover:underline', tag.activity_count ? 'text-ink' : 'text-muted')}
        >
          {grouped(tag.activity_count ?? 0)}
        </Link>
      </td>
      <td
        className={cx(
          'py-2 pr-4 text-right align-middle text-row font-semibold tabular-nums',
          phone && kind !== 'people' && 'hidden',
          phone && 'w-16',
        )}
      >
        {tag.memberCount === 0 ? (
          <span className="text-muted">0</span>
        ) : (
          <Link
            to="/members"
            search={{ tag: tagRef, team: true }}
            className="text-ink hover:underline"
            aria-label={`${counted(tag.memberCount, 'member')} tagged ${tag.name}`}
          >
            {grouped(tag.memberCount)}
          </Link>
        )}
      </td>
      <td
        className={cx(
          'py-2 pr-4 text-right align-middle text-cell tabular-nums',
          phone && kind !== 'companies' && 'hidden',
          phone && 'w-16',
        )}
      >
        {tag.organisationCount > 0 ? (
          <Link
            to="/organisations"
            search={{ tag: tagRef, team: true, min: 0, corporate: false }}
            className="hover:underline"
            aria-label={`${counted(tag.organisationCount, 'organization')} tagged ${tag.name}`}
          >
            {grouped(tag.organisationCount)}
          </Link>
        ) : (
          <span className="text-muted">0</span>
        )}
      </td>
      <td className="hidden md:table-cell py-2 pr-4 text-right align-middle text-cell whitespace-nowrap text-muted">
        {tag.deletedAt ? (
          <time dateTime={tag.deletedAt}>
            {new Date(tag.deletedAt).toLocaleDateString('en-GB', {
              day: 'numeric',
              month: 'short',
              year: 'numeric',
            })}
          </time>
        ) : (
          shortAgo(tag.createdAt)
        )}
      </td>
      <td className="w-10 py-2 pr-2 md:w-auto md:pr-6 text-right align-middle">
        {/* Archiving `team` would put your own staff back into every headline
            count in the product; it is not a tag anybody archives by accident. */}
        {!canWrite || tag.deletedAt || reserved ? null : phone ? (
          <MoreMenu label={`Actions for tag ${tag.name}`}>
            {(close) => (
              <>
                <MenuItem
                  onClick={() => {
                    setEditing(true);
                    close();
                  }}
                >
                  Edit
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    onArchive();
                    close();
                  }}
                >
                  Archive
                </MenuItem>
              </>
            )}
          </MoreMenu>
        ) : (
          <span className="inline-flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
            <Control
              variant="ghost"
              onClick={() => {
                setEditing(true);
              }}
              aria-label={`Edit tag ${tag.name}`}
            >
              Edit
            </Control>
            <Control variant="ghost" onClick={onArchive} aria-label={`Archive tag ${tag.name}`}>
              Archive
            </Control>
          </span>
        )}
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

function NewTag({
  initialName = '',
  onClose,
  onCreated,
}: {
  initialName?: string;
  onClose: () => void;
  onCreated: (name: string, outcome: 'new' | 'existed' | 'restored') => void;
}) {
  const create = useCreateTag();
  const existing = useAllTags('', true);
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const trimmed = name.trim();
  const known = (existing.data ?? []).find(
    (tag) => tag.name.toLowerCase() === trimmed.toLowerCase() && tag.deletedAt === undefined,
  );
  const archived =
    known === undefined
      ? (existing.data ?? []).find(
          (tag) => tag.name.toLowerCase() === trimmed.toLowerCase() && tag.deletedAt !== undefined,
        )
      : undefined;

  return (
    <Overlay
      title="New tag"
      onClose={() => {
        if (!create.isPending) onClose();
      }}
      width="max-w-[520px]"
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (create.isPending || trimmed === '') return;
          setFailure(null);
          create.mutate(
            { name: trimmed, description: description.trim() },
            {
              onSuccess: (tag) =>
                onCreated(
                  tag.name,
                  known !== undefined ? 'existed' : archived !== undefined ? 'restored' : 'new',
                ),
              onError: (error) => setFailure(error.message),
            },
          );
        }}
      >
        <Field label="Name">
          <TextInput
            autoFocus
            disabled={create.isPending}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="champion"
            aria-label="Tag name"
          />
        </Field>
        {known !== undefined && (
          <div className="flex flex-col gap-2">
            <p className="text-fine text-muted">
              “{known.name}” already exists, on {grouped(known.memberCount)}{' '}
              {known.memberCount === 1 ? 'person' : 'people'}. Saving will not make a second one.
            </p>
            <div className="flex items-center justify-between rounded-control border border-rule bg-panel p-3 text-base">
              <strong>{known.name}</strong>
              <span className="font-mono text-fine text-muted">
                {counted(known.memberCount, 'member')} ·{' '}
                {counted(known.organisationCount, 'organization')}
              </span>
            </div>
          </div>
        )}
        {archived !== undefined && (
          /* Restoring brings back the tag, not who carried it. */
          <p className="text-fine text-muted">
            “{archived.name}” is archived. Creating it restores the tag, but not its assignments:
            archiving took it off everyone, so it starts with nobody. Segments that use it are
            re-evaluated straight away.
          </p>
        )}
        {trimmed === 'team' && (
          <p className="text-fine text-muted">
            <code className="font-mono">team</code> is reserved: it marks somebody as one of your
            own and takes them out of every community count.
          </p>
        )}
        <Field label="What it is for">
          <Textarea
            disabled={create.isPending}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="People who have spoken at one of our events"
            aria-label="Tag description"
            rows={3}
          />
        </Field>
        {failure !== null && <p className="text-base text-ink">{failure}</p>}
        <div className="flex items-center gap-2">
          <Control type="submit" variant="solid" disabled={create.isPending || trimmed === ''}>
            {create.isPending ? 'Saving…' : 'Create tag'}
          </Control>
          <Control variant="ghost" disabled={create.isPending} onClick={onClose}>
            Cancel
          </Control>
        </div>
      </form>
    </Overlay>
  );
}
