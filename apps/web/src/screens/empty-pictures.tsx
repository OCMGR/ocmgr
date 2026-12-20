/**
 * The small pictures on the first-run pages of Outbox, Automations, Links,
 * Tags and Segments. Each is a 560 × 300 drawing of one real row of its
 * section, built from the app's own tokens and icons so it follows the theme.
 * They are decorative: `EmptyState` hides them from assistive technology.
 */
import type { ReactNode } from 'react';
import openaiLogo from '../assets/agents/openai.svg';
import { PictureCard } from '../ui/EmptyState.js';
import { cx } from '../ui/primitives.js';
import { QrCode } from '../ui/QrCode.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import './attention.css';

const Dot = ({ className }: { className: string }) => (
  <span className={cx('inline-block size-1.5 shrink-0 rounded-full', className)} />
);

const Avatar = ({ initials, size = 24 }: { initials: string; size?: number }) => (
  <span
    className="flex shrink-0 items-center justify-center rounded-full bg-clay text-cap font-semibold text-solid-ink"
    style={{ width: size, height: size }}
  >
    {initials}
  </span>
);

function Receipt({
  top,
  icon,
  name,
  state,
  ok,
}: {
  top: number;
  icon: ReactNode;
  name: string;
  state: string;
  ok: boolean;
}) {
  return (
    <PictureCard
      className="flex h-14 w-[198px] items-center gap-2.5 px-3.5"
      style={{ left: 330, top }}
    >
      {icon}
      <span className="grow text-base font-medium text-ink">{name}</span>
      <span className={cx('flex items-center gap-1.5 text-fine', ok ? 'text-ink' : 'text-muted')}>
        <Dot className={ok ? 'bg-healthy' : 'bg-faint'} />
        {state}
      </span>
    </PictureCard>
  );
}

export function OutboxPicture() {
  return (
    <>
      <svg className="absolute inset-0" width="560" height="300" fill="none" aria-hidden="true">
        <path d="M200 150 C265 150 265 68 330 68" className="stroke-faint" strokeWidth="1.5" />
        <path d="M200 150 L330 150" className="stroke-faint" strokeWidth="1.5" />
        <path
          d="M200 150 C265 150 265 232 330 232"
          className="stroke-faint"
          strokeWidth="1.5"
          strokeDasharray="4 4"
        />
      </svg>
      <PictureCard
        className="flex w-[168px] flex-col gap-1 px-3.5 py-3"
        style={{ left: 32, top: 118 }}
      >
        <span className="flex items-center gap-1.5 text-fine text-muted">
          <Dot className="bg-accent" />
          New member
        </span>
        <span className="text-row font-semibold text-ink">Priya Nair</span>
      </PictureCard>
      <Receipt
        top={40}
        icon={<SourceIcon decorative kind="piece:hubspot" size={16} />}
        name="HubSpot"
        state="Saved"
        ok
      />
      <Receipt
        top={122}
        icon={<img alt="" src={openaiLogo} width={16} height={16} className="dark:invert" />}
        name="ChatGPT"
        state="Received"
        ok
      />
      <Receipt
        top={204}
        icon={<SourceIcon decorative kind="bigquery" size={16} />}
        name="BigQuery"
        state="Waiting"
        ok={false}
      />
    </>
  );
}

