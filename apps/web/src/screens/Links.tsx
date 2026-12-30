/**
 * Links: the workspace's tracked short links (ADR 0046).
 *
 * A plain list of cards — the short link, where it goes, when it was made,
 * how many people clicked — with one search box and one primary button. Each
 * card opens the link's own page; its ⋯ holds Edit, the QR code, Copy and
 * Archive. The second tab says where signups came from. Everything here is one
 * of the link tools at its REST address, and the whole screen is absent while
 * `OCMGR_LINKS` is off.
 */

import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { type MouseEvent, useEffect, useState } from 'react';
import { workspaceDownloadHref } from '../api/browser-session.js';
import { BASE_URL } from '../api/client.js';
import {
  bare,
  channelLabel,
  downloadQr,
  type TrackedLink,
  useArchiveTrackedLink,
  useLinkQr,
  useLinkSettings,
  useTrackedLink,
  useTrackedLinks,
} from '../api/links.js';
import { useCanWrite } from '../api/permissions.js';
import { useSessionScope } from '../api/screen-request.js';
import { shortAgo } from '../lib/since.js';
import { ActionMenu } from '../ui/ActionMenu.js';
import { Confirm } from '../ui/Confirm.js';
import { CopyButton, useCopy } from '../ui/Copy.js';
import { SearchInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, CopyIcon, cx, FilterToggle } from '../ui/primitives.js';
import { grouped, PageHeader, usePhone } from '../ui/Shell.js';
import { Skeleton } from '../ui/Skeleton.js';
import { TabBar, TabCount, tabClass } from '../ui/Tabs.js';
import { useToast } from '../ui/Toast.js';
import { LinksEmpty } from './empty-states.js';
import { LinkDialog } from './LinkDialog.js';
import { SignupSources } from './SignupSources.js';

