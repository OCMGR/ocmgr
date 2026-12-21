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
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useCanWrite } from '../api/permissions.js';
import { useUpdateTag } from '../api/queries.js';
import { useSegments } from '../api/segments.js';
import { type TagRow, useAllTags, useCreateTag, useDeleteTag } from '../api/tags.js';
import { shortAgo } from '../lib/since.js';
import { Confirm } from '../ui/Confirm.js';
import { inputClass, SearchInput } from '../ui/Field.js';
import { Segmented } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx, MenuItem, MoreMenu } from '../ui/primitives.js';
import { grouped, PageHeader, usePhone } from '../ui/Shell.js';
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
              onChange={(tab) =>
                void navigate({ to: '/tags', search: tab === 'archived' ? { tab } : {} })
              }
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
                if (phone && canWrite && e.key === 'Enter' && query.trim()) openNew();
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
            <table className="w-full border-collapse md:table-fixed">
              <caption className="sr-only">
                The workspace’s tags, with what each is for, how many members carry it, and when it
                was first used.
              </caption>
              <thead className="hidden md:table-header-group">
                <tr className="h-thead border-b border-rule text-left">
                  <Th className="w-[280px] pl-6">Tag</Th>
                  <Th>What it is for</Th>
                  <Th className="w-[110px] text-right">Activity</Th>
                  <Th className="w-[110px] text-right">Members</Th>
                  <Th className="w-[130px] text-right">Organizations</Th>
                  <Th className="w-[120px] text-right">{archived ? 'Archived' : 'First used'}</Th>
                  <Th className="w-[150px] pr-6" />
                </tr>
              </thead>
              <tbody>
                {(tags.isPending || (tags.isFetching && !rows.length)) &&
                  SKELETON_ROWS.map((row) => (
                    <tr key={row} className="h-row border-b border-rule">
                      <td className="pl-6" colSpan={7}>
                        <span className="block h-3.5 w-64 animate-pulse rounded bg-wash" />
                      </td>
                    </tr>
                  ))}
                {settled && rows.length === 0 && (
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
                {rows.map((tag) => (
                  <Row key={tag.id} tag={tag} kind={kind} onArchive={() => setArchiving(tag)} />
                ))}
              </tbody>
            </table>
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
 * filter names the tag stops updating. The segments are found in their saved
 * definitions, by the tag's id or its name.
 */
function ArchiveConsequences({ tag }: { tag: TagRow }) {
  const segments = useSegments();
  const needles = [tag.id.toLowerCase(), `"${tag.name.toLowerCase()}"`];
  const using = (segments.data?.segments ?? []).filter((s) => {
    const saved = JSON.stringify(s.definition ?? {}).toLowerCase();
    return needles.some((n) => saved.includes(n));
  });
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

function Th({ children, className }: { children?: React.ReactNode; className?: string }) {
  return (
    <th
      scope="col"
      className={cx('whitespace-nowrap pr-4 text-fine font-normal text-muted', className)}
    >
      {children}
    </th>
  );
}

function Row({
  tag,
  onArchive,
  kind,
}: {
  tag: TagRow;
  onArchive: () => void;
  kind: 'people' | 'companies' | 'activity';
}) {
  const phone = usePhone();
  const canWrite = useCanWrite();
  const reserved = tag.name === 'team';
  const update = useUpdateTag();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(tag.name);
  const [description, setDescription] = useState(tag.description ?? '');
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
                  ...(name.trim() !== tag.name ? { name: name.trim() } : {}),
                  ...(description !== (tag.description ?? '') ? { description } : {}),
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
            <input
              disabled={update.isPending}
              aria-label="Tag name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className={cx(inputClass, 'w-[200px]')}
            />
            <input
              disabled={update.isPending}
              aria-label="What it is for"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className={cx(inputClass, 'w-full min-w-0 md:min-w-[240px] grow')}
            />
            <Control
              type="submit"
              variant="solid"
              disabled={update.isPending || name.trim() === ''}
            >
              Save
            </Control>
            <Control variant="ghost" disabled={update.isPending} onClick={() => setEditing(false)}>
              Cancel
            </Control>
          </form>
        </td>
        {!phone && <td colSpan={4} />}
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
              setName(tag.name);
              setDescription('');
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
          search={{ view: 'all', tag: tag.name }}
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
            search={{ tag: tag.name, team: true }}
            className="text-ink hover:underline"
            aria-label={`${grouped(tag.memberCount)} members tagged ${tag.name}`}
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
            search={{ tag: tag.name, team: true, min: 0, corporate: false }}
            className="hover:underline"
            aria-label={`${grouped(tag.organisationCount)} organizations tagged ${tag.name}`}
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
                    setName(tag.name);
                    setDescription(tag.description ?? '');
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
                setName(tag.name);
                setDescription(tag.description ?? '');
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
      <label className="flex flex-col gap-1.5">
        <span className="text-base text-muted">Name</span>
        <input
          disabled={create.isPending}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="champion"
          aria-label="Tag name"
          className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
        />
      </label>
      {known !== undefined && (
        <div className="flex flex-col gap-2">
          <p className="text-fine text-muted">
            “{known.name}” already exists, on {grouped(known.memberCount)}{' '}
            {known.memberCount === 1 ? 'person' : 'people'}. Saving will not make a second one.
          </p>
          <div className="flex items-center justify-between rounded-control border border-rule bg-panel p-3 text-base">
            <strong>{known.name}</strong>
            <span className="font-mono text-fine text-muted">
              {grouped(known.memberCount)} members · {grouped(known.organisationCount)}{' '}
              organizations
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
          <code className="font-mono">team</code> is reserved: it marks somebody as one of your own
          and takes them out of every community count.
        </p>
      )}
      <label className="flex flex-col gap-1.5">
        <span className="text-base text-muted">What it is for</span>
        <textarea
          disabled={create.isPending}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="People who have spoken at one of our events"
          aria-label="Tag description"
          rows={3}
          className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
        />
      </label>
      {failure !== null && <p className="text-base text-ink">{failure}</p>}
      <div className="flex items-center gap-2">
        <Control
          variant="solid"
          disabled={create.isPending || trimmed === ''}
          onClick={() => {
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
          {create.isPending ? 'Saving…' : 'Create tag'}
        </Control>
        <Control variant="ghost" disabled={create.isPending} onClick={onClose}>
          Cancel
        </Control>
      </div>
    </Overlay>
  );
}
