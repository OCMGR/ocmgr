import { outcomeChart } from '@ocmgr/chart-theme';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { api, type Json200, unwrap } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import { useReports, useSaveReport } from '../api/reports.js';
import { useScreenScope } from '../api/screen-request.js';
import { Chart, useChartTheme } from '../ui/Chart.js';
import { Disclosure } from '../ui/Disclosure.js';
import { Control, textLink } from '../ui/primitives.js';
import { useToast } from '../ui/Toast.js';
import type { Plan } from './outcome-model.js';
import { ReportStar } from './ReportOrganization.js';

type Results = Json200<'get_outcome_report'>;
type Trend = Results['trend'];
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const pct = (rate: number) => `${number.format(rate * 100)}%`;
const pp = (rate: number) => (rate > 0 ? '+' : '') + number.format(rate * 100);
const range = (v: { lower: number; upper: number }) =>
  `${number.format(v.lower * 100)}–${pct(v.upper)}`;

export function OutcomeActions({
  plan,
  result,
  days,
}: {
  plan: Plan;
  result: Results;
  days: number;
}) {
  const reports = useReports();
  const cache = useQueryClient();
  const save = useSaveReport();
  const current = useScreenScope();
  const navigate = useNavigate();
  const write = useCanWrite();
  const toast = useToast();
  const { source } = result.trend;
  const params = { 1: plan.id, 2: result.revision, 3: days };
  const report = reports.data?.reports.find(
    (r) =>
      r.sql === source &&
      r.chart &&
      r.params['1'] === plan.id &&
      r.params['2'] === result.revision &&
      r.params['3'] === days,
  );
  const onError = (error: Error) => toast({ tone: 'error', message: error.message });
  const create = useMutation({
    mutationFn: async (pinned: boolean) => {
      const privatePlan =
        plan.definition.follow ||
        plan.definition.start === 'workflow' ||
        result.definition.follow ||
        result.definition.start === 'workflow';
      const title = privatePlan ? 'Restricted outcome' : plan.name;
      const suffix = ` · v${result.revision} · ${days} days`;
      return unwrap(
        await api.POST('/v1/reports', {
          body: {
            name: title.slice(0, 160 - suffix.length) + suffix,
            sql: source,
            params,
            chart: outcomeChart,
            pinned,
            tags: ['Outcomes'],
            description:
              'Cumulative success by deadline, aligned to the previous period. Dashed line and shading show the candidate forecast and 95% prediction range.',
          },
        }),
      );
    },
    onSuccess: async (saved) => {
      await cache.invalidateQueries({ queryKey: ['reports'] });
      if (!current()) return;
      if (saved.pinned) toast({ message: 'Report pinned to Home.' });
      else void navigate({ to: '/reports', search: { open: saved.id } });
    },
    onError,
  });
  if (reports.isError)
    return <Control onClick={() => void reports.refetch()}>Retry loading reports</Control>;
  if (!reports.data) return null;
  return (
    <>
      {write && report && <ReportStar report={report} />}
      {write && (
        <Control
          disabled={save.isPending || create.isPending}
          onClick={() =>
            report
              ? save.mutate({ id: report.id, pinned: !report.pinned }, { onError })
              : create.mutate(true)
          }
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M14 3l7 7-3 1-4 4-1 4-8-8 4-1 4-4z M9 15l-6 6" />
          </svg>
          {report?.pinned ? 'Unpin from Home' : 'Pin to Home'}
        </Control>
      )}
      {report ? (
        <Link className={textLink} to="/reports" search={{ open: report.id }}>
          Open in Reports →
        </Link>
      ) : (
        write && (
          <Control disabled={create.isPending} onClick={() => create.mutate(false)}>
            Save to Reports
          </Control>
        )
      )}
    </>
  );
}