export function Links() {
  // A fresh cache hit can show this view before the first fetch after mount.
  const [wasFirstRun, setWasFirstRun] = useState(false);
  const phone = usePhone();
  const canWrite = useCanWrite();
  const settings = useLinkSettings(wasFirstRun);
  const search = useSearch({ from: '/links' });
  const navigate = useNavigate();
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const archived = search.archived === true;
  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), 250);
    return () => clearTimeout(timer);
  }, [typed]);
  const list = useTrackedLinks(query, archived, settings.enabled);
  const links = list.data?.pages.flatMap((page) => page.links) ?? [];
  // The normal list omits archived links. Reuse Show archived's query only
  // when there are no active links, so we never hide the way back to them.
  const checkArchive =
    settings.enabled &&
    !archived &&
    typed === '' &&
    query === '' &&
    list.isSuccess &&
    (list.fetchStatus === 'idle' || wasFirstRun) &&
    !list.hasNextPage &&
    links.length === 0;
  const inclusive = useTrackedLinks('', true, checkArchive);
  const archiveReady =
    checkArchive && inclusive.isSuccess && (inclusive.fetchStatus === 'idle' || wasFirstRun);
  const archivedOnly =
    archiveReady &&
    inclusive.data.pages.some((page) => page.links.length > 0) &&
    inclusive.data.pages.every((page) => page.links.every((link) => link.archivedAt));
  const firstRun =
    archiveReady &&
    settings.ready &&
    !inclusive.hasNextPage &&
    inclusive.data.pages.every((page) => page.links.length === 0);
  useEffect(() => setWasFirstRun(firstRun), [firstRun]);
  if (phone)
    links.sort(
      (a, b) => b.counts.conversions - a.counts.conversions || b.counts.clicks - a.counts.clicks,
    );
  const signups = search.view === 'signups';
  const [opened, setOpened] = useState<TrackedLink | null>(null);
  const listed = opened && links.find((link) => link.id === opened.id);
  // A concurrent rename can take the row out of the current search.
  const detail = useTrackedLink(opened?.id ?? '', !!opened && !listed);
  const editing = opened && (listed ?? detail.data ?? opened);
  const [duplicating, setDuplicating] = useState<TrackedLink | null>(null);
  const [qr, setQr] = useState<TrackedLink | null>(null);
  const [archiving, setArchiving] = useState<TrackedLink | null>(null);
  const archive = useArchiveTrackedLink();
  const toast = useToast();

  const openNew = () => void navigate({ to: '/links', search: { ...search, new: true } });
  const closeNew = () => void navigate({ to: '/links', search: { ...search, new: undefined } });

  if (!settings.pending && !settings.enabled) {
    return (
      <>
        <PageHeader title="Links" />
        <p className="px-6 py-8 text-base text-muted">Tracked links are off on this instance.</p>
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Links"
        inlinePhoneActions
        summary={
          phone && !signups && !firstRun && list.isSuccess
            ? `${grouped(links.reduce((sum, link) => sum + link.counts.conversions, 0))} conversions · ${links.length} loaded links · all time`
            : undefined
        }
        actions={
          canWrite && (
            <Control
              variant={firstRun ? 'outline' : 'solid'}
              className="rounded-full px-3.5 md:rounded-control md:px-2.5"
              onClick={openNew}
            >
              {phone && !firstRun ? '+ New' : 'Create link'}
            </Control>
          )
        }
      />
      <TabBar label="Links views" className="px-4 md:px-6">
        <Link
          to="/links"
          search={{}}
          activeOptions={{ exact: true, includeSearch: true }}
          aria-current={signups ? undefined : 'page'}
          className={tabClass(!signups)}
        >
          Links
          {links.length > 0 && !archived && query === '' && (
            <TabCount>
              {grouped(links.length)}
              {list.hasNextPage ? '+' : ''}
            </TabCount>
          )}
        </Link>
        <Link
          to="/links"
          search={{ view: 'signups' }}
          activeOptions={{ exact: true, includeSearch: true }}
          aria-current={signups ? 'page' : undefined}
          className={tabClass(signups)}
        >
          Where signups came from
        </Link>
      </TabBar>
      {signups ? (
        <SignupSources enabled={settings.enabled} />
      ) : firstRun ? (
        <div className="flex grow flex-col overflow-y-auto">
          <LinksEmpty onCreate={canWrite ? openNew : undefined} />
        </div>
      ) : (
        <div className="flex grow flex-col overflow-y-auto">
          <div className="flex w-full max-w-[1080px] flex-col gap-3 px-4 py-3 md:px-6 md:py-5">
            <div className="flex items-center gap-3">
              <SearchInput
                label="Search links"
                placeholder="Search links"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                className="h-search-m! grow basis-0 rounded-sheet! border-0! bg-wash md:h-control! md:rounded-control! md:border! md:bg-ground md:max-w-[220px]"
              />
              <span className="ml-auto shrink-0">
                <FilterToggle
                  label="Show archived"
                  on={archived}
                  onChange={(on) =>
                    void navigate({ to: '/links', search: on ? { archived: true } : {} })
                  }
                />
              </span>
            </div>

            {list.isError && <p className="py-4 text-base text-ink">{list.error.message}</p>}
            {checkArchive && inclusive.isError && (
              <ErrorLine className="py-4">{inclusive.error.message}</ErrorLine>
            )}
            {(list.isPending ||
              settings.pending ||
              (list.isFetching && !links.length) ||
              (checkArchive && (inclusive.isPending || inclusive.isFetching))) && (
              <div className="flex flex-col gap-2" aria-hidden="true">
                {['a', 'b', 'c'].map((row) => (
                  <Skeleton key={row} className="h-row" />
                ))}
              </div>
            )}
            {list.isSuccess &&
              list.fetchStatus === 'idle' &&
              !list.hasNextPage &&
              links.length === 0 &&
              typed.trim() === query &&
              (!checkArchive || archiveReady) && (
                <p className="py-8 text-base text-muted" data-testid="links-none">
                  {query !== ''
                    ? `No link matches “${query}”.`
                    : archived
                      ? 'No links yet.'
                      : archivedOnly
                        ? 'Every link is archived. Turn on Show archived to see them.'
                        : 'No active links.'}
                </p>
              )}
            {links.length > 0 && (
              <>
                <div className="-mx-4 flex h-9 items-center justify-between border-y border-rule bg-panel px-4 text-base text-muted md:hidden">
                  <span>Most conversions · loaded links</span>
                  <span>Conversions / clicks</span>
                </div>
                <ul className="flex flex-col md:gap-2" aria-label="Links">
                  {links.map((link) => (
                    <LinkCard
                      key={link.id}
                      link={link}
                      onEdit={() => setOpened(link)}
                      onDuplicate={() => setDuplicating(link)}
                      onQr={() => setQr(link)}
                      onArchive={() => setArchiving(link)}
                    />
                  ))}
                </ul>
              </>
            )}
            {list.hasNextPage && (
              <div>
                <Control
                  disabled={list.isFetchingNextPage}
                  onClick={() => void list.fetchNextPage()}
                >
                  {list.isFetchingNextPage ? 'Loading…' : 'Show more'}
                </Control>
              </div>
            )}
          </div>
        </div>
      )}

      {canWrite && search.new === true && (
        <LinkDialog
          hosts={settings.hosts}
          onClose={closeNew}
          onSaved={(link) => {
            closeNew();
            toast({
              message: `Created ${bare(link.url)}`,
              ...(link.warnings?.[0] ? { detail: link.warnings[0] } : {}),
            });
          }}
        />
      )}
      {canWrite && editing !== null && (
        <LinkDialog
          hosts={settings.hosts}
          link={editing}
          source={listed ? 'list' : 'detail'}
          onClose={() => setOpened(null)}
          onSaved={() => {
            setOpened(null);
            toast({ message: 'Link saved' });
          }}
        />
      )}
      {canWrite && duplicating !== null && (
        <LinkDialog
          hosts={settings.hosts}
          from={duplicating}
          onClose={() => setDuplicating(null)}
          onSaved={(link) => {
            setDuplicating(null);
            toast({
              message: `Created ${bare(link.url)}`,
              ...(link.warnings?.[0] ? { detail: link.warnings[0] } : {}),
            });
          }}
        />
      )}
      {qr !== null && <QrDialog link={qr} onClose={() => setQr(null)} />}
      {canWrite && archiving !== null && (
        <Confirm
          title={`Archive ${bare(archiving.url)}?`}
          action="Archive"
          busy={archive.isPending}
          onClose={() => setArchiving(null)}
          onConfirm={() =>
            archive.mutate(
              { id: archiving.id },
              {
                onSuccess: () => {
                  setArchiving(null);
                  toast({ message: 'Link archived' });
                },
                onError: (error) => toast({ message: error.message, tone: 'error' }),
              },
            )
          }
        >
          It stops redirecting, including printed QR codes. Its clicks and slugs are kept.
        </Confirm>
      )}
    </>
  );
}

