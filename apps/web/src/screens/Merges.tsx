/**
 * Recent auto-merges: the wrong-merge report.
 *
 * The premise is that a matcher will be wrong sometimes and the customer should
 * find out before their community manager does. So this is every merge the
 * *system* made in a window, weakest first, with the evidence it had and an
 * Undo on each row — read down it until the merges stop looking suspicious and
 * stop there.
 *
 * Weakest-first is the whole design. Newest-first would be the obvious
 * ordering and the wrong one: the merges most likely to be wrong are the ones
 * the matcher was least sure about, and those are scattered through the run
 * rather than clustered at the end of it.
 */

import { Fragment, useState } from 'react';
import type { BulkUnmerged, LinkRow as Link } from '../api/client.js';
import { isConflict } from '../api/edit.js';
import { useCanWrite } from '../api/permissions.js';
import { useBulkUnmerge, useLinks, useUndoBulkAction, useUnmerge } from '../api/queries.js';
import { useScreenScope } from '../api/screen-request.js';
import { counted } from '../lib/counted.js';
import { dayMonthYear, percent, sourceName } from '../lib/language.js';
import { daysAgo } from '../lib/since.js';
import { useReviewThenConfirm } from '../lib/use-review-then-confirm.js';
import { Segmented } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx, Panel, Pill } from '../ui/primitives.js';
import { Page, PageHeader, usePhone } from '../ui/Shell.js';
import { useToast } from '../ui/Toast.js';
import { MemberLink } from './Member.js';

const WINDOWS = [
  { label: 'Last 7 days', days: 7 },
  { label: 'Last 30 days', days: 30 },
  { label: 'Last 90 days', days: 90 },
  { label: 'All time', days: 0 },
] as const;

/**
 * A refused write, said. Every write on this screen is admin-gated or can meet
 * an erased member, and a button that fails in silence reads as one that worked.
 */
const failed = (message: string, err: unknown) => ({
  message,
  detail: err instanceof Error ? err.message : String(err),
  tone: 'error' as const,
});

const CEILINGS = [
  { label: 'Any confidence', value: undefined },
  { label: 'Under 95%', value: 0.95 },
  { label: 'Under 85%', value: 0.85 },
] as const;

const mergeGroup = (link: Link) => (link.confidence < 0.95 ? 'Worth a look' : 'Strong evidence');
const accountHandle = (label: string | undefined) =>
  label ? label.slice(label.indexOf(':') + 1) : 'Account';
const accountSource = (label: string | undefined) =>
  label ? sourceName(label.split(':')[0] ?? label) : 'Unknown source';

