/**
 * One tracked link: the short link and where it goes, the three counts, the
 * team's note, the QR code with its downloads, and recipient links minted for
 * a segment as a CSV for the team's own email tool. One page, no tabs.
 */

import { useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import {
  bare,
  type TrackedLink,
  useLinkSettings,
  useMintRecipients,
  useTrackedLink,
  useUpdateTrackedLink,
} from '../api/links.js';
import { useCanWrite } from '../api/permissions.js';
import { useSegments } from '../api/segments.js';
import { webHref } from '../lib/href.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { ActionMenu } from '../ui/ActionMenu.js';
import { useCopy, useShareLink } from '../ui/Copy.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Select, Textarea } from '../ui/Field.js';
import { HeldOption } from '../ui/HeldOption.js';
import { Control, CopyIcon } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { grouped, PageHeader, usePhone } from '../ui/Shell.js';
import { useToast } from '../ui/Toast.js';
import { LinkDialog } from './LinkDialog.js';
import { ChannelChip, Monogram, QrDialog, QrPanel } from './Links.js';

export function LinkDetail() {
  const { id } = useParams({ from: '/links/$id' });
  return <LinkScreen key={id} id={id} />;
}
function LinkScreen({ id }: { id: string }) {
  const canWrite = useCanWrite();
  const link = useTrackedLink(id);
  const settings = useLinkSettings();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const navigate = useNavigate();
  return (
    <>
      <PageHeader
        parent={{ label: 'Links', to: '/links' }}
        title={link.data ? bare(link.data.url) : '…'}
        phoneActions={
          canWrite && link.data ? (
            <ActionMenu
              name="Link"
              items={[
                { label: 'Duplicate', onSelect: () => setDuplicating(true) },
                ...(link.data.archivedAt === null
                  ? [{ label: 'Edit', onSelect: () => setEditing(true) }]
                  : []),
              ]}
            />
          ) : null
        }
        actions={
          canWrite && link.data ? (
            <>
              <Control onClick={() => setDuplicating(true)}>Duplicate</Control>
              {link.data.archivedAt === null && (
                <Control onClick={() => setEditing(true)}>Edit</Control>
              )}
            </>
          ) : undefined
        }
      />
      {canWrite && editing && link.data && (
        <LinkDialog
          hosts={settings.hosts}
          link={link.data}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            toast({ message: 'Link saved' });
          }}
        />
      )}
      {canWrite && duplicating && link.data && (
        <LinkDialog
          hosts={settings.hosts}
          from={link.data}
          onClose={() => setDuplicating(false)}
          onSaved={(created) => {
            setDuplicating(false);
            toast({ message: `Created ${bare(created.url)}` });
            void navigate({ to: '/links/$id', params: { id: created.id } });
          }}
        />
      )}
      <div className="flex grow flex-col overflow-y-auto">
        {link.isError && <p className="px-6 py-6 text-base text-ink">{link.error.message}</p>}
        {link.data && <Body link={link.data} />}
      </div>
    </>
  );
}

function Body({ link }: { link: TrackedLink }) {
  const canWrite = useCanWrite();
  const copy = useCopy();
  const share = useShareLink();
  const phone = usePhone();
  const [qr, setQr] = useState(false);
  const archived = link.archivedAt !== null;
  return (
    <div className="flex w-full max-w-[1080px] flex-col gap-8 px-4 py-1 md:px-6 md:py-6 lg:flex-row">
      <div className="flex min-w-0 grow flex-col gap-6 md:gap-7">
        <section className="flex flex-col gap-3.5 md:gap-2">
          <div className="space-y-1 md:hidden">
            <h1 className="text-title-m font-semibold">{link.campaign || link.slug}</h1>
            <p className="text-nav text-muted break-words">
              To {bare(link.targetUrl)} · made{' '}
              {new Date(link.createdAt).toLocaleDateString('en-GB', {
                day: 'numeric',
                month: 'short',
              })}
            </p>
          </div>
          <div className="hidden min-w-0 items-center gap-2 md:flex">
            <Monogram link={link} className="inline-flex" />
            <span className="truncate text-head font-semibold text-ink">{bare(link.url)}</span>
            <button
              type="button"
              onClick={() => void copy(link.url)}
              aria-label="Copy link"
              className="pressable shrink-0 rounded-control p-1.5 text-muted hover:bg-wash hover:text-ink"
            >
              <CopyIcon />
            </button>
          </div>
          <a
            href={webHref(link.targetUrl)}
            target="_blank"
            rel="noopener noreferrer"
            className="hidden min-w-0 items-center gap-1.5 text-base text-muted hover:text-ink md:flex"
          >
            <span aria-hidden="true">↳</span>
            <span className="truncate">{bare(link.targetUrl)}</span>
          </a>
          <div className="flex h-12 min-w-0 items-center gap-2.5 rounded-sheet bg-wash pl-3.5 pr-1.5 md:hidden">
            <span className="min-w-0 grow truncate font-mono text-row" title={link.url}>
              {bare(link.url)}
            </span>
            <Control
              variant="accent"
              className="h-9 rounded-panel px-3.5"
              onClick={() => void copy(link.url)}
            >
              Copy
            </Control>
          </div>
          <div className="flex gap-2 md:hidden">
            <Control
              className="h-row-compact flex-1 justify-center rounded-sheet text-row-m"
              onClick={() => setQr(true)}
            >
              QR code
            </Control>
            <Control
              className="h-row-compact flex-1 justify-center rounded-sheet text-row-m"
              onClick={() => void share(link.url, link.campaign || link.slug)}
            >
              Share
            </Control>
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1 text-base text-muted">
            <ChannelChip channel={link.channel} />
            {link.campaign && <span>{link.campaign}</span>}
            {archived && (
              <span className="rounded-chip border border-rule px-[7px] py-[2px] text-badge">
                Archived
              </span>
            )}
          </div>
        </section>

        <div className="space-y-3 md:contents md:space-y-0">
          <h2 className="text-section-m font-semibold md:hidden">What it drove</h2>
          <section
            aria-label="Counts"
            className="grid grid-cols-3 rounded-sheet border border-rule md:gap-3 md:rounded-none md:border-0"
          >
            {(
              [
                ['Clicks', '', link.counts.clicks],
                phone
                  ? (['Conversions', '', link.counts.conversions] as const)
                  : (['Unique', ' clicks', link.counts.uniqueClicks] as const),
                ['Scans', '', link.counts.scans],
              ] as const
            ).map(([label, rest, value]) => (
              <div
                key={label}
                className="flex min-w-0 flex-col gap-1 border-rule px-3.5 py-3 not-last:border-r md:rounded-panel md:border md:px-4"
              >
                <span className="truncate text-fine text-muted md:text-base">
                  {label}
                  {rest && <span className="hidden sm:inline">{rest}</span>}
                  {rest && <span className="sr-only sm:hidden">{rest}</span>}
                </span>
                <span className="text-fact font-semibold text-ink tabular-nums md:text-figure">
                  {grouped(value)}
                </span>
              </div>
            ))}
          </section>
          <p className="text-cell text-muted md:hidden">
            All time. Clicks exclude bots, previews, scanners and suspect clicks.
          </p>
        </div>

        <Note link={link} disabled={archived || !canWrite} />
        {canWrite && !archived && <Recipients link={link} />}
      </div>

      <aside
        className="hidden shrink-0 flex-col items-center gap-3 md:flex lg:w-[260px]"
        aria-label="QR code"
      >
        <QrPanel link={link} withCopy={false} />
      </aside>
      {qr && <QrDialog link={link} onClose={() => setQr(false)} />}
    </div>
  );
}