/**
 * The target site's favicon, fetched and stored by this instance (never asked
 * of a third-party favicon service), or the destination's first letter when
 * there is none or it fails to load.
 */
export function Monogram({
  link,
  className,
}: {
  link: Pick<TrackedLink, 'id' | 'targetUrl' | 'hasIcon'>;
  className?: string;
}) {
  const [failed, setFailed] = useState<string>();
  let host = '';
  try {
    host = new URL(link.targetUrl).hostname.replace(/^www\./, '');
  } catch {}
  const src = link.hasIcon
    ? workspaceDownloadHref(
        new URL(`v1/tracked-links/${encodeURIComponent(link.id)}/icon`, BASE_URL).href,
      )
    : undefined;
  return (
    <span
      aria-hidden="true"
      data-testid="link-icon"
      className={cx(
        'size-8 shrink-0 items-center justify-center overflow-hidden rounded-full border border-rule bg-panel text-fine font-semibold text-muted uppercase',
        className ?? 'hidden sm:inline-flex',
      )}
    >
      {src && failed !== src ? (
        <img
          src={src}
          alt=""
          width={20}
          height={20}
          loading="lazy"
          className="size-5 object-contain"
          onError={() => setFailed(src)}
        />
      ) : (
        host.slice(0, 1) || '·'
      )}
    </span>
  );
}

export function ClicksPill({ link }: { link: TrackedLink }) {
  const { clicks, uniqueClicks, scans } = link.counts;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-pill border border-rule px-2 py-[3px] text-badge text-ink tabular-nums"
      title={`${grouped(uniqueClicks)} unique · ${grouped(scans)} from QR`}
    >
      {grouped(clicks)}
      <span className="hidden text-muted sm:inline">{clicks === 1 ? 'click' : 'clicks'}</span>
      <span className="sr-only sm:hidden">{clicks === 1 ? 'click' : 'clicks'}</span>
    </span>
  );
}

export function ChannelChip({ channel }: { channel: string }) {
  return (
    <span className="inline-flex shrink-0 rounded-chip bg-wash px-[7px] py-[2px] text-badge text-ink">
      {channelLabel(channel)}
    </span>
  );
}