export function Merges() {
  const phone = usePhone();
  const [showFilters, setShowFilters] = useState(false);
  const canWrite = useCanWrite();
  const [days, setDays] = useState<number>(phone ? 7 : 30);
  const [ceiling, setCeiling] = useState<number | undefined>(phone ? undefined : 0.95);
  const unmerge = useUnmerge();
  const bulk = useBulkUnmerge();
  const undoBulk = useUndoBulkAction();
  const toast = useToast();
  const current = useScreenScope();
  // A different period changes the table. The dialog still describes the
  // count the person requested, including its upper bound.
  const undo = useReviewThenConfirm(
    'system',
    (request: Omit<NonNullable<typeof bulk.variables>, 'dryRun'> & { window: string }) =>
      bulk.mutateAsync(
        { ...request, dryRun: true },
        {
          onError: (err) => toast(failed('Could not count what would be undone.', err)),
        },
      ),
    (request, { until, scopeVersion }) => {
      if (!until || !scopeVersion) throw new Error('Count the merges again before undoing them.');
      return bulk.mutateAsync(
        { ...request, filter: { ...request.filter, until }, scopeVersion },
        {
          onError: (err) =>
            toast(
              isConflict(err)
                ? {
                    message: 'The merges have changed. Review the list and count again.',
                    tone: 'error',
                  }
                : failed('Could not confirm the undo. Check the merges or try again.', err),
            ),
        },
      );
    },
    'retry',
  );

  const query = useLinks({
    createdBy: 'system',
    order: 'weakest',
    ...(days === 0 ? {} : { since: daysAgo(days) }),
    ...(ceiling === undefined ? {} : { maxConfidence: ceiling }),
  });
  const links = (query.data?.pages ?? []).flatMap((p) => p.links);
  const total = query.data?.pages[0]?.total ?? 0;
  const groupCounts = new Map<string, number>();
  for (const link of links)
    groupCounts.set(mergeGroup(link), (groupCounts.get(mergeGroup(link)) ?? 0) + 1);
  const strongLinks = links.filter((link) => link.confidence >= 0.95);
  const verifiedOnly =
    strongLinks.length > 0 &&
    strongLinks.every((link) => link.method === 'deterministic:verified_email');
  const summary = `${total.toLocaleString('en-GB')} made automatically ${days === 0 ? 'all time' : `in the last ${days} days`} · weakest first`;

  return (
    <>
      <PageHeader
        title="Recent auto-merges"
        {...(phone ? { parent: { label: 'Members', to: '/members' } } : {})}
        phoneActions={null}
        summary={`${total.toLocaleString('en-GB')} made by the matcher · least confident first`}
        actions={
          canWrite && (
            <Control
              disabled={undo.pending || total === 0}
              onClick={() => {
                void undo.review({
                  filter: {
                    created_by: 'system',
                    ...(days === 0 ? {} : { since: daysAgo(days) }),
                    ...(ceiling === undefined ? {} : { max_confidence: ceiling }),
                  },
                  reason: `Undone in bulk from the auto-merge audit${days === 0 ? '' : ` (last ${days} days)`}.`,
                  window: days === 0 ? 'all time' : `the last ${days} days`,
                });
              }}
            >
              {undo.pending && !undo.reviewed ? 'Counting…' : 'Undo all of these'}
            </Control>
          )
        }
      />
      <Page className="gap-3! py-1! md:gap-5! md:py-6!">
        <div className="space-y-1 pb-2 md:hidden">
          <h1 className="text-title-m font-semibold">Recent merges</h1>
          <p className="text-base text-muted">{summary}</p>
        </div>
        <button
          type="button"
          className="self-start text-fine text-muted md:hidden"
          aria-expanded={showFilters}
          aria-controls="merge-filters"
          onClick={() => setShowFilters(!showFilters)}
        >
          Filters
        </button>
        <div
          id="merge-filters"
          className={cx('flex-wrap items-center gap-2 md:flex', showFilters ? 'flex' : 'hidden')}
        >
          <Segmented
            label="Period"
            value={String(days)}
            onChange={(value) => setDays(Number(value))}
            options={WINDOWS.map((w) => ({ value: String(w.days), label: w.label }))}
          />
          <Segmented
            label="Confidence"
            value={String(ceiling ?? 'any')}
            onChange={(value) => setCeiling(value === 'any' ? undefined : Number(value))}
            options={CEILINGS.map((c) => ({ value: String(c.value ?? 'any'), label: c.label }))}
          />
        </div>

        <Panel className="border-0! md:border!">
          {links.map((link, index) => (
            <Fragment key={link.linkId}>
              {(index === 0 || mergeGroup(links[index - 1] as Link) !== mergeGroup(link)) && (
                <div className="-mx-4 flex min-h-9 items-center justify-between border-y border-rule bg-panel px-4 text-base text-muted md:hidden">
                  <span>
                    {link.confidence >= 0.95 && verifiedOnly
                      ? 'Same verified email'
                      : mergeGroup(link)}{' '}
                    · {groupCounts.get(mergeGroup(link))}
                    {query.hasNextPage ? ' loaded' : ''}
                  </span>
                  {link.confidence < 0.95 && <span>Evidence</span>}
                </div>
              )}
              <Row
                link={link}
                last={index === links.length - 1}
                busy={unmerge.isPending}
                onUndo={async () => {
                  const result = await unmerge
                    .mutateAsync({
                      linkId: link.linkId,
                      reason: 'Undone from the auto-merge audit.',
                    })
                    .catch((err: unknown) => {
                      toast(failed('That undo did not go through — the merge still stands.', err));
                      return undefined;
                    });
                  if (result === undefined) return;
                  toast({
                    message: result.removed ? 'Merge undone.' : 'That merge was already undone.',
                    detail:
                      result.members.length > 1
                        ? `${result.a} and ${result.b} are two people again.`
                        : 'Still one person — other merges hold those accounts together.',
                  });
                }}
              />
            </Fragment>
          ))}
          {links.length === 0 && !query.isPending && (
            <p className="px-4 py-6 text-base text-muted">
              The matcher made no merges under that filter. Widen the window, or lift the confidence
              ceiling.
            </p>
          )}
        </Panel>

        {query.hasNextPage && (
          <Control onClick={() => void query.fetchNextPage()} disabled={query.isFetching}>
            {query.isFetching ? 'Loading…' : 'Show more'}
          </Control>
        )}
        <p className="text-cell text-muted md:hidden">
          Undo keeps a “not the same” note, so the pair won’t be merged again.
        </p>
      </Page>

      {canWrite && undo.reviewed && (
        <BulkConfirm
          preview={undo.reviewed.answer}
          window={undo.reviewed.request.window}
          busy={undo.pending}
          onClose={undo.reset}
          onConfirm={async () => {
            const result = await undo.confirm();
            if (!result || !current()) return;
            const groupId = result.groupId;
            toast({
              message: `${counted(result.removed, 'merge')} undone.`,
              detail:
                result.separated === 1
                  ? '1 pair is two people again.'
                  : `${counted(result.separated, 'pair')} are two people again.`,
              ...(groupId === undefined
                ? {}
                : {
                    /*
                     * The undo of the undo, offered where somebody will
                     * actually see it. A bulk action that can only be
                     * reversed by an agent holding the group id is
                     * reversible in principle and not in the moment
                     * somebody realises they were wrong.
                     */
                    action: {
                      label: 'Put them back',
                      run: async () => {
                        const back = await undoBulk
                          .mutateAsync({
                            groupId,
                            reason: 'Reversed from the auto-merge audit.',
                          })
                          .catch((err: unknown) => {
                            toast(failed('Those merges were not put back.', err));
                            return undefined;
                          });
                        if (back === undefined) return;
                        toast({
                          message: `${counted(back.relinked, 'merge')} restored.`,
                        });
                      },
                    },
                  }),
            });
          }}
        />
      )}
    </>
  );
}

