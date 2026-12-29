/**
 * Create a tracked link, or edit one: destination, short link, channel,
 * campaign, note, and the QR code it will carry.
 *
 * The short link is a domain picker joined to the slug. A new link always gets
 * a random slug from the server, so the slug field starts empty ("random")
 * and only a custom slug is typed; the shuffle button goes back to random. On
 * a pool or custom host the custom slug is checked as it is typed (300ms
 * debounce, `check_link_slug`), with the server's suggestions one click away.
 * The instance host keeps random slugs, so its field is not editable.
 */
import { customSlugProblem, normaliseSlug } from '@ocmgr/core';
import { useEffect, useState } from 'react';
import { expectedFor } from '../api/edit.js';
import {
  bare,
  CHANNELS,
  type CreateLinkBody,
  type LinkChannel,
  type LinkHost,
  type TrackedLink,
  type UpdateLinkBody,
  useCreateTrackedLink,
  useSlugCheck,
  useUpdateTrackedLink,
} from '../api/links.js';
import { missingChoice, useEditForm } from '../lib/use-edit-form.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, Select, Textarea, TextInput } from '../ui/Field.js';
import { HeldOption } from '../ui/HeldOption.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx, QrIcon, ShuffleIcon, TickIcon } from '../ui/primitives.js';
import { QrCode } from '../ui/QrCode.js';

/** goto.community first when it is offered, then the order the server gave. */
export function orderHosts(hosts: LinkHost[]): LinkHost[] {
  const rank = { pool: 0, custom: 1, instance: 2 } as const;
  return [...hosts].sort(
    (a, b) =>
      rank[a.kind] - rank[b.kind] ||
      Number(b.host === 'goto.community') - Number(a.host === 'goto.community'),
  );
}

function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/**
 * What a duplicate keeps that the dialog does not show: the item, the event,
 * the UTM policy and click token, and any UTM label set by hand. A source or
 * medium that only followed the old channel is left to follow the new one, and
 * utm_content is left to follow the new slug.
 */
export function duplicated(from: TrackedLink, target: string): Partial<CreateLinkBody> {
  return {
    ...(from.source !== from.channel ? { source: from.source } : {}),
    ...(from.content !== null ? { content: from.content } : {}),
    ...(from.utm.medium !== null && from.utm.medium !== from.channel
      ? { utm_medium: from.utm.medium }
      : {}),
    ...(from.utm.term !== null ? { utm_term: from.utm.term } : {}),
    // A changed destination may belong to a different event. Let the engine
    // resolve it instead of explicitly pinning the old event to the new link.
    ...(target === from.targetUrl && from.communityEventId !== null
      ? { event_id: from.communityEventId }
      : {}),
    utm_policy: from.utmPolicy,
    pass_click_token: from.passClickToken,
  };
}

/** The address box's own problem, in the box's words rather than the request's field name. */
const linkProblem = (message: string) =>
  message === 'target_url must be an absolute URL.'
    ? 'Enter the full address, starting with https://.'
    : message;