function LinkCard({
  link,
  onEdit,
  onDuplicate,
  onQr,
  onArchive,
}: {
  link: TrackedLink;
  onEdit: () => void;
  onDuplicate: () => void;
  onQr: () => void;
  onArchive: () => void;
}) {
  const phone = usePhone();
  const canWrite = useCanWrite();
  const copy = useCopy();
  const note = link.note?.split('\n')[0]?.trim();
  const archived = link.archivedAt !== null;
  const open = (e: MouseEvent<HTMLLIElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('a,button,input,[role="menu"]')) return;
    if (window.getSelection()?.toString()) return;
    e.currentTarget.querySelector<HTMLAnchorElement>('a[data-row-link]')?.click();
  };
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the short link inside is the keyboard target.
    <li
      onClick={open}
      className="flex min-h-16 cursor-pointer items-center gap-3 border-b border-rule bg-ground py-2.5 hover:border-input-rule md:min-h-0 md:rounded-panel md:border md:px-4"
      data-testid="link-card"
    >
      <Monogram link={link} className="hidden md:inline-flex" />
      <div className={cx('flex min-w-0 grow flex-col gap-0.5', archived && 'opacity-60')}>
        <div className="flex min-w-0 items-center gap-1.5">
          <Link
            to="/links/$id"
            params={{ id: link.id }}
            data-row-link
            className="truncate text-row-m font-medium text-ink hover:underline md:text-row"
          >
            {phone ? link.campaign || link.slug : bare(link.url)}
          </Link>
          <button
            type="button"
            onClick={() => void copy(link.url)}
            aria-label={`Copy ${bare(link.url)}`}
            className="pressable hidden shrink-0 rounded-chip p-1 text-muted hover:bg-wash hover:text-ink md:block"
          >
            <CopyIcon />
          </button>
          {note && (
            <span className="hidden min-w-0 truncate text-base text-muted md:inline">{note}</span>
          )}
        </div>
        {phone && (
          <span className="truncate font-mono text-fine text-muted md:hidden">
            {bare(link.url)}
          </span>
        )}
        <div className="hidden min-w-0 items-center gap-1.5 text-base text-muted md:flex">
          <span aria-hidden="true" className="shrink-0">
            ↳
          </span>
          <span className="truncate">{bare(link.targetUrl)}</span>
          <span aria-hidden="true" className="shrink-0">
            ·
          </span>
          <time dateTime={link.createdAt} className="shrink-0">
            {shortAgo(link.createdAt)}
          </time>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span className="max-md:hidden">
          {archived ? (
            <span className="inline-flex rounded-chip border border-rule px-[7px] py-[2px] text-badge text-muted">
              {link.takenDownAt === null ? 'Archived' : 'Taken down'}
            </span>
          ) : (
            <ChannelChip channel={link.channel} />
          )}
        </span>
        {phone && (
          <span className="flex flex-col items-end gap-1 md:hidden">
            <span className="text-row-m font-semibold tabular-nums">
              {grouped(link.counts.conversions)}
              <span className="sr-only"> conversions</span>
            </span>
            <span className="text-fine text-muted tabular-nums">
              {grouped(link.counts.clicks)}
              <span className="sr-only"> clicks</span>
            </span>
          </span>
        )}
        {!phone && <ClicksPill link={link} />}
        <ActionMenu
          name={bare(link.url)}
          items={[
            ...(!canWrite || archived ? [] : [{ label: 'Edit', onSelect: onEdit }]),
            ...(canWrite ? [{ label: 'Duplicate', onSelect: onDuplicate }] : []),
            { label: 'QR code', onSelect: onQr },
            { label: 'Copy link', onSelect: () => void copy(link.url) },
            ...(!canWrite || archived ? [] : [{ label: 'Archive', onSelect: onArchive }]),
          ]}
        />
      </div>
    </li>
  );
}

/** The saved link's QR code, as the server draws it, and the three things to do with it. */
export function QrPanel({
  link,
  size = 200,
  withCopy = true,
}: {
  link: TrackedLink;
  size?: number;
  /** The link page has its own copy button beside the title. */
  withCopy?: boolean;
}) {
  const currentSession = useSessionScope();
  const qr = useLinkQr(link.id, link.slug);
  const toast = useToast();
  const [busy, setBusy] = useState<'svg' | 'png' | null>(null);
  const download = (format: 'svg' | 'png') => {
    setBusy(format);
    downloadQr(link, format, currentSession)
      .catch((error: Error) => toast({ message: error.message, tone: 'error' }))
      .finally(() => setBusy(null));
  };
  return (
    <div className="flex flex-col items-center gap-4">
      <div
        className="flex items-center justify-center rounded-panel border border-rule bg-white p-2"
        style={{ width: size + 18, height: size + 18 }}
      >
        {qr.data ? (
          <img src={qr.data} alt={`QR code for ${bare(link.url)}`} width={size} height={size} />
        ) : (
          <span className="text-base text-muted">{qr.isError ? qr.error.message : ''}</span>
        )}
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <Control disabled={busy !== null} onClick={() => download('svg')}>
          {busy === 'svg' ? 'Downloading…' : 'Download SVG'}
        </Control>
        <Control disabled={busy !== null} onClick={() => download('png')}>
          {busy === 'png' ? 'Downloading…' : 'Download PNG'}
        </Control>
        {withCopy && <CopyButton value={link.url}>Copy link</CopyButton>}
      </div>
    </div>
  );
}

export function QrDialog({ link, onClose }: { link: TrackedLink; onClose: () => void }) {
  return (
    <Overlay title={bare(link.url)} onClose={onClose} width="max-w-[400px]">
      <QrPanel link={link} />
    </Overlay>
  );
}