/**
 * "Undo 412 merges?" — with the server's own count and the rows it would touch.
 *
 * The preview is the point. A confirmation that only carries a number asks
 * somebody to trust an arithmetic they cannot check; five rows of what is about
 * to happen is the difference between a decision and a shrug.
 */
function BulkConfirm({
  preview,
  window,
  busy,
  onClose,
  onConfirm,
}: {
  preview: BulkUnmerged;
  window: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const n = preview.selected - preview.pinned - preview.erased;
  return (
    <Overlay title={`Undo ${counted(n, 'merge')}?`} onClose={onClose}>
      <div className="flex flex-col gap-4 p-5">
        <p className="text-nav text-muted">
          Eligible merges the matcher made on its own in {window} under this filter will be undone,
          and the accounts recorded as different people so the next match run does not put them
          back.
          {preview.pinned > 0
            ? ` ${preview.pinned.toLocaleString('en-GB')} pinned ${
                preview.pinned === 1 ? 'merge is' : 'merges are'
              } left alone — a pin is somebody’s decision.`
            : ''}
          {preview.erased > 0
            ? ` ${preview.erased.toLocaleString('en-GB')} ${preview.erased === 1 ? 'merge touches' : 'merges touch'} an erased member and will remain intact.`
            : ''}
        </p>
        <p className="text-nav text-muted">It is one action, and it can be undone in one action.</p>
        <Panel>
          {preview.preview.slice(0, 5).map((link, index) => (
            <div
              key={link.linkId}
              className={cx(
                'flex flex-wrap items-center gap-2 px-4 py-2.5',
                index < Math.min(preview.preview.length, 5) - 1 && 'border-b border-rule',
              )}
            >
              <span className="font-mono text-cell text-ink">{link.aLabel}</span>
              <span className="text-muted">+</span>
              <span className="font-mono text-cell text-ink">{link.bLabel}</span>
              <Pill lead={link.confidence < 0.85} dim={link.confidence >= 0.95}>
                {percent(link.confidence)}
              </Pill>
            </div>
          ))}
          {n > 5 && (
            <p className="px-4 py-2.5 text-fine text-muted">
              …and {(n - 5).toLocaleString('en-GB')} more.
            </p>
          )}
        </Panel>
        <div className="flex justify-end gap-2">
          <Control variant="ghost" onClick={onClose}>
            Cancel
          </Control>
          <Control variant="solid" disabled={busy || n === 0} onClick={onConfirm}>
            {busy ? 'Undoing…' : `Undo ${counted(n, 'merge')}`}
          </Control>
        </div>
      </div>
    </Overlay>
  );
}

function Row({
  link,
  last,
  busy,
  onUndo,
}: {
  link: Link;
  last: boolean;
  busy: boolean;
  onUndo: () => Promise<void>;
}) {
  const phone = usePhone();
  const canWrite = useCanWrite();
  return (
    <div
      className={cx(
        'flex min-h-need-m items-center gap-3 px-0 py-3 md:min-h-0 md:items-start md:px-4',
        !last && 'border-b border-rule',
      )}
    >
      <span className="flex min-w-0 grow flex-col gap-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="hidden font-mono text-cell text-ink md:inline">{link.aLabel}</span>
          <span className="min-w-0 truncate text-row-m font-medium text-ink md:hidden [&_a]:text-ink">
            <MemberLink id={link.memberId}>{accountHandle(link.aLabel)}</MemberLink>
          </span>
          <span className="text-muted">+</span>
          <span className="hidden font-mono text-cell text-ink md:inline">{link.bLabel}</span>
          <span className="min-w-0 truncate font-mono text-base text-ink md:hidden">
            {accountHandle(link.bLabel)}
          </span>
          <span className="hidden md:contents">
            <Pill lead={link.confidence < 0.85} dim={link.confidence >= 0.95}>
              {percent(link.confidence)}
            </Pill>
          </span>
        </span>
        <span className="hidden text-fine text-muted md:inline">
          {link.method === 'probabilistic'
            ? 'on the weighted signals'
            : link.method.replace('deterministic:', 'by the ').replaceAll('_', ' ')}{' '}
          · {dayMonthYear(link.createdAt)} ·{' '}
          <MemberLink id={link.memberId}>see the person</MemberLink>
        </span>
        <span className="text-base text-muted md:hidden">
          {link.evidence[0] ?? link.method.replace('deterministic:', '').replaceAll('_', ' ')} ·{' '}
          {[...new Set([accountSource(link.aLabel), accountSource(link.bLabel)])].join(', ')}
        </span>
        {link.evidence.length > 0 && (
          <span className="hidden flex-col gap-0.5 text-fine text-muted md:flex">
            {link.evidence.slice(0, 3).map((line) => (
              <span key={line}>{line}</span>
            ))}
          </span>
        )}
      </span>
      {canWrite && (
        <Control
          variant={phone ? 'outline' : 'ghost'}
          className={cx(
            'shrink-0 rounded-full! px-3! text-row! md:shrink md:rounded-control! md:px-2.5! md:text-base!',
            link.confidence >= 0.95 && 'hidden md:inline-flex',
          )}
          disabled={busy || link.pinned}
          onClick={() => void onUndo()}
        >
          {phone ? 'Undo' : 'Undo this merge'}
        </Control>
      )}
      {link.confidence >= 0.95 && (
        <time dateTime={link.createdAt} className="shrink-0 text-base text-muted md:hidden">
          {new Date(link.createdAt).toLocaleDateString('en-GB', { weekday: 'short' })}
        </time>
      )}
    </div>
  );
}
