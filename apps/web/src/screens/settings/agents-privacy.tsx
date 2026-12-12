/**
 * Agents & privacy (ADR 0047): what every agent channel sees, the gateways an
 * agent calls through Datum, and the log of real values those gateways sent.
 *
 * Nothing here ever shows a resolved value. The disclosure log and the
 * preview name fields and references only, because that is all the API
 * returns, and a screen that could show more would be a second, unaudited way
 * to read a person's address.
 */
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import type { WorkspaceSettings } from '../../api/client.js';
import { type Resolution, useGateways, useResolutions } from '../../api/gateways.js';
import {
  useConnections,
  useCustomFields,
  useSetWorkspaceSettings,
  useWorkspaceSettings,
} from '../../api/queries.js';
import { useApiKeys, useWorkspaceMembers } from '../../api/session.js';
import { chipLabel } from '../../lib/gateway-fields.js';
import { isShownSource } from '../../lib/source-health.js';
import { Confirm } from '../../ui/Confirm.js';
import { Control, cx, More, Panel, Tag } from '../../ui/primitives.js';
import { SettingsHeading } from '../../ui/SettingsHeading.js';
import { useToast } from '../../ui/Toast.js';
import {
  GatewayTile,
  gatewayStatus,
  gatewayType,
  needsSignIn,
  useStartSignIn,
} from './gateway-helpers.js';
import { GatewaySheet } from './gateway-sheet.js';
import { message } from './shared.js';

type Mode = WorkspaceSettings['agent_privacy'];

const MODES: { mode: Mode; label: string; what: string; example: string }[] = [
  {
    mode: 'standard',
    label: 'Standard',
    what: 'Agents see what a signed-in teammate sees. Email addresses need write access.',
    example: 'Priya Raghunathan',
  },
  {
    mode: 'masked',
    label: 'Masked',
    what: 'Every email address is masked.',
    example: 'p•••@lattice.dev',
  },
  {
    mode: 'pseudonymous',
    label: 'Pseudonymous',
    what: 'Agents see references instead of people. Gateways put real values back only where you allow it.',
    example: 'Member 0b7e',
  },
];

const RANK: Record<Mode, number> = { standard: 0, masked: 1, pseudonymous: 2 };

