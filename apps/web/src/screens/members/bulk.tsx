import { useLayoutEffect, useRef, useState } from 'react';
import { useCanWrite } from '../../api/permissions.js';
import { useMemberExport } from '../../api/queries/member-export.js';
import {
  useMemberSelectionAction,
  useSendMemberCards,
} from '../../api/queries/member-selection.js';
import {
  collectMemberIds,
  type MembersFilter,
  membersExportHref,
  selectedExportHref,
  useConnections,
  useDiscoveredTargets,
  useTagChoices,
} from '../../api/queries.js';
import { useSegments } from '../../api/segments.js';
import { activeWorkspace, useSession } from '../../api/session.js';
import { counted, people } from '../../lib/counted.js';
import { docsUrl } from '../../lib/docs.js';
import { isMessagingConnection, provider } from '../../lib/messaging.js';
import { Checkbox } from '../../ui/Checkbox.js';
import { Confirm } from '../../ui/Confirm.js';
import { Select, TextInput } from '../../ui/Field.js';
import { HeldOption } from '../../ui/HeldOption.js';
import { EXPORT_SELECTED_LIMIT, type MemberSelection } from '../../ui/MemberBulk.js';
import {
  Menu,
  MenuItem,
  RoutingIcon,
  SegmentsIcon,
  SourcesIcon,
  TagIcon,
} from '../../ui/primitives.js';
import { grouped, MobileActionBar, usePhone } from '../../ui/Shell.js';
import { DestinationSummary } from '../../ui/SlackTargetPicker.js';
import { useToast } from '../../ui/Toast.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { popoverOwnsKey } from '../../ui/usePopover.js';

const actionClass =
  'rounded-control px-2.5 py-1.5 text-base text-solid-ink hover:bg-[color-mix(in_srgb,var(--color-solid-ink)_12%,transparent)] disabled:opacity-45';
