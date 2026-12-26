import { darkPalettes, palettes, TEAM_FILL } from '@ocmgr/chart-theme';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useUsage } from '../api/queries/workspace.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { Chart, useChartTheme } from '../ui/Chart.js';
import { Fact, FactStrip } from '../ui/Facts.js';
import { Field, Select, TextInput } from '../ui/Field.js';
import { DoneLine, ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { Refunded } from '../ui/Refunded.js';
import { SettingsHeading } from '../ui/SettingsHeading.js';
import { SettingsSection } from '../ui/SettingsSection.js';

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
  const client = useQueryClient();
  const session = useSession();
  const owner = activeWorkspace(session.data)?.role === 'owner';
  const save = useMutation({
    mutationFn: async (body: { usage_cap_events: number | null; usage_alert_fraction: number }) =>
      unwrap(await api.PATCH('/v1/settings', { body })),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['usage'] });
      await client.invalidateQueries({ queryKey: ['workspace-settings'] });
    },
  });
  const [capDraft, setCapDraft] = useState<string>();
  const [fractionDraft, setFractionDraft] = useState<string>();
  const [monthIndex, setMonthIndex] = useState(0);
  const theme = useChartTheme();
  const data = query.data;
  const month = data?.months[monthIndex];
  const shared = data?.family;
  const holdsPlan = !shared || shared.billingWorkspaceId === session.data?.activeWorkspaceId;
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
          ? 'Backfill (free)'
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
            domain: ['Incoming', 'Outgoing', 'Backfill (free)'],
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
  const count = (value: number | null | undefined, missing = '—') =>
    value === null || value === undefined ? missing : value.toLocaleString();
  return (
    <section className="flex flex-col gap-6" data-testid="usage">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <SettingsHeading
          title="Usage"
          description="Events moved in and out. Backfill, presence and reads are free."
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
      {data && (
        <FactStrip label="Events this month" columns={4}>
          <Fact label="Incoming" value={count(month?.totals.events_in)} />
          <Fact label="Outgoing" value={count(month?.totals.events_out)} />
          <Fact
            label="Backfill"
            value={count(
              (month?.totals.events_in_backfill ?? 0) + (month?.totals.events_out_backfill ?? 0),
            )}
            note="free"
          />
          {data.billing === 'polar' ? (
            <Fact
              label={shared ? 'Estimated plan overage' : 'Estimated overage'}
              value={count(month?.estimated_billable_events, 'Unknown')}
              note={`of ${count(data.included_events, 'plan pending')} included`}
            />
          ) : (
            <Fact label="Billing" value="Off" note="nothing here is charged" />
          )}
        </FactStrip>
      )}
      {(month?.tone || data?.billing === 'polar') && (
        <FactStrip label="Included calls and limits" columns={data?.billing === 'polar' ? 4 : 2}>
          {month?.tone && (
            <>
              {/* These are included, with their caps, never billed. */}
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
            </>
          )}
          {data?.billing === 'polar' && (
            <>
              <Fact label="Overage cap" value={count(data.cap_events, 'None')} />
              <Fact
                label="State"
                value={<span className="first-letter:uppercase">{data.state}</span>}
              />
            </>
          )}
        </FactStrip>
      )}
      <Chart
        title="Daily data movement"
        definition="Incoming first, outgoing second; hatched backfill is free."
        chart={chart}
        rows={rows}
        theme={theme}
        loading={query.isPending}
        {...(query.error ? { error: query.error.message } : {})}
      />
      {data?.billing === 'polar' && owner && holdsPlan && (
        <form
          onChange={() => save.reset()}
          onSubmit={(event) => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            const raw = String(values.get('cap') ?? '').trim();
            save.mutate({
              usage_cap_events: raw === '' ? null : Number(raw),
              usage_alert_fraction: Number(values.get('fraction')),
            });
          }}
        >
          <SettingsSection
            title="Usage limit"
            description="Stop overage at a ceiling. Empty means no cap; zero allows included usage only."
          >
            <div className="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
              <Field label="Monthly overage event cap">
                <TextInput
                  name="cap"
                  type="number"
                  disabled={save.isPending}
                  min="0"
                  max="2147483647"
                  step="1"
                  value={capDraft ?? data.cap_events ?? ''}
                  onChange={(e) => setCapDraft(e.target.value)}
                  placeholder="No cap"
                />
              </Field>
              <Field label="Alert fraction">
                <TextInput
                  name="fraction"
                  type="number"
                  disabled={save.isPending}
                  min={Number.MIN_VALUE}
                  max="1"
                  step="any"
                  required
                  value={fractionDraft ?? data.alert_fraction ?? 0.8}
                  onChange={(e) => setFractionDraft(e.target.value)}
                />
              </Field>
            </div>
            <div className="flex items-center gap-3">
              <Control type="submit" disabled={save.isPending}>
                Save usage limit
              </Control>
              <ErrorLine>{save.error?.message}</ErrorLine>
              <DoneLine>{save.isSuccess && 'Usage limit saved.'}</DoneLine>
            </div>
          </SettingsSection>
        </form>
      )}
      {data && (
        <p className="text-fine text-muted">
          Updated{' '}
          {data.refreshed_at
            ? new Date(data.refreshed_at).toLocaleString('en-GB', {
                dateStyle: 'medium',
                timeStyle: 'short',
              })
            : 'after the first rollup'}
          . Counts refresh twice a day; estimates are not invoices.
        </p>
      )}
    </section>
  );
}