export function AgentsPrivacy({
  isOwner,
  workspaceId,
}: {
  isOwner: boolean;
  workspaceId: string | undefined;
}) {
  const search = useSearch({ from: '/settings' });
  if (search.privacy_view === 'disclosures')
    return <Disclosures isOwner={isOwner} workspaceId={workspaceId} />;
  return (
    <section className="flex flex-col gap-10">
      <SettingsHeading
        title="Agents & privacy"
        description="Choose what agents see, and which real values Datum may pass on."
      />
      <PrivacyMode isOwner={isOwner} />
      <Gateways isOwner={isOwner} />
      <RecentDisclosures isOwner={isOwner} workspaceId={workspaceId} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Privacy mode
// ---------------------------------------------------------------------------

function PrivacyMode({ isOwner }: { isOwner: boolean }) {
  const settings = useWorkspaceSettings();
  const save = useSetWorkspaceSettings();
  const toast = useToast();
  const [confirm, setConfirm] = useState<Mode | null>(null);
  const current = settings.data?.agent_privacy;
  const choose = (mode: Mode) =>
    save.mutate(
      { agentPrivacy: mode },
      {
        onSuccess: () => {
          setConfirm(null);
          toast({
            message: `Agents now use ${MODES.find((m) => m.mode === mode)?.label ?? mode} mode.`,
          });
        },
        onError: (err) => {
          setConfirm(null);
          toast({ message: message(err), tone: 'error' });
        },
      },
    );
  const disabled = !isOwner || save.isPending || current === undefined;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-base font-semibold text-ink">Privacy mode</h3>
          <p className="text-fine text-muted">
            Applies to every agent channel: MCP, act, events, routines and agent API keys.
          </p>
        </div>
        <span className="hidden shrink-0 text-fine text-muted md:inline">What an agent sees</span>
      </div>
      {settings.isError && (
        <p role="alert" className="text-base text-ink">
          Could not read settings. {message(settings.error)}
        </p>
      )}
      <fieldset
        aria-label="Privacy mode"
        className="m-0 flex flex-col gap-2 border-0 p-0"
        disabled={disabled}
      >
        {MODES.map((m) => {
          const selected = current === m.mode;
          return (
            <label
              key={m.mode}
              className={cx(
                'flex items-center gap-3 rounded-panel border px-4 py-3',
                selected ? 'border-accent' : 'border-rule',
                disabled ? 'cursor-default' : 'cursor-pointer hover:bg-panel',
              )}
            >
              <input
                type="radio"
                name="agent-privacy"
                value={m.mode}
                checked={selected}
                onChange={() => {
                  if (current === undefined || current === m.mode) return;
                  if (RANK[m.mode] < RANK[current]) setConfirm(m.mode);
                  else choose(m.mode);
                }}
                className="size-4 shrink-0 accent-[var(--color-accent)]"
              />
              <span className="flex min-w-0 grow flex-col gap-0.5">
                <span className="text-row font-semibold text-ink">{m.label}</span>
                <span className="text-fine text-muted">{m.what}</span>
              </span>
              <span className="hidden w-[180px] shrink-0 truncate font-mono text-fine text-ink md:block">
                {m.example}
              </span>
            </label>
          );
        })}
      </fieldset>
      <p className="text-fine text-muted">
        {isOwner ? '' : 'Only an owner can change the mode. '}
        Judgment and thread tone have their own switches in{' '}
        <Link
          to="/settings"
          search={{ section: 'matching' }}
          className="text-accent-text hover:underline"
        >
          Matching
        </Link>
        .
      </p>
      {confirm !== null && (
        <Confirm
          title={`Switch agents to ${MODES.find((m) => m.mode === confirm)?.label} mode?`}
          action="Switch mode"
          busy={save.isPending}
          onClose={() => setConfirm(null)}
          onConfirm={() => choose(confirm)}
        >
          {confirm === 'standard'
            ? 'Agents will see names, and email addresses where they have write access. Gateways keep their own field limits.'
            : 'Agents will see names again. Email addresses stay masked.'}
        </Confirm>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Gateways
// ---------------------------------------------------------------------------

/**
 * `https://app.ocmgr.com/mcp/<ws>/gateway/swag` → `…/gateway/swag`: the part
 * that differs from row to row. The whole URL is the title and the sheet's.
 */
function shortGatewayUrl(url: string | null): string {
  if (url === null) return '';
  try {
    return `…/${new URL(url).pathname.split('/').slice(-2).join('/')}`;
  } catch {
    return url;
  }
}

function useCustomNames() {
  const custom = useCustomFields();
  return useMemo(
    () => new Map((custom.data?.fields ?? []).map((f) => [f.key, f.name] as const)),
    [custom.data],
  );
}

function Gateways({ isOwner }: { isOwner: boolean }) {
  const gateways = useGateways(isOwner);
  const search = useSearch({ from: '/settings' });
  const navigate = useNavigate({ from: '/settings' });
  const toast = useToast();
  const names = useCustomNames();
  const signIn = useStartSignIn();
  const connections = useConnections();
  const custom = useCustomFields(isOwner);
  const sources = useMemo(
    () =>
      [
        ...new Set(
          (connections.data?.connections ?? [])
            .filter(isShownSource)
            .map((c) => c.source ?? c.kind)
            .filter((s) => /^[a-z][a-z0-9_-]{0,63}$/.test(s)),
        ),
      ].sort(),
    [connections.data],
  );
  const open = (gateway: string | undefined) =>
    navigate({
      search: (prev) => {
        const { gateway: _gateway, gateway_result: _result, ...rest } = prev;
        return gateway === undefined ? rest : { ...rest, gateway };
      },
      replace: true,
    });

  // The OAuth callback lands here with the outcome; say it once.
  const result = search.gateway_result;
  useEffect(() => {
    if (result === undefined) return;
    toast(
      result === 'connected'
        ? { message: 'Gateway connected.' }
        : { message: 'Sign-in was declined. Nothing changed.', tone: 'error' },
    );
    navigate({
      search: (prev) => {
        const { gateway_result: _result, ...rest } = prev;
        return rest;
      },
      replace: true,
    });
  }, [result, toast, navigate]);

  const list = gateways.data?.servers ?? [];
  const selected =
    search.gateway === undefined ? undefined : list.find((g) => g.id === search.gateway);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-base font-semibold text-ink">Gateways</h3>
          <p className="text-fine text-muted">
            Tools agents call through Datum. Real values go only to the fields you allow.
          </p>
        </div>
        {isOwner && list.length > 0 && (
          <Control variant="accent" onClick={() => open('new')}>
            + Add gateway
          </Control>
        )}
      </div>
      {!isOwner ? (
        <p className="text-base text-muted">Only an owner can see or change gateways.</p>
      ) : gateways.isPending ? (
        <p className="text-base text-muted">Reading gateways…</p>
      ) : gateways.isError ? (
        <p role="alert" className="text-base text-ink">
          Could not read gateways. {message(gateways.error)}
        </p>
      ) : list.length === 0 ? (
        <GatewaysEmpty onAdd={() => open('new')} />
      ) : (
        <Panel className="overflow-hidden">
          <div className="gateway-row settings-table-head hidden bg-panel text-fine text-muted md:grid">
            <span>Gateway</span>
            <span>Type</span>
            <span>Fields allowed</span>
            <span>Status</span>
            <span />
          </div>
          {list.map((g, index) => {
            const status = gatewayStatus(g);
            const fields = g.policy.fields ?? [];
            return (
              <div
                key={g.id}
                className={cx('gateway-row', index < list.length - 1 && 'border-b border-rule')}
              >
                <span className="flex min-w-0 items-center gap-3">
                  <GatewayTile name={g.display_name} />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <button
                      type="button"
                      className="truncate text-left text-row font-medium text-ink hover:underline"
                      onClick={() => open(g.id)}
                    >
                      {g.display_name}
                    </button>
                    <span
                      className="truncate font-mono text-fine text-muted"
                      title={g.gateway_url ?? undefined}
                    >
                      {shortGatewayUrl(g.gateway_url)}
                    </span>
                  </span>
                </span>
                <span className="hidden truncate text-base text-ink md:block">
                  {gatewayType(g)}
                </span>
                <span className="hidden min-w-0 items-center gap-1.5 md:flex">
                  {fields.length === 0 ? (
                    <span className="text-fine text-muted">None</span>
                  ) : (
                    <>
                      {fields.slice(0, 2).map((f) => (
                        <Tag key={f}>{chipLabel(f, names)}</Tag>
                      ))}
                      <More
                        count={fields.length - 2}
                        names={fields.slice(2).map((f) => chipLabel(f, names))}
                      />
                    </>
                  )}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-base whitespace-nowrap text-ink">
                  <span
                    aria-hidden="true"
                    className={cx('size-1.5 shrink-0 rounded-full', status.dot)}
                  />
                  {status.word}
                  {needsSignIn(g) && (
                    <>
                      <span className="text-muted">·</span>
                      <button
                        type="button"
                        disabled={signIn.pending}
                        className="text-accent-text hover:underline"
                        onClick={() => signIn.start(g.id)}
                      >
                        Connect
                      </button>
                    </>
                  )}
                </span>
                <button
                  type="button"
                  aria-label={`Open ${g.display_name}`}
                  onClick={() => open(g.id)}
                  className="hidden size-control place-items-center justify-self-end rounded-control text-muted hover:bg-wash hover:text-ink md:grid"
                >
                  ⋯
                </button>
              </div>
            );
          })}
        </Panel>
      )}
      {isOwner && search.gateway !== undefined && (search.gateway === 'new' || selected) && (
        <GatewaySheet
          gateway={selected}
          sources={sources}
          customFields={custom.data?.fields ?? []}
          onClose={() => open(undefined)}
          onCreated={(g) => open(g.id)}
        />
      )}
    </div>
  );
}

function GatewaysEmpty({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-panel border border-rule bg-panel px-6 py-10 text-center">
      <div className="flex flex-wrap items-center justify-center gap-3" aria-hidden="true">
        <span className="rounded-control border border-rule bg-ground px-2.5 py-1 font-mono text-fine text-muted">
          {'{{datum:0b7e.email}}'}
        </span>
        <span className="text-muted">→</span>
        <span className="inline-flex items-center gap-1.5 rounded-control border border-rule bg-ground px-2.5 py-1 text-fine text-ink">
          <span className="size-1.5 rounded-full bg-healthy" />
          Email, only if allowed
        </span>
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-base font-semibold text-ink">No gateways yet</p>
        <p className="text-fine text-muted">
          Add one when a tool needs real values, such as a swag store that needs an email.
        </p>
      </div>
      <Control variant="accent" onClick={onAdd}>
        + Add gateway
      </Control>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Disclosures
// ---------------------------------------------------------------------------

function useWhoNames(isOwner: boolean, workspaceId: string | undefined) {
  const members = useWorkspaceMembers(workspaceId);
  const keys = useApiKeys(isOwner);
  return useMemo(() => {
    const people = new Map(
      (members.data ?? []).map((m) => [m.userId, m.user.name || m.user.email] as const),
    );
    const apiKeys = new Map((keys.data?.keys ?? []).map((k) => [k.id, k.name] as const));
    return (resolution: Resolution): string => {
      const id = resolution.actor.id ?? '';
      const who =
        resolution.actor.type === 'user'
          ? (people.get(id) ?? 'A teammate')
          : resolution.actor.type === 'api'
            ? (apiKeys.get(id) ?? 'An API key')
            : resolution.actor.type === 'system'
              ? 'Datum'
              : resolution.actor.type;
      return resolution.surface === 'act' ? `${who} · act` : who;
    };
  }, [members.data, keys.data]);
}

function resolutionFields(resolution: Resolution): string[] {
  return [
    ...new Set([
      ...resolution.members.flatMap((m) => m.fields),
      // A one-time reference is an address Datum did not know, not a member's
      // field: label it apart so "Email" beside "1 member" never reads as theirs.
      ...resolution.ephemeral.map((e) => `ephemeral.${e.kind}`),
    ]),
  ];
}

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

const clock = (d: Date) =>
  d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });

/** "12:41" today, "Fri 16:02" this week, "19 Nov 16:02" before that. */
function shortTime(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (sameDay(d, now)) return clock(d);
  const days = (now.getTime() - d.getTime()) / 86_400_000;
  const day =
    days < 6
      ? d.toLocaleDateString(undefined, { weekday: 'short' })
      : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  return `${day} ${clock(d)}`;
}

function dayHeading(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (sameDay(d, now)) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

function DisclosureRow({
  resolution,
  time,
  gateway,
  who,
  names,
  last,
}: {
  resolution: Resolution;
  time: string;
  gateway: string;
  who: string;
  names: ReadonlyMap<string, string>;
  last: boolean;
}) {
  const fields = resolutionFields(resolution);
  const count = resolution.members.length;
  const unknown = resolution.ephemeral.length;
  return (
    <div className={cx('disclosure-row', !last && 'border-b border-rule')}>
      <span className="font-mono text-fine text-muted whitespace-nowrap">{time}</span>
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="truncate text-row font-medium text-ink">{gateway}</span>
        <span className="truncate font-mono text-fine text-muted">{resolution.tool}</span>
      </span>
      <span className="hidden min-w-0 items-center gap-1.5 md:flex">
        {fields.slice(0, 2).map((f) => (
          <Tag key={f}>{chipLabel(f, names)}</Tag>
        ))}
        <More count={fields.length - 2} names={fields.slice(2).map((f) => chipLabel(f, names))} />
      </span>
      <span className="text-base whitespace-nowrap text-muted">
        {(count > 0 || unknown === 0) && (
          <>
            <span className="font-semibold text-ink tabular-nums">{count.toLocaleString()}</span>{' '}
            {count === 1 ? 'member' : 'members'}
          </>
        )}
        {count > 0 && unknown > 0 && ' · '}
        {unknown > 0 && (
          <>
            <span className="font-semibold text-ink tabular-nums">{unknown.toLocaleString()}</span>{' '}
            unknown
          </>
        )}
      </span>
      <span className="hidden truncate text-base text-ink md:block" title={who}>
        {who}
      </span>
    </div>
  );
}

function RecentDisclosures({
  isOwner,
  workspaceId,
}: {
  isOwner: boolean;
  workspaceId: string | undefined;
}) {
  const resolutions = useResolutions({ limit: 4 });
  const gateways = useGateways(isOwner);
  const who = useWhoNames(isOwner, workspaceId);
  const names = useCustomNames();
  const gatewayNames = new Map((gateways.data?.servers ?? []).map((g) => [g.id, g.display_name]));
  const rows = resolutions.data?.pages[0]?.resolutions ?? [];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-base font-semibold text-ink">Recent disclosures</h3>
          <p className="text-fine text-muted">
            {rows.length === 0 && resolutions.isSuccess
              ? 'No gateway calls have sent real values.'
              : 'Gateway calls that sent real values. Datum logs the fields, never the values.'}
          </p>
        </div>
        {rows.length > 0 && (
          <Link
            to="/settings"
            search={{ section: 'agents', privacy_view: 'disclosures' }}
            className="shrink-0 text-cell font-medium hover:underline"
          >
            View all →
          </Link>
        )}
      </div>
      {resolutions.isError && (
        <p role="alert" className="text-base text-ink">
          Could not read disclosures. {message(resolutions.error)}
        </p>
      )}
      {rows.length > 0 && (
        <Panel className="overflow-hidden">
          {rows.map((r, i) => (
            <DisclosureRow
              key={r.id}
              resolution={r}
              time={shortTime(r.time)}
              gateway={gatewayNames.get(r.server) ?? 'Gateway'}
              who={who(r)}
              names={names}
              last={i === rows.length - 1}
            />
          ))}
        </Panel>
      )}
    </div>
  );
}

const PERIODS = [
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
  { value: '90', label: 'Last 90 days' },
  { value: 'all', label: 'All time' },
] as const;

function Disclosures({
  isOwner,
  workspaceId,
}: {
  isOwner: boolean;
  workspaceId: string | undefined;
}) {
  const [server, setServer] = useState('');
  const [period, setPeriod] = useState<(typeof PERIODS)[number]['value']>('30');
  // Fixed per period so the query key is stable while the page is open.
  const since = useMemo(
    () =>
      period === 'all'
        ? undefined
        : new Date(Date.now() - Number(period) * 86_400_000).toISOString(),
    [period],
  );
  const resolutions = useResolutions({
    ...(server ? { server } : {}),
    ...(since ? { since } : {}),
  });
  const gateways = useGateways(isOwner);
  const who = useWhoNames(isOwner, workspaceId);
  const names = useCustomNames();
  const gatewayNames = new Map((gateways.data?.servers ?? []).map((g) => [g.id, g.display_name]));
  const rows = resolutions.data?.pages.flatMap((p) => p.resolutions) ?? [];
  const groups: { day: string; heading: string; rows: Resolution[] }[] = [];
  for (const r of rows) {
    const at = new Date(r.time);
    const day = `${at.getFullYear()}-${at.getMonth() + 1}-${at.getDate()}`;
    const last = groups[groups.length - 1];
    if (last?.day === day) last.rows.push(r);
    else groups.push({ day, heading: dayHeading(r.time), rows: [r] });
  }
  return (
    <section className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-base">
          <Link to="/settings" search={{ section: 'agents' }} className="text-muted hover:text-ink">
            Agents & privacy
          </Link>
          <span className="text-faint">/</span>
          <span className="font-medium text-ink">Disclosures</span>
        </nav>
        <SettingsHeading
          title="Disclosures"
          description="Every gateway call that sent real values. Fields are logged, values never are."
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {isOwner && (
          <select
            aria-label="Gateway"
            value={server}
            onChange={(e) => setServer(e.target.value)}
            className="h-control w-[200px] max-w-full rounded-control border border-input-rule bg-ground px-2.5 text-base text-ink"
          >
            <option value="">All gateways</option>
            {(gateways.data?.servers ?? []).map((g) => (
              <option key={g.id} value={g.id}>
                {g.display_name}
              </option>
            ))}
          </select>
        )}
        <select
          aria-label="Period"
          value={period}
          onChange={(e) => setPeriod(e.target.value as typeof period)}
          className="h-control w-[160px] max-w-full rounded-control border border-input-rule bg-ground px-2.5 text-base text-ink"
        >
          {PERIODS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
      </div>
      {resolutions.isError && (
        <p role="alert" className="text-base text-ink">
          Could not read disclosures. {message(resolutions.error)}
        </p>
      )}
      {resolutions.isPending ? (
        <p className="text-base text-muted">Reading disclosures…</p>
      ) : rows.length === 0 ? (
        <p className="text-base text-muted">Nothing sent in this period.</p>
      ) : (
        <Panel className="overflow-hidden">
          <div className="disclosure-row settings-table-head hidden bg-panel text-fine text-muted md:grid">
            <span>Time</span>
            <span>Gateway and tool</span>
            <span>Fields</span>
            <span>Members</span>
            <span>Who</span>
          </div>
          {groups.map((group) => (
            <Group key={group.day} heading={group.heading} count={group.rows.length}>
              {group.rows.map((r, i) => (
                <DisclosureRow
                  key={r.id}
                  resolution={r}
                  time={clock(new Date(r.time))}
                  gateway={gatewayNames.get(r.server) ?? 'Gateway'}
                  who={who(r)}
                  names={names}
                  last={i === group.rows.length - 1}
                />
              ))}
            </Group>
          ))}
          <div className="flex h-footer items-center justify-between border-t border-rule bg-panel px-4 text-fine text-muted">
            <span>
              {rows.length.toLocaleString()} {rows.length === 1 ? 'call' : 'calls'}
              {resolutions.hasNextPage ? ' so far' : ''}
            </span>
            {resolutions.hasNextPage && (
              <Control
                disabled={resolutions.isFetchingNextPage}
                onClick={() => resolutions.fetchNextPage()}
              >
                {resolutions.isFetchingNextPage ? 'Loading…' : 'Load more'}
              </Control>
            )}
          </div>
        </Panel>
      )}
    </section>
  );
}

function Group({
  heading,
  count,
  children,
}: {
  heading: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="flex h-thead items-center gap-1.5 border-b border-rule bg-panel px-4">
        <span className="text-base font-semibold text-ink">{heading}</span>
        <span className="text-fine text-muted">· {count}</span>
      </div>
      {children}
    </div>
  );
}