function Note({ link, disabled }: { link: TrackedLink; disabled: boolean }) {
  const update = useUpdateTrackedLink();
  const toast = useToast();
  const form = useEditForm(link.id, { note: link.note ?? '' }, { pending: update.isPending });
  const { value: text, setValue: setText, dirty } = form.field('note');
  return (
    <section className="flex flex-col gap-2">
      <label htmlFor="link-note" className="text-title font-semibold text-ink">
        Note
      </label>
      <Textarea
        id="link-note"
        value={text}
        disabled={disabled || update.isPending}
        onChange={(e) => setText(e.target.value)}
        placeholder="Where this link is used, for your team"
        maxLength={2000}
        className="w-full"
      />
      {!disabled && (
        <EditConflicts
          conflicts={form.conflicts}
          labels={{ note: 'Note' }}
          disabled={update.isPending}
          reset={form.resetConflicts}
          overwrite
        />
      )}
      {!disabled && dirty && (
        <div className="flex gap-2">
          <Control
            variant="solid"
            disabled={update.isPending}
            onClick={() =>
              update.mutate(
                {
                  id: link.id,
                  body: {
                    expected: { note: link.note ?? null },
                    note: text.trim() === '' ? null : text,
                  },
                },
                {
                  onSuccess: () => {
                    form.clearSubmitted();
                    toast({ message: 'Note saved' });
                  },
                  onError: (error) => toast({ message: error.message, tone: 'error' }),
                },
              )
            }
          >
            {update.isPending ? 'Saving…' : 'Save note'}
          </Control>
          <Control variant="ghost" disabled={update.isPending} onClick={form.reset}>
            Cancel
          </Control>
        </div>
      )}
    </section>
  );
}

function Recipients({ link }: { link: TrackedLink }) {
  const segments = useSegments();
  const mint = useMintRecipients();
  const toast = useToast();
  const [segment, setSegment] = useState('');
  const options = segments.data?.segments ?? [];
  return (
    <section className="flex flex-col gap-2">
      <SectionHeading title="Recipient links" />
      <div className="flex flex-col gap-2 sm:flex-row">
        <Select
          label="Segment"
          value={segment}
          disabled={mint.isPending}
          onChange={(e) => setSegment(e.target.value)}
          className="grow sm:max-w-[320px]"
        >
          <option value="">{segments.isPending ? 'Loading segments…' : 'Choose a segment'}</option>
          <HeldOption
            value={segment}
            choices={options.map((s) => s.id)}
            loaded={segments.isSuccess}
          />
          {options.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
              {typeof s.memberCount === 'number' ? ` (${grouped(s.memberCount)})` : ''}
            </option>
          ))}
        </Select>
        <Control
          className="justify-center"
          disabled={segment === '' || mint.isPending}
          onClick={() =>
            mint.mutate(
              { link, segment },
              {
                onSuccess: (minted) =>
                  toast({
                    message: `${grouped(minted.recipients)} recipient ${
                      minted.recipients === 1 ? 'link' : 'links'
                    } downloaded`,
                  }),
                onError: (error) => toast({ message: error.message, tone: 'error' }),
              },
            )
          }
        >
          {mint.isPending ? 'Minting…' : 'Download CSV'}
        </Control>
      </div>
    </section>
  );
}
