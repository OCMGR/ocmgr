import { darkPalettes, palettes, TEAM_FILL } from '@ocmgr/chart-theme';
import { useMemo, useState } from 'react';
import { useUsage } from '../api/queries/workspace.js';
import { Chart, useChartTheme } from '../ui/Chart.js';
import { Fact, FactStrip } from '../ui/Facts.js';
import { FamilyUsage } from '../ui/FamilyUsage.js';
import { Select } from '../ui/Field.js';
import { Refunded } from '../ui/Refunded.js';
import { SettingsHeading } from '../ui/SettingsHeading.js';
import { HostingPlan } from './Hosting.js';

const usageDay = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' });

/** "2026-12" as "December 2026". */
const monthName = (month: string) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

export function Usage() {
  const query = useUsage();
  const [monthIndex, setMonthIndex] = useState(0);
  const theme = useChartTheme();
  const data = query.data;
  const month = data?.months[monthIndex];
  /*
   * No selected month means no rows. `startsWith('')` matches every day,
   * so guard an empty months list or an index beyond it to avoid showing all
   * days under a heading that names no month.
   */
  const rows = useMemo(
    () =>
      (month === undefined
        ? []
        : (data?.days ?? []).filter((r) => r.day.startsWith(month.month))
      ).map((r) => ({
        ...r,
        displayDay: usageDay.format(new Date(r.day)),
        seriesOrder: r.metric === 'events_in' ? 0 : r.metric === 'events_out' ? 1 : 2,
        series: r.metric.endsWith('_backfill')
          ? 'Backfill'
          : r.metric === 'events_in'
            ? 'Incoming'
            : r.metric === 'events_out'
              ? 'Outgoing'
              : r.metric,
      })),
    [data, month],
  );
  const chart = useMemo(
    () => ({
      mark: 'bar',
      encoding: {
        x: {
          field: 'day',
          type: 'temporal',
          timeUnit: 'utcyearmonthdate',
          title: 'Day',
          axis: { format: '%d %b', tickCount: 6, labelOverlap: true, labelExpr: null },
        },
        y: { field: 'count', type: 'quantitative', aggregate: 'sum', title: 'Events' },
        color: {
          field: 'series',
          type: 'nominal',
          scale: {
            domain: ['Incoming', 'Outgoing', 'Backfill'],
            range: [
              ...(theme === 'dark' ? darkPalettes : palettes).categorical.slice(0, 2),
              TEAM_FILL,
            ],
          },
        },
        order: { field: 'seriesOrder', sort: 'ascending' },
        tooltip: [
          { field: 'displayDay', type: 'nominal', title: 'Day' },
          { field: 'series', type: 'nominal', title: 'Movement' },
          { field: 'count', aggregate: 'sum', type: 'quantitative', title: 'Events', format: ',' },
        ],
      },
    }),
    [theme],
  );
  const count = (value: number | undefined) => value?.toLocaleString() ?? '—';
  return (
    <section className="flex flex-col gap-6" data-testid="usage">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <SettingsHeading
          title="Usage"
          description="How much this workspace moved in and out. Imported history counts as backfill."
        />
        {data && (
          <Select
            aria-label="Usage month"
            value={monthIndex}
            onChange={(e) => setMonthIndex(Number(e.target.value))}
          >
            {data.months.map((m, index) => (
              <option key={m.month} value={index}>
                {monthName(m.month)}
              </option>
            ))}
          </Select>
        )}
      </div>
      <HostingPlan />
      {data && (
        <FactStrip label="Events this month" columns={3}>
          <Fact label="Incoming" value={count(month?.totals.events_in)} />
          <Fact label="Outgoing" value={count(month?.totals.events_out)} />
          <Fact
            label="Backfill"
            value={count(
              (month?.totals.events_in_backfill ?? 0) + (month?.totals.events_out_backfill ?? 0),
            )}
          />
        </FactStrip>
      )}
      {month && (
        <FactStrip label="Included calls" columns={2}>
          <Fact
            label="Thread tone calls"
            value={count(month.tone.calls)}
            note={
              <>
                of {count(month.tone.cap)} included
                <Refunded units={month.tone.refunded} />
              </>
            }
          />
          <Fact
            label="Matching judgments"
            value={count(month.judgment.calls)}
            note={
              <>
                of {count(month.judgment.cap)} included
                <Refunded units={month.judgment.refunded} />
              </>
            }
          />
        </FactStrip>
      )}
      <Chart
        title="Daily data movement"
        definition="Incoming first, outgoing second, then backfill."
        chart={chart}
        rows={rows}
        theme={theme}
        loading={query.isPending}
        {...(query.error ? { error: query.error.message } : {})}
      />
      <FamilyUsage />
      {data && (
        <p className="text-fine text-muted">
          Updated{' '}
          {data.refreshed_at
            ? new Date(data.refreshed_at).toLocaleString('en-GB', {
                dateStyle: 'medium',
                timeStyle: 'short',
              })
            : 'after the first rollup'}
          . Counts refresh twice a day.
        </p>
      )}
    </section>
  );
}