export function LinkDialog({
  hosts,
  link,
  source,
  from,
  onClose,
  onSaved,
}: {
  hosts: LinkHost[];
  /** Present when editing. */
  link?: TrackedLink;
  source?: 'list' | 'detail';
  /** Present when duplicating: a new link starting from this one's values, with a fresh slug. */
  from?: TrackedLink;
  onClose: () => void;
  onSaved: (link: TrackedLink) => void;
}) {
  const ordered = orderHosts(hosts);
  const start = link ?? from;
  const startHost =
    link?.host ?? (from && ordered.some((h) => h.host === from.host) ? from.host : undefined);
  const create = useCreateTrackedLink();
  const update = useUpdateTrackedLink(source);
  const busy = create.isPending || update.isPending;
  const form = useEditForm(
    link?.id ?? `new:${from?.id ?? ''}`,
    {
      target: start?.targetUrl ?? '',
      host: link?.host ?? '',
      slug: link?.slug ?? '',
      channel: (start?.channel ?? 'newsletter') as LinkChannel,
      campaign: start?.campaign ?? '',
      note: start?.note ?? '',
    },
    { pending: busy },
  );
  const { target, host, slug, channel, campaign, note } = form.values;
  const { setValue: setSlug } = form.field('slug');
  const initialHost = startHost ?? ordered[0]?.host;
  const chooseHost = form.field('host').setValue;
  useEffect(() => {
    if (!host && initialHost) chooseHost(initialHost);
  }, [host, initialHost, chooseHost]);
  const [failure, setFailure] = useState<string | null>(null);
  const kind = link?.hostKind ?? ordered.find((h) => h.host === host)?.kind ?? 'instance';
  const customisable = kind !== 'instance';
  const wanted = normaliseSlug(slug);
  /** A slug the person typed, as opposed to the random one or the link's own. */
  const custom = wanted !== '' && wanted !== link?.slug;
  const problem = custom ? customSlugProblem(wanted) : null;
  const asked = useDebounced(custom && problem !== 'invalid' ? `${host} ${wanted}` : '', 300);
  const [askedHost = '', askedSlug = ''] = asked.split(' ');
  const check = useSlugCheck(askedHost, askedSlug, link?.id);
  const settled = asked === `${host} ${wanted}` && check.data !== undefined && !check.isFetching;
  const answer = custom && problem !== 'invalid' && settled ? check.data : undefined;
  const missingHost =
    !link &&
    missingChoice(
      host,
      ordered.map((item) => item.host),
    );
  const blocked =
    missingHost ||
    (custom &&
      (problem === 'invalid' ||
        answer === undefined ||
        !['available', 'yours'].includes(answer.answer)));

  const shortText = customisable
    ? `${host}/${custom ? wanted : (link?.slug ?? '')}`
    : link !== undefined
      ? bare(link.url)
      : `${host}/l/`;
  const previewUrl =
    link !== undefined && !custom
      ? link.qrUrl
      : custom && customisable && !blocked
        ? `https://${host}/${wanted}/q`
        : undefined;

  const submit = () => {
    setFailure(null);
    const done = {
      onSuccess: onSaved,
      onError: (error: Error) => setFailure(linkProblem(error.message)),
    };
    if (link === undefined) {
      const body: CreateLinkBody = {
        target_url: target.trim(),
        channel,
        ...(host !== '' ? { host } : {}),
        ...(custom ? { slug: wanted } : {}),
        ...(campaign.trim() !== '' ? { campaign: campaign.trim() } : {}),
        ...(note.trim() !== '' ? { note: note.trim() } : {}),
        ...(from ? duplicated(from, target.trim()) : {}),
      };
      create.mutate(body, done);
      return;
    }
    const body: UpdateLinkBody = {
      ...(form.patch.slug !== undefined && custom ? { slug: wanted } : {}),
      ...(form.patch.channel !== undefined ? { channel } : {}),
      ...(form.patch.campaign !== undefined && campaign.trim() !== (link.campaign ?? '')
        ? { campaign: campaign.trim() === '' ? null : campaign.trim() }
        : {}),
      ...(form.patch.note !== undefined ? { note: note.trim() === '' ? null : note } : {}),
    };
    if (Object.keys(body).length === 0) {
      onClose();
      return;
    }
    update.mutate({ id: link.id, body: { ...body, ...expectedFor(body, link) } }, done);
  };

  return (
    <Overlay
      title={link !== undefined ? 'Edit link' : from !== undefined ? 'Duplicate link' : 'New link'}
      onClose={() => {
        if (!busy) onClose();
      }}
      width="max-w-[760px]"
    >
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && !blocked && (link !== undefined || target.trim() !== '')) submit();
        }}
      >
        <div className="flex flex-col gap-5 md:flex-row">
          <div className="flex min-w-0 grow flex-col gap-4">
            <Field label="Destination URL">
              <TextInput
                value={target}
                onChange={(e) => form.change('target', e.target.value)}
                disabled={busy || link !== undefined}
                placeholder="https://"
                inputMode="url"
                autoFocus={link === undefined}
              />
            </Field>

            <div className="flex flex-col gap-1.5">
              <span className="text-fine font-medium text-muted" id="short-link-label">
                Short link
              </span>
              <fieldset
                aria-labelledby="short-link-label"
                className="m-0 flex min-w-0 items-stretch rounded-control p-0 border border-input-rule bg-ground focus-within:border-accent"
              >
                <select
                  aria-label="Domain"
                  value={host}
                  disabled={busy || link !== undefined}
                  onChange={(e) => {
                    form.change('host', e.target.value);
                    const next = ordered.find((h) => h.host === e.target.value);
                    if (next?.kind === 'instance') setSlug('');
                  }}
                  className="max-w-[46%] shrink-0 truncate rounded-l-control border-r border-input-rule bg-panel py-2 pr-1 pl-3 text-base text-ink outline-none disabled:text-muted"
                >
                  <HeldOption
                    value={missingHost ? host : ''}
                    choices={ordered.map((h) => h.host)}
                  />
                  {(link !== undefined ? [{ host: link.host, kind: link.hostKind }] : ordered).map(
                    (h) => (
                      <option key={h.host} value={h.host}>
                        {h.host}
                      </option>
                    ),
                  )}
                </select>
                <input
                  aria-label="Slug"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  disabled={busy || !customisable}
                  placeholder="random"
                  spellCheck={false}
                  autoCapitalize="off"
                  className="min-w-0 grow bg-transparent px-3 py-2 text-base text-ink outline-none placeholder:text-muted disabled:text-muted"
                />
                {customisable && (
                  <button
                    type="button"
                    aria-label={link === undefined ? 'Use a random slug' : 'Keep the current slug'}
                    title={link === undefined ? 'Random slug' : 'Current slug'}
                    disabled={busy || !custom}
                    onClick={() => setSlug(link?.slug ?? '')}
                    className="pressable shrink-0 rounded-r-control px-2.5 text-muted hover:text-ink disabled:opacity-40"
                  >
                    <ShuffleIcon />
                  </button>
                )}
              </fieldset>
              {link && custom && link.utmPolicy !== 'off' && (
                <p className="text-fine text-muted">
                  The tracking value <code>utm_content={link.utm.content}</code> stays the same so
                  earlier and future visits count toward this link.
                </p>
              )}
              <SlugStatus
                custom={custom}
                problem={problem}
                answer={answer}
                checking={custom && problem !== 'invalid' && !settled && !check.isError}
                error={check.isError ? check.error.message : undefined}
                onPick={setSlug}
              />
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Channel">
                <Select
                  value={channel}
                  disabled={busy}
                  onChange={(e) => form.change('channel', e.target.value as LinkChannel)}
                >
                  {CHANNELS.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Campaign">
                <TextInput
                  value={campaign}
                  disabled={busy}
                  onChange={(e) => form.change('campaign', e.target.value)}
                  placeholder="Optional"
                  maxLength={100}
                />
              </Field>
            </div>

            <Field label="Note">
              <Textarea
                value={note}
                disabled={busy}
                onChange={(e) => form.change('note', e.target.value)}
                placeholder="Optional, for your team"
                maxLength={2000}
                rows={2}
              />
            </Field>
          </div>

          {/* On a phone the preview shows only once there is a code to show. */}
          <div
            className={cx(
              'shrink-0 flex-col items-center gap-2 md:flex md:w-[208px] md:border-l md:border-rule md:pl-5',
              previewUrl === undefined ? 'hidden' : 'flex',
            )}
          >
            <span className="self-start text-fine font-medium text-muted">QR code</span>
            <div
              className={cx(
                'flex size-[180px] items-center justify-center rounded-panel border border-rule',
                previewUrl !== undefined ? 'bg-white' : 'bg-panel',
              )}
            >
              {previewUrl !== undefined ? (
                <QrCode text={previewUrl} size={164} />
              ) : (
                <span className="text-faint" role="img" aria-label="QR code once the slug is set">
                  <QrIcon size={48} />
                </span>
              )}
            </div>
            <span className="max-w-full truncate font-mono text-fine text-muted" title={shortText}>
              {shortText}
              {!custom && link === undefined && <span className="text-faint">random</span>}
            </span>
          </div>
        </div>

        {link && (
          <EditConflicts
            conflicts={form.conflicts}
            labels={{
              target: 'Destination URL',
              host: 'Domain',
              slug: 'Slug',
              channel: 'Channel',
              campaign: 'Campaign',
              note: 'Note',
            }}
            disabled={busy}
            reset={form.resetConflicts}
            overwrite
          />
        )}
        {failure !== null && <p className="text-base text-ink">{failure}</p>}
        <div className="flex items-center justify-end gap-2">
          <Control variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Control>
          <Control
            type="submit"
            variant="solid"
            disabled={busy || blocked || (link === undefined && target.trim() === '')}
          >
            {busy ? 'Saving…' : link === undefined ? 'Create link' : 'Save'}
          </Control>
        </div>
      </form>
    </Overlay>
  );
}