function Metric({ name, value, note }: { name: string; value: string; note: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-fine font-medium text-muted">{name}</span>
      <div className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
        <strong className="text-hero font-semibold tracking-tight text-ink md:text-[28px] md:leading-9">
          {value}
        </strong>
        <span className="text-fine text-muted">{note}</span>
      </div>
    </div>
  );
}
function Forecast({
  trend,
  pending,
  incomplete,
  independent,
}: {
  trend: Trend;
  pending: number;
  incomplete: number;
  independent: boolean;
}) {
  const last = trend.forecast.at(-1);
  const delta = trend.difference;
  const end =
    trend.end &&
    new Date(trend.end).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    });
  return (
    <aside className="flex min-w-0 flex-col gap-4 border-rule max-xl:border-t max-xl:pt-5 xl:border-l xl:pl-8">
      {last && end ? (
        <>
          <Metric name="Projected final rate" value={range(last)} note={end} />
          <div className="flex flex-col text-fine tabular-nums">
            <div className="flex justify-between border-b border-rule pb-2 text-muted">
              <span>Measured</span>
              <span>95% range for {end}</span>
            </div>
            {trend.forecast.map((v) => (
              <div
                className={
                  v === last
                    ? 'flex items-center gap-2 py-3 font-semibold text-ink'
                    : 'flex items-center gap-2 py-3 text-muted'
                }
                key={v.measured}
              >
                <span className="w-14">{v.measured.toLocaleString()}</span>
                <div className="relative h-1.5 grow rounded-full bg-wash" aria-hidden="true">
                  <div
                    className="absolute h-full min-w-px rounded-full bg-accent"
                    style={{
                      left: `${100 * v.lower}%`,
                      width: `${100 * (v.upper - v.lower)}%`,
                      opacity: v === last ? 1 : 0.45,
                    }}
                  />
                </div>
                <span className="w-24 text-right">{range(v)}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div>
          <h3 className="text-base font-semibold text-ink">Final rate</h3>
          <p className="mt-1 text-base text-muted">
            {!pending
              ? 'No pending results.'
              : !independent
                ? 'Repeated entries can be related. Forecasts require one entry per member.'
                : 'Waiting for enough completed results and up-to-date deadlines.'}
          </p>
        </div>
      )}
      <div className="border-t border-rule pt-3 text-fine text-muted">
        {pending} pending · {incomplete} incomplete
      </div>
      {(delta || last) && (
        <Disclosure
          title={last ? 'How the forecast works' : 'How the comparison works'}
          inset={false}
        >
          <div className="flex flex-col gap-3 pt-2 text-fine text-muted">
            {delta && (
              <p>
                The 95% confidence interval for the difference is {pp(delta.lower)} to{' '}
                {pp(delta.upper)} percentage points.{' '}
                {delta.lower <= 0 && delta.upper >= 0
                  ? 'It includes zero, so the difference is inconclusive.'
                  : 'It excludes zero at this checkpoint.'}{' '}
                Repeated checks can increase false positives. Timing alone cannot establish cause.
              </p>
            )}
            {last && (
              <p>
                The dashed line assumes pending members behave like those already measured. The
                shaded band covers 95% of predicted rates. Earlier estimates use the same cohort
                size. Incomplete entries are excluded.
              </p>
            )}
            <p>
              {delta && 'Newcombe interval for independent proportions. '}
              {last &&
                'Beta-binomial forecast with a Jeffreys prior and a normal approximation above 2,000 pending entries.'}
            </p>
          </div>
        </Disclosure>
      )}
    </aside>
  );
}
export function OutcomeTrend({ result, days }: { result: Results; days: number }) {
  const theme = useChartTheme();
  const { counts: c, trend, definition: d } = result;
  return (
    <section aria-label="Outcome comparison" className="mx-4 mb-4 md:mx-6">
      <div className="grid gap-6 py-5 xl:grid-cols-[minmax(0,1fr)_334px] xl:gap-8 xl:py-7">
        <div className="flex min-w-0 flex-col gap-5">
          <OutcomeMetrics trend={trend} />
          {trend.rows.length ? (
            <Chart
              chart={outcomeChart}
              rows={trend.rows}
              title="Cumulative success by deadline"
              definition=""
              theme={theme}
              hideHeading
            />
          ) : (
            <p className="py-8 text-base text-muted">Waiting for the first completed window.</p>
          )}
        </div>
        <Forecast
          trend={trend}
          pending={c.pending}
          incomplete={c.incomplete}
          independent={d.once && d.start !== 'question'}
        />
      </div>
      <p className="border-t border-rule pt-3 text-fine text-muted">
        Cumulative success by deadline (UTC) · Baseline aligned from the previous {days} days.
        {trend.end && ' Shading shows the 95% forecast range.'}
        {trend.settling > 0 &&
          ` ${trend.settling.toLocaleString()} recent results are left out until sources confirm them, usually within a day.`}
      </p>
    </section>
  );
}

export function OutcomeMetrics({
  trend,
}: {
  trend: NonNullable<Json200<'run_report'>['outcome']>;
}) {
  const { baseline: b, difference: delta } = trend;
  const { candidate: c } = trend;
  const n = c.measured;
  const gap = n && b.measured ? c.met / n - b.met / b.measured : null;
  const significant = delta && (delta.lower > 0 || delta.upper < 0);
  return (
    <div className="grid grid-cols-3 gap-2">
      <Metric name="Candidate" value={n ? pct(c.met / n) : '—'} note={`${c.met} of ${n}`} />
      <Metric
        name="Baseline"
        value={b.measured ? pct(b.met / b.measured) : '—'}
        note={`${b.met} of ${b.measured}`}
      />
      <Metric
        name="Difference"
        value={gap === null ? '—' : `${pp(gap)} pp`}
        note={!delta ? 'No test' : significant ? 'Significant' : 'Not significant'}
      />
    </div>
  );
}
export function PinnedOutcome({ trend }: { trend: NonNullable<Json200<'run_report'>['outcome']> }) {
  const last = trend.forecast.at(-1);
  return (
    <div className="my-3 flex flex-col gap-2">
      <OutcomeMetrics trend={trend} />
      {last && <p className="text-fine text-muted">95% forecast range · {range(last)}</p>}
    </div>
  );
}
