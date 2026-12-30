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
import { Select } from '../../ui/Field.js';
import { HeldOption } from '../../ui/HeldOption.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control, cx, More, Tag } from '../../ui/primitives.js';
import { RadioCard } from '../../ui/RadioCard.js';
import { SettingsHeading } from '../../ui/SettingsHeading.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import { ResultDot, StatusDot } from '../../ui/StatusDot.js';
import {
  CellAnchor,
  GroupHead,
  Table,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  Td,
  Th,
} from '../../ui/Table.js';
import { Tile } from '../../ui/Tile.js';
import { useToast } from '../../ui/Toast.js';
import { useWidth } from '../../ui/useWidth.js';
import { gatewayStatus, gatewayType, needsSignIn, useStartSignIn } from './gateway-helpers.js';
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
    <section className="flex flex-col gap-7">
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
    <SettingsSection
      wide
      title="Privacy mode"
      description="Applies to every agent channel: MCP, act, events, routines and agent API keys."
      action={<span className="text-fine text-muted max-md:hidden">What an agent sees</span>}
    >
      {settings.isError && (
        <LoadError
          what="the privacy mode"
          reason={message(settings.error)}
          onRetry={() => void settings.refetch()}
        />
      )}
      <fieldset
        aria-label="Privacy mode"
        disabled={disabled}
        className="m-0 flex flex-col gap-2 border-0 p-0"
      >
        {MODES.map((m) => (
          <RadioCard
            key={m.mode}
            name="agent-privacy"
            value={m.mode}
            title={m.label}
            description={m.what}
            example={m.example}
            checked={current === m.mode}
            onChange={() => {
              if (current === undefined || current === m.mode) return;
              if (RANK[m.mode] < RANK[current]) setConfirm(m.mode);
              else choose(m.mode);
            }}
          />
        ))}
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
    </SettingsSection>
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
  const [box, width] = useWidth();
  const narrow = width < 660;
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
    <SettingsSection
      wide
      title="Gateways"
      description="Tools agents call through Datum. Real values go only to the fields you allow."
      action={
        isOwner && list.length > 0 ? (
          <Control onClick={() => open('new')}>Add gateway</Control>
        ) : undefined
      }
    >
      {gateways.isError && (
        <LoadError
          what={gateways.data ? 'the latest gateways' : 'gateways'}
          reason={message(gateways.error)}
          onRetry={() => void gateways.refetch()}
        />
      )}
      {!isOwner ? (
        <p className="text-base text-muted">Only an owner can see or change gateways.</p>
      ) : gateways.isPending ? (
        <p className="text-base text-muted">Reading gateways…</p>
      ) : !gateways.data ? null : list.length === 0 ? (
        <GatewaysEmpty onAdd={() => open('new')} />
      ) : (
        <div ref={box} className="contain-inline-size">
          <Table framed label="Gateways">
            <TableHead>
              <Th>Gateway</Th>
              {!narrow && (
                <>
                  <Th width="w-[204px]">Fields allowed</Th>
                  <Th width="w-[196px]">Status</Th>
                </>
              )}
              <Th width="w-[84px]">
                <span className="sr-only">Actions</span>
              </Th>
            </TableHead>
            <TableBody>
              {list.map((g) => {
                const status = gatewayStatus(g);
                const fields = (g.policy.fields ?? []).map((f) => chipLabel(f, names));
                const state = (
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <ResultDot tone={status.dot}>{status.word}</ResultDot>
                    {needsSignIn(g) && (
                      <button
                        type="button"
                        disabled={signIn.pending}
                        className="text-fine text-accent-text hover:underline"
                        onClick={() => signIn.start(g.id)}
                      >
                        Connect
                      </button>
                    )}
                  </span>
                );
                return (
                  <TableRow key={g.id}>
                    <Td kind="anchor" className="py-2">
                      <CellAnchor
                        lead={<Tile name={g.display_name} />}
                        secondary={
                          <span title={g.gateway_url ?? undefined}>
                            {gatewayType(g)}
                            {g.gateway_url !== null && (
                              <>
                                {' · '}
                                <span className="font-mono">{shortGatewayUrl(g.gateway_url)}</span>
                              </>
                            )}
                          </span>
                        }
                        fold={
                          narrow && [
                            fields.length === 0 ? 'No fields allowed' : fields.join(', '),
                            state,
                          ]
                        }
                      >
                        <button
                          type="button"
                          title={g.display_name}
                          className={cx(
                            'max-w-full text-left hover:underline',
                            !narrow && 'truncate',
                          )}
                          onClick={() => open(g.id)}
                        >
                          {g.display_name}
                        </button>
                      </CellAnchor>
                    </Td>
                    {!narrow && (
                      <>
                        <Td wrap>
                          <Fields labels={fields} />
                        </Td>
                        <Td wrap>{state}</Td>
                      </>
                    )}
                    <Td align="right">
                      <Control
                        variant="ghost"
                        aria-label={`Open ${g.display_name}`}
                        onClick={() => open(g.id)}
                      >
                        Open
                      </Control>
                    </Td>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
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
    </SettingsSection>
  );
}

/** What may be sent: two chips, then how many more. */
function Fields({ labels }: { labels: readonly string[] }) {
  if (labels.length === 0) return <span className="text-fine text-muted">None</span>;
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {labels.slice(0, 2).map((label) => (
        <Tag key={label}>{label}</Tag>
      ))}
      <More count={labels.length - 2} names={labels.slice(2)} />
    </span>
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
          <StatusDot tone="healthy" />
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
        Add gateway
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

type DisclosureItem = {
  resolution: Resolution;
  time: string;
  gateway: string;
  who: string;
};

/** The log of values sent, in groups by day or as one short list. */
function DisclosureTable({
  label,
  groups,
  names,
  footer,
}: {
  label: string;
  groups: readonly { key: string; heading?: string; items: readonly DisclosureItem[] }[];
  names: ReadonlyMap<string, string>;
  footer?: { text: string; action: ReactNode };
}) {
  const [box, width] = useWidth();
  // The fields and the person go under the gateway before its name is cut.
  const narrow = width < 700;
  const columns = narrow ? 2 : 5;
  return (
    <div ref={box} className="contain-inline-size">
      <Table framed label={label}>
        <TableHead>
          <Th>Gateway and tool</Th>
          {!narrow && <Th width="w-[188px]">Fields</Th>}
          {!narrow && (
            <>
              <Th width="w-[108px]">Members</Th>
              <Th width="w-[176px]">Who</Th>
            </>
          )}
          <Th width={narrow ? 'w-[104px]' : 'w-[120px]'} align="right">
            Time
          </Th>
        </TableHead>
        {groups.map((group) => (
          <TableBody key={group.key}>
            {group.heading !== undefined && (
              <GroupHead
                colSpan={columns}
                label={group.heading}
                count={group.items.length.toLocaleString()}
              />
            )}
            {group.items.map(({ resolution, time, gateway, who }) => {
              const fields = resolutionFields(resolution).map((f) => chipLabel(f, names));
              return (
                <TableRow key={resolution.id}>
                  <Td kind="anchor" className="py-2">
                    <CellAnchor
                      secondary={<span className="font-mono">{resolution.tool}</span>}
                      fold={
                        narrow && [
                          fields.join(', '),
                          <Reached key="reached" resolution={resolution} />,
                          who,
                        ]
                      }
                    >
                      {gateway}
                    </CellAnchor>
                  </Td>
                  {!narrow && (
                    <Td wrap>
                      <Fields labels={fields} />
                    </Td>
                  )}
                  {!narrow && (
                    <>
                      <Td wrap>
                        <Reached resolution={resolution} />
                      </Td>
                      <Td title={who}>{who}</Td>
                    </>
                  )}
                  <Td kind="meta" align="right">
                    {time}
                  </Td>
                </TableRow>
              );
            })}
          </TableBody>
        ))}
        {footer && (
          <TableFooter colSpan={columns} action={footer.action}>
            {footer.text}
          </TableFooter>
        )}
      </Table>
    </div>
  );
}

function Reached({ resolution }: { resolution: Resolution }) {
  const count = resolution.members.length;
  const unknown = resolution.ephemeral.length;
  return (
    <span className="text-muted">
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
    <SettingsSection
      wide
      title="Recent disclosures"
      description={
        rows.length === 0 && resolutions.isSuccess
          ? 'No gateway calls have sent real values.'
          : 'Gateway calls that sent real values. Datum logs the fields, never the values.'
      }
      action={
        rows.length > 0 ? (
          <Link
            to="/settings"
            search={{ section: 'agents', privacy_view: 'disclosures' }}
            className="text-cell font-medium hover:underline"
          >
            View all →
          </Link>
        ) : undefined
      }
    >
      {resolutions.isError && (
        <LoadError
          what={rows.length ? 'the latest disclosures' : 'disclosures'}
          reason={message(resolutions.error)}
          onRetry={() => void resolutions.refetch()}
        />
      )}
      {rows.length > 0 && (
        <DisclosureTable
          label="Recent disclosures"
          names={names}
          groups={[
            {
              key: 'recent',
              items: rows.map((r) => ({
                resolution: r,
                time: shortTime(r.time),
                gateway: gatewayNames.get(r.server) ?? 'Gateway',
                who: who(r),
              })),
            },
          ]}
        />
      )}
    </SettingsSection>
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
          <Select
            label="Gateway"
            value={server}
            onChange={(e) => setServer(e.target.value)}
            className="w-[200px] max-w-full"
          >
            <option value="">All gateways</option>
            <HeldOption
              value={server}
              choices={gateways.data?.servers.map((g) => g.id) ?? []}
              loaded={gateways.isSuccess}
            />
            {(gateways.data?.servers ?? []).map((g) => (
              <option key={g.id} value={g.id}>
                {g.display_name}
              </option>
            ))}
          </Select>
        )}
        <Select
          label="Period"
          value={period}
          onChange={(e) => setPeriod(e.target.value as typeof period)}
          className="w-[160px] max-w-full"
        >
          {PERIODS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </Select>
      </div>
      {resolutions.isError && (
        <LoadError
          what={rows.length ? 'more disclosures' : 'disclosures'}
          reason={message(resolutions.error)}
          onRetry={() =>
            void (resolutions.isFetchNextPageError
              ? resolutions.fetchNextPage()
              : resolutions.refetch())
          }
        />
      )}
      {resolutions.isPending ? (
        <p className="text-base text-muted">Reading disclosures…</p>
      ) : rows.length === 0 ? (
        resolutions.isSuccess && (
          <p className="text-base text-muted">Nothing sent in this period.</p>
        )
      ) : (
        <DisclosureTable
          label="Disclosures"
          names={names}
          groups={groups.map((group) => ({
            key: group.day,
            heading: group.heading,
            items: group.rows.map((r) => ({
              resolution: r,
              time: clock(new Date(r.time)),
              gateway: gatewayNames.get(r.server) ?? 'Gateway',
              who: who(r),
            })),
          }))}
          footer={{
            text: `${rows.length.toLocaleString()} ${rows.length === 1 ? 'call' : 'calls'}${resolutions.hasNextPage ? ' so far' : ''}`,
            action: resolutions.hasNextPage && (
              <Control
                disabled={resolutions.isFetchingNextPage}
                onClick={() => resolutions.fetchNextPage()}
              >
                {resolutions.isFetchingNextPage ? 'Loading…' : 'Load more'}
              </Control>
            ),
          }}
        />
      )}
    </section>
  );
}