function SlugStatus({
  custom,
  problem,
  answer,
  checking,
  error,
  onPick,
}: {
  custom: boolean;
  problem: 'invalid' | 'reserved' | null;
  answer: { answer: string; reason?: string; suggestions: string[] } | undefined;
  checking: boolean;
  error: string | undefined;
  onPick: (slug: string) => void;
}) {
  if (!custom) return null;
  const line = 'flex min-h-4 flex-wrap items-center gap-x-1.5 text-fine';
  if (problem === 'invalid')
    return (
      <p className={cx(line, 'text-muted')} data-testid="slug-status">
        4–48 letters, digits or hyphens
      </p>
    );
  if (error !== undefined)
    return (
      <p className={cx(line, 'text-ink')} data-testid="slug-status">
        {error}
      </p>
    );
  if (checking || answer === undefined)
    return (
      <p className={cx(line, 'text-muted')} data-testid="slug-status" aria-live="polite">
        Checking…
      </p>
    );
  if (answer.answer === 'available' || answer.answer === 'yours')
    return (
      <p className={cx(line, 'text-healthy')} data-testid="slug-status" aria-live="polite">
        <TickIcon />
        <span className="text-ink">
          {answer.answer === 'yours' ? 'Already this link’s' : 'Available'}
        </span>
      </p>
    );
  return (
    <p className={cx(line, 'text-ink')} data-testid="slug-status" aria-live="polite">
      <span className="font-semibold">
        {answer.answer === 'taken'
          ? 'Taken'
          : answer.answer === 'reserved'
            ? 'Reserved'
            : (answer.reason ?? 'Not allowed')}
      </span>
      {answer.answer === 'reserved' && answer.reason && (
        <span className="text-muted">{answer.reason.replace(/^Reserved:\s*/, '')}</span>
      )}
      {answer.suggestions.length > 0 && <span className="text-muted">Try</span>}
      {answer.suggestions.slice(0, 2).map((suggestion, index) => (
        <span key={suggestion} className="inline-flex items-center gap-1.5">
          {index > 0 && <span className="text-muted">or</span>}
          <button
            type="button"
            onClick={() => onPick(suggestion)}
            className="font-mono text-accent-text hover:underline"
          >
            {suggestion}
          </button>
        </span>
      ))}
    </p>
  );
}