const divider = (
  <span
    aria-hidden="true"
    className="mx-2 h-[18px] w-px shrink-0 bg-[color-mix(in_srgb,var(--color-solid-ink)_25%,transparent)]"
  />
);
/** Members owns these menus; the shared tables retain their existing actions. */
export function MembersBulk({
  selection,
  filter,
  total,
  totalCapped = false,
  pageIds,
}: {
  selection: MemberSelection;
  filter: MembersFilter;
  total: number | undefined;
  totalCapped?: boolean;
  pageIds: string[];
}) {
  const toast = useToast();
  const phone = usePhone();
  const canWrite = useCanWrite();
  const session = useSession();
  const connections = useConnections();
  const mutation = useMemberSelectionAction();
  const cards = useSendMemberCards();
  const download = useMemberExport();
  const [confirm, setConfirm] = useState<{ ids: string[]; connectionId: string } | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [walking, setWalking] = useState(false);
  const [progress, setProgress] = useState<string>();
  const generation = useRef(0);
  const filterKey = JSON.stringify(filter);
  const currentFilter = useRef(filterKey);
  currentFilter.current = filterKey;
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // A response from an old selection must never replace a new one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: filter and selection fence async walks.
  useLayoutEffect(() => {
    setWalking(false);
    setConfirm(null);
    return () => {
      generation.current += 1;
    };
  }, [filterKey, selection.ids]);
  const count = selection.ids.size;
  const busy = walking || mutation.isPending || cards.isPending || download.isPending;
  const email = session.data?.user?.email;
  const owner = activeWorkspace(session.data)?.role === 'owner';
  const choices = (connections.data?.connections ?? []).filter(isMessagingConnection);
  // The dialog opens on the connection chosen last. Once it is open, a change in
  // the connection list isn't a new choice.
  const [chosen, setChosen] = useState('');
  const slack = confirm
    ? choices.find((c) => c.id === confirm.connectionId)
    : (choices.find((c) => c.id === chosen) ?? choices[0]);
  const service = provider(slack);
  const discovery = useDiscoveredTargets(confirm ? slack?.id : undefined);
  const why =
    !owner || forbidden
      ? 'Only a workspace owner can send cards, because they post into Slack or Teams.'
      : !slack
        ? 'Connect Slack or Teams to send cards.'
        : !email
          ? 'Sign in with an address on your team to send cards.'
          : count > 25
            ? 'Select 25 or fewer to send cards.'
            : undefined;
  const selectAll = async () => {
    if (total === undefined) return;
    setWalking(true);
    const current = ++generation.current;
    try {
      const ids = await collectMemberIds(filter, total, totalCapped);
      if (generation.current === current) selection.replace(ids, true);
    } catch (error) {
      if (generation.current === current)
        toast({ message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (generation.current === current) setWalking(false);
    }
  };
  const apply = (kind: 'tag' | 'segment', target: string, name: string, remove = false) => {
    const ids = [...selection.ids];
    setProgress(undefined);
    mutation.mutate(
      {
        kind,
        target,
        ids,
        remove,
        progress: (done) => {
          if (mounted.current && currentFilter.current === filterKey && ids.length > 500)
            setProgress(`Processed ${grouped(done)} of ${grouped(ids.length)}`);
        },
      },
      {
        onSuccess: (result) => {
          toast({
            message:
              kind === 'segment'
                ? `Added ${people(result.changed)} to “${name}”.${result.unchanged ? ` ${grouped(result.unchanged)} already in it.` : ''}`
                : `${remove ? 'Untagged' : 'Tagged'} ${people(result.changed)} ${name}${result.unchanged ? ` · ${grouped(result.unchanged)} unchanged` : ''}`,
          });
          if (mounted.current && currentFilter.current === filterKey)
            selection.setPageIfUnchanged(ids, false);
        },
        onError: (error) => toast({ message: error.message }),
        onSettled: () => setProgress(undefined),
      },
    );
  };
  const send = () => {
    if (!confirm || !slack || !email || why || cards.isPending) return;
    const { ids } = confirm;
    cards.mutate(
      { ids, connectionId: slack.id, email },
      {
        onSuccess: (result) => {
          setConfirm(null);
          setForbidden(result.forbidden);
          toast({
            message: result.skipped.length
              ? `Sent ${result.sent} of ${ids.length} — ${result.skipped.length} skipped: ${result.reasons.join('; ')}`
              : `Sent ${counted(result.sent, 'card')} to ${service}`,
          });
          if (mounted.current && currentFilter.current === filterKey)
            selection.setPageIfUnchanged(
              ids.filter((id) => !result.skipped.includes(id)),
              false,
            );
        },
        onError: (error) => toast({ message: error.message }),
      },
    );
  };
  const href = selection.all
    ? membersExportHref(filter)
    : count <= EXPORT_SELECTED_LIMIT
      ? selectedExportHref([...selection.ids])
      : undefined;
  if (!canWrite) return null;
  return (
    <>
      <span role="status" aria-live="polite" className="sr-only">
        {count ? `${selection.all ? 'All ' : ''}${grouped(count)} selected` : ''}
      </span>
      {count > 0 && (
        <MobileActionBar desktopFallback className="daily-actions w-full">
          <div
            role="toolbar"
            aria-label="Bulk actions"
            aria-busy={busy}
            onKeyDown={(event) => {
              // Escape in an open menu closes the menu, not the selection.
              if (event.key === 'Escape' && !busy && !popoverOwnsKey(event.nativeEvent)) {
                event.preventDefault();
                event.stopPropagation();
                selection.clear();
              }
            }}
            className="daily-member-bulk floating absolute bottom-[76px] left-1/2 z-20 flex max-w-[calc(100%-32px)] -translate-x-1/2 flex-wrap items-center gap-0.5 rounded-panel bg-solid p-1.5 pl-4 text-cell text-solid-ink"
          >
            <span
              className="daily-selection-count whitespace-nowrap font-semibold"
              data-testid="selection-count"
              aria-live="polite"
            >
              {progress ?? `${selection.all ? 'All ' : ''}${grouped(count)} selected`}
            </span>
            {!selection.all &&
              total !== undefined &&
              total > count &&
              pageIds.length > 0 &&
              (phone || pageIds.every((id) => selection.ids.has(id))) && (
                <button
                  type="button"
                  className={`${actionClass} daily-select-all`}
                  disabled={busy}
                  onClick={() => void selectAll()}
                >
                  {walking ? 'Selecting…' : `Select all ${grouped(total)}${totalCapped ? '+' : ''}`}
                </button>
              )}
            {divider}
            {busy ? (
              <button type="button" disabled className={actionClass}>
                {mutation.isPending && mutation.variables.kind === 'tag' ? 'Tagging…' : 'Tag'}
              </button>
            ) : (
              <TagMenu
                people={selection.ids}
                choice={selection.choice}
                onPick={(tag, remove) => apply('tag', tag, tag, remove)}
              />
            )}
            {busy ? (
              <button type="button" disabled className={actionClass}>
                {mutation.isPending && mutation.variables.kind === 'segment'
                  ? 'Adding…'
                  : 'Add to segment'}
              </button>
            ) : (
              <SegmentMenu onPick={(s) => apply('segment', s.id, s.name)} />
            )}
            <Tooltip
              content={why ?? "Sends each selected person's card to your direct messages now."}
              docsHref={
                !owner || forbidden
                  ? docsUrl('routing/member-card', 'who-you-can-send-to')
                  : !slack
                    ? docsUrl('routing', 'configure')
                    : docsUrl('routing/member-card', 'send-a-card')
              }
              disabledReason={!!why || busy}
            >
              <button
                type="button"
                className={actionClass}
                disabled={!!why || busy}
                onClick={() =>
                  slack && setConfirm({ ids: [...selection.ids], connectionId: slack.id })
                }
              >
                <span className="md:hidden" aria-hidden="true">
                  <RoutingIcon />
                </span>
                {cards.isPending ? 'Sending…' : phone ? 'Notify' : 'Notify me'}
              </button>
            </Tooltip>
            <Tooltip
              content={
                href
                  ? 'Downloads a CSV of the selected people, including their email addresses.'
                  : 'Select all, or 300 or fewer, to export.'
              }
              disabledReason={!href || busy}
            >
              {href && !busy ? (
                <a
                  href={href}
                  className={actionClass}
                  onClick={(event) => {
                    event.preventDefault();
                    download.mutate(event.currentTarget.href, {
                      onError: (error) => toast({ message: error.message }),
                    });
                  }}
                >
                  <span className="md:hidden" aria-hidden="true">
                    <SourcesIcon />
                  </span>
                  Export
                </a>
              ) : (
                <button type="button" disabled className={actionClass}>
                  Export
                </button>
              )}
            </Tooltip>
            {divider}
            <button
              type="button"
              className={`${actionClass} hidden text-faint md:block`}
              disabled={busy}
              onClick={selection.clear}
            >
              Clear
            </button>
          </div>
        </MobileActionBar>
      )}
      {confirm && (
        <Confirm
          title={
            slack
              ? `Send ${counted(confirm.ids.length, 'member card')} to your ${service} DMs?`
              : 'Choose a messaging connection'
          }
          disabled={!!why}
          action="Send cards"
          busy={cards.isPending}
          hold={cards.isPending}
          onClose={() => setConfirm(null)}
          onConfirm={send}
        >
          <DestinationSummary
            connection={slack}
            details={discovery.data?.details}
            target="Your direct messages"
          />
          {connections.isSuccess &&
            !slack &&
            (choices.length
              ? 'The selected connection is no longer available. Choose another to send these cards.'
              : 'Connect Slack or Teams to send cards.')}
          {(choices.length > 1 || (!slack && choices.length > 0)) && (
            <Select
              label="Messaging connection"
              disabled={cards.isPending}
              value={slack?.id ?? ''}
              onChange={(e) => {
                setChosen(e.target.value);
                setConfirm({ ...confirm, connectionId: e.target.value });
              }}
            >
              <HeldOption
                requireReselection
                unavailable="Choose a connection"
                value={confirm.connectionId}
                choices={choices.map((c) => c.id)}
                loaded={connections.isSuccess}
              />
              {choices.map((c) => (
                <option key={c.id} value={c.id}>
                  {provider(c)} · {c.name}
                </option>
              ))}
            </Select>
          )}
        </Confirm>
      )}
    </>
  );
}
function TagMenu({
  people,
  choice,
  onPick,
}: {
  people: ReadonlySet<string>;
  choice: object;
  onPick: (tag: string, remove: boolean) => void;
}) {
  const {
    draft,
    setDraft,
    remove,
    setRemove,
    matching: tags,
    options,
    typed,
    canTag,
    problem,
    submit,
  } = useTagChoices(people, choice);
  return (
    <Menu
      label={
        <>
          <span className="md:hidden" aria-hidden="true">
            <TagIcon />
          </span>
          Tag
        </>
      }
      align="left"
      placement="above"
      triggerClassName={actionClass}
    >
      {(close) => (
        <>
          <Checkbox
            className="px-3 py-1.5"
            label="Take the tag off instead"
            checked={remove}
            onChange={(e) => setRemove(e.target.checked)}
          />
          <form
            className="px-2 pb-1"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              void submit(form).then((tag) => {
                // Closed while the search was still answering: nothing was asked for.
                if (tag === undefined || !form.isConnected) return;
                onPick(tag, remove);
                close();
              });
            }}
          >
            <TextInput
              autoFocus
              aria-label={remove ? 'Tag to take off' : 'New tag'}
              placeholder={remove ? 'Find a tag to take off' : 'Find or create a tag'}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="w-full"
            />
          </form>
          {tags.isPending && <p className="px-3 py-2 text-base text-muted">Loading…</p>}
          {tags.isError && <p className="px-3 py-2 text-base text-ink">{tags.error.message}</p>}
          {options.slice(0, 30).map((t) => (
            <MenuItem
              key={t.id}
              onClick={() => {
                onPick(t.name, remove);
                close();
              }}
            >
              {t.name}
            </MenuItem>
          ))}
          {problem && (
            <p role="status" className="px-3 py-2 text-base text-muted">
              {problem}
            </p>
          )}
          {!remove && draft.trim() && canTag(draft) && !typed && (
            <MenuItem
              onClick={() => {
                onPick(draft.trim(), remove);
                close();
              }}
            >
              Create tag “{draft.trim()}”
            </MenuItem>
          )}
        </>
      )}
    </Menu>
  );
}
function SegmentMenu({ onPick }: { onPick: (segment: { id: string; name: string }) => void }) {
  const phone = usePhone();
  const segments = useSegments();
  return (
    <Menu
      label={
        <>
          <span className="md:hidden" aria-hidden="true">
            <SegmentsIcon />
          </span>
          {phone ? 'Segment' : 'Add to segment'}
        </>
      }
      align="left"
      placement="above"
      triggerClassName={actionClass}
    >
      {(close) => (
        <>
          {segments.isPending ? (
            <p className="px-3 py-2 text-base text-muted">Loading…</p>
          ) : segments.isError ? (
            <p className="px-3 py-2 text-base text-ink">{segments.error.message}</p>
          ) : !segments.data?.segments.length ? (
            <p className="px-3 py-2 text-base text-muted">No saved segments yet.</p>
          ) : (
            segments.data.segments.map((s) => (
              <MenuItem
                key={s.id}
                onClick={() => {
                  onPick(s);
                  close();
                }}
              >
                {s.name}
              </MenuItem>
            ))
          )}
        </>
      )}
    </Menu>
  );
}