function Step({
  state,
  title,
  note,
}: {
  state: 'done' | 'input' | 'todo';
  title: string;
  note: ReactNode;
}) {
  return (
    <li className="relative z-10 flex items-center gap-3">
      <span
        className={cx(
          'flex size-5 shrink-0 items-center justify-center rounded-full',
          state === 'done' && 'bg-ink text-ground',
          state === 'input' && 'border-2 border-accent bg-raised',
          state === 'todo' && 'border border-dashed border-faint bg-raised',
        )}
      >
        {state === 'done' && (
          <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path
              d="M2.5 6.2 5 8.5l4.5-5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </span>
      <span
        className={cx(
          'grow text-base',
          state === 'todo' ? 'text-muted' : 'text-ink',
          state === 'input' && 'font-semibold',
        )}
      >
        {title}
      </span>
      {note}
    </li>
  );
}

export function AutomationsPicture() {
  return (
    <PictureCard className="flex w-[440px] flex-col gap-4 px-5 py-4" style={{ left: 60, top: 34 }}>
      <div className="flex items-center gap-2">
        <span className="grow text-row font-semibold text-ink">Welcome new members</span>
        <span className="flex items-center gap-1.5 text-fine text-muted">
          <img alt="" src={openaiLogo} width={14} height={14} className="dark:invert" />
          ChatGPT
        </span>
      </div>
      <ol className="relative flex flex-col gap-[18px]">
        <span className="absolute top-2 bottom-2 left-[9.5px] w-px bg-rule" />
        <Step
          state="done"
          title="Triggered by New member"
          note={
            <span className="flex items-center gap-1.5 text-fine text-muted">
              <Avatar initials="AC" size={18} />
              Ada Chen
            </span>
          }
        />
        <Step
          state="done"
          title="Draft welcome message"
          note={<span className="text-fine text-muted">Done</span>}
        />
        <Step
          state="input"
          title="Approve before sending"
          note={
            <span className="work-state" data-state="needs_input">
              Needs input
            </span>
          }
        />
        <Step
          state="todo"
          title="Send in Slack"
          note={<span className="text-fine text-muted">Not started</span>}
        />
      </ol>
    </PictureCard>
  );
}

export function LinksPicture() {
  return (
    <PictureCard className="flex w-[480px] flex-col gap-4 p-5" style={{ left: 40, top: 46 }}>
      <div className="flex items-center gap-4">
        <span className="shrink-0 overflow-hidden rounded-chip [box-shadow:0_0_0_1px_var(--color-rule)]">
          <QrCode text="https://goto.community/london-meetup" size={56} />
        </span>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-row font-semibold whitespace-nowrap text-ink">
            goto.community/london-meetup
          </span>
          <span className="text-base whitespace-nowrap text-muted">
            → lu.ma/common-ground-london
          </span>
        </div>
      </div>
      <div className="flex items-end gap-8 border-t border-rule pt-4">
        <span className="flex flex-col">
          <span className="text-fact font-semibold text-ink">248</span>
          <span className="text-fine text-muted">clicks</span>
        </span>
        <span className="flex flex-col">
          <span className="text-fact font-semibold text-ink">36</span>
          <span className="text-fine text-muted">registered</span>
        </span>
        <span className="ml-auto flex items-center gap-0.5">
          <Avatar initials="PN" />
          <Avatar initials="AC" />
          <Avatar initials="LM" />
          <span className="pl-1.5 text-fine text-muted">+33</span>
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-wash">
        <div className="h-full w-[15%] rounded-full bg-accent" />
      </div>
    </PictureCard>
  );
}

const Chip = ({ children }: { children: string }) => (
  <span className="rounded-chip bg-wash px-2 py-0.5 text-fine text-ink">{children}</span>
);

export function TagsPicture() {
  return (
    <>
      <PictureCard className="flex w-[256px] flex-col gap-3 p-4" style={{ left: 32, top: 70 }}>
        <div className="flex items-center gap-3">
          <Avatar initials="PN" size={36} />
          <span className="flex flex-col">
            <span className="text-row font-semibold text-ink">Priya Nair</span>
            <span className="text-fine text-muted">Northstar Labs · 3 sources</span>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Chip>champion</Chip>
          <Chip>speaker</Chip>
          <span className="px-1 text-fine text-accent-text">+ Add tag</span>
        </div>
      </PictureCard>
      <div
        className="absolute flex w-[212px] flex-col gap-1 rounded-panel bg-raised p-2 [box-shadow:var(--shadow-float)]"
        style={{ left: 316, top: 52 }}
      >
        <span className="rounded-control border border-rule px-2.5 py-1.5 text-base text-muted">
          Find or create a tag
        </span>
        {[
          ['champion', true],
          ['speaker', true],
          ['at risk', false],
        ].map(([name, on]) => (
          <span
            key={String(name)}
            className="flex items-center justify-between rounded-control px-2.5 py-1.5 text-base text-ink"
          >
            {name}
            {on && <span className="text-accent-text">✓</span>}
          </span>
        ))}
      </div>
    </>
  );
}

export function SegmentsPicture() {
  return (
    <PictureCard className="flex w-[440px] flex-col gap-4 p-5" style={{ left: 60, top: 48 }}>
      <div className="flex items-baseline gap-2">
        <span className="grow text-row font-semibold text-ink">Newcomers</span>
        <span className="text-base text-muted">142 people</span>
      </div>
      <span className="self-start rounded-chip bg-wash px-2.5 py-1 text-base text-ink">
        First seen <span className="text-muted">is within the last</span> 30 days
      </span>
      <ul className="flex flex-col border-t border-rule">
        <li className="flex items-center gap-2.5 border-b border-rule py-2.5">
          <Avatar initials="AC" />
          <span className="grow text-base text-ink">
            Ada Chen <span className="text-muted">entered</span>
          </span>
          <Dot className="bg-healthy" />
          <span className="text-fine text-muted">2 hours ago</span>
        </li>
        <li className="flex items-center gap-2.5 py-2.5">
          <Avatar initials="LM" />
          <span className="grow text-base text-ink">
            Leo Martins <span className="text-muted">left</span>
          </span>
          <Dot className="bg-faint" />
          <span className="text-fine text-muted">Yesterday</span>
        </li>
      </ul>
    </PictureCard>
  );
}
