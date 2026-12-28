/**
 * Where signups came from (ADR 0046): `get_attribution_report` by link, with
 * the sources a platform reported for the signups no tracked link explains.
 * Three groups that sum to every signup: your links, other links and ads, and
 * no source reported.
 */
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { bare, useSignupSources } from '../api/links.js';
import { sourceName } from '../lib/language.js';
import { Select } from '../ui/Field.js';
import { reportedLabel, viaLabel } from '../ui/LinkVia.js';
import { Meter } from '../ui/Meter.js';
import { grouped, usePhone } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import {
  CellAnchor,
  GroupHead,
  PhoneTableHead,
  Table,
  TableBody,
  TableHead,
  TableLoadError,
  TableMessage,
  TableRow,
  Td,
  Th,
} from '../ui/Table.js';

type Sources = { source: string; conversions: number }[];
interface Row {
  key: string;
  name: ReactNode;
  secondary?: string;
  on: Sources;
  clicks?: number;
  signups: number;
}

const PERIODS = [
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 90 days' },
  { days: 365, label: 'Last 12 months' },
];
const signupCount = (n: number) => `${grouped(n)} ${n === 1 ? 'signup' : 'signups'}`;

export function SignupSources({ enabled }: { enabled: boolean }) {
  const phone = usePhone();
  const search = useSearch({ from: '/links' });
  const navigate = useNavigate();
  const scope = search.on ?? 'events';
  const days = search.days ?? 90;
  const report = useSignupSources(scope, days, enabled);
  // The sources to choose from do not change with the one chosen.
  const every = useSignupSources('events', days, enabled);
  const kinds = new Set(every.data?.rows.flatMap((row) => row.sources.map((s) => s.source)) ?? []);
  if (scope !== 'events' && scope !== 'all') kinds.add(scope);
  const show = (next: { on?: string; days?: number }) => {
    const chosen = { on: scope, days, ...next };
    void navigate({
      to: '/links',
      search: {
        view: 'signups',
        ...(chosen.on === 'events' ? {} : { on: chosen.on }),
        ...(chosen.days === 90 ? {} : { days: chosen.days }),
      },
      replace: true,
    });
  };

  const data = report.data;
  const totals = data?.totals;
  const none = totals ? totals.unattributed - totals.reported : 0;
  const credited = totals ? totals.conversions - totals.unattributed : 0;
  const yours: Row[] = (data?.rows ?? []).flatMap((row) => {
    const signups =
      row.conversions.click_token + row.conversions.utm_link + row.conversions.member_time;
    if (!row.attributed || row.key === null || !row.link || signups === 0) return [];
    const url = row.label ?? '';
    return [
      {
        key: row.key,
        name: (
          <Link to="/links/$id" params={{ id: row.key }} className="hover:underline">
            {viaLabel({ ...row.link, url })}
          </Link>
        ),
        secondary: bare(url),
        on: row.sources,
        clicks: row.clicks,
        signups,
      },
    ];
  });
  const others: Row[] = (data?.reported ?? []).map((row) => ({
    key: JSON.stringify([row.adNetwork, row.source, row.campaign]),
    // The contract lets agent privacy leave these two out; a session always gets them.
    name: reportedLabel({
      adNetwork: row.adNetwork,
      source: row.source ?? null,
      campaign: row.campaign ?? null,
    }),
    on: row.sources,
    signups: row.conversions,
  }));
  const listed = others.reduce((sum, row) => sum + row.signups, 0);
  if (totals && totals.reported > listed)
    others.push({ key: 'rest', name: 'Other sources', on: [], signups: totals.reported - listed });
  const most = Math.max(1, ...[...yours, ...others].map((row) => row.signups));
  const columns = phone ? 2 : 4;

  const group = (label: string, count: number, rows: Row[]) =>
    count > 0 && (
      <TableBody>
        <GroupHead label={label} count={signupCount(count)} colSpan={columns} />
        {rows.map((row) => (
          <TableRow key={row.key}>
            <Td kind="anchor">
              <CellAnchor
                secondary={!phone && row.secondary}
                fold={
                  phone && [
                    [
                      ...row.on.map((s) => sourceName(s.source)),
                      ...(row.clicks === undefined
                        ? []
                        : [`${grouped(row.clicks)} ${row.clicks === 1 ? 'click' : 'clicks'}`]),
                    ].join(' · '),
                  ]
                }
              >
                {row.name}
              </CellAnchor>
            </Td>
            {!phone && (
              <>
                <Td>
                  <SignedUpOn on={row.on} />
                </Td>
                <Td align="right">{row.clicks === undefined ? '–' : grouped(row.clicks)}</Td>
              </>
            )}
            <Td kind="figure" align="right">
              <span className="flex items-center justify-end gap-5">
                {!phone && <Meter value={(100 * row.signups) / most} className="w-[140px]" />}
                <span className="min-w-8">{grouped(row.signups)}</span>
              </span>
            </Td>
          </TableRow>
        ))}
      </TableBody>
    );

  return (
    <div className="flex grow flex-col overflow-y-auto">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-4 md:px-6 md:py-6">
        <p className="text-base text-muted" data-testid="signups-known">
          {totals && totals.conversions > 0 && (
            <>
              <span className="pr-1 text-title font-semibold text-ink tabular-nums">
                {grouped(totals.conversions - none)}
              </span>{' '}
              of {signupCount(totals.conversions)} {totals.conversions === 1 ? 'has' : 'have'} a
              known source
            </>
          )}
        </p>
        <div className="flex gap-2 md:ml-auto">
          <Select
            label="Signed up on"
            className="w-[180px]"
            value={scope}
            onChange={(e) => show({ on: e.target.value })}
          >
            <option value="events">All events and forms</option>
            {[...kinds]
              .map((kind) => ({ kind, name: sourceName(kind) }))
              .sort((a, b) => a.name.localeCompare(b.name))
              .map(({ kind, name }) => (
                <option key={kind} value={kind}>
                  {name}
                </option>
              ))}
            <option value="all">Everything, with joins</option>
          </Select>
          <Select
            label="Period"
            className="w-[140px]"
            value={days}
            onChange={(e) => show({ days: Number(e.target.value) })}
          >
            {PERIODS.map((period) => (
              <option key={period.days} value={period.days}>
                {period.label}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <Table label="Where signups came from" className="border-t border-rule">
        {phone ? (
          <PhoneTableHead first="Source" second="Signups" secondWidth="w-[88px]" />
        ) : (
          <TableHead>
            <Th>Source</Th>
            <Th width="w-[200px]">Signed up on</Th>
            <Th width="w-[100px]" align="right">
              Clicks
            </Th>
            <Th width="w-[280px]" align="right" sorted="descending">
              Signups
            </Th>
          </TableHead>
        )}
        {report.isError ? (
          <TableBody>
            <TableLoadError
              colSpan={columns}
              what="where signups came from"
              reason={report.error.message}
              onRetry={() => void report.refetch()}
            />
          </TableBody>
        ) : !totals ? (
          <TableMessage colSpan={columns}>Loading…</TableMessage>
        ) : totals.conversions === 0 ? (
          <TableMessage colSpan={columns}>No signups in this period.</TableMessage>
        ) : (
          <>
            {group('Your links', credited, yours)}
            {group('Other links and ads', totals.reported, others)}
            {group('No source reported', none, [])}
          </>
        )}
      </Table>
    </div>
  );
}

function SignedUpOn({ on }: { on: Sources }) {
  const [first, ...rest] = on;
  if (!first) return <span className="text-muted">–</span>;
  return (
    <span
      className="flex items-center gap-2"
      title={on.map((s) => `${sourceName(s.source)}: ${grouped(s.conversions)}`).join(', ')}
    >
      <SourceIcon decorative kind={first.source} size={14} />
      <span className="truncate">{sourceName(first.source)}</span>
      {rest.length > 0 && <span className="text-muted">+{rest.length}</span>}
    </span>
  );
}
