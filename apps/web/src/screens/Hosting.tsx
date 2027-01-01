/**
 * The hosted subscription, as the app shows it: a banner when something is owed
 * or has ended, and one panel above Usage with the way to pay.
 *
 * Both are absent on a self-hosted instance. There is no price, card form or
 * invoice here: the control plane owns the subscription, and `manageUrl` is the
 * page it named for a person to pay on.
 */
import { Link } from '@tanstack/react-router';
import { useStats } from '../api/queries/workspace.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { dayMonthYear } from '../lib/language.js';
import { manageHref } from '../lib/redirect.js';
import { LoadError } from '../ui/LoadError.js';
import { cx, Panel } from '../ui/primitives.js';

type HostingState = NonNullable<ReturnType<typeof useStats>['data']>['hosting'];

const STATUS_WORDS = {
  active: 'Active',
  past_due: 'Payment failed',
  canceled: 'Cancelled',
} as const;

const action =
  'pressable shrink-0 rounded-control border border-rule px-2.5 py-[5px] text-fine text-ink hover:bg-panel';

/** One line for the banner: what happened, and what to do about it. */
function notice({ status, state, readOnlyAt }: HostingState, owner: boolean): string {
  const [reason, fix] =
    status === 'past_due'
      ? ['The last payment failed.', 'update the payment method']
      : ['The subscription has ended.', 'renew'];
  const ask = owner ? `${fix.charAt(0).toUpperCase()}${fix.slice(1)}` : `Ask an owner to ${fix}`;
  if (state === 'read_only') return `${reason} ${ask} to make changes again.`;
  const by = readOnlyAt === null ? '' : ` before ${dayMonthYear(readOnlyAt)}`;
  return `${reason} ${ask}${by} to keep using Datum.`;
}

/** What works now, and what stops. Under the status, so it does not repeat it. */
function details({ state, message, readOnlyAt, endsAt }: HostingState): string {
  if (state === 'open')
    // Missing when this page outlives a rollback to a version without the field.
    return `${endsAt ? `Ends on ${dayMonthYear(endsAt)}. ` : ''}Payment details and invoices are on the billing page.`;
  if (state === 'read_only')
    return `${message} You can still read, search and export, but not make changes.`;
  return readOnlyAt === null
    ? 'Everything still works.'
    : `Everything works until ${dayMonthYear(readOnlyAt)}. After that, you can read, search and export, but not make changes.`;
}

function ManageBilling({ hosting }: { hosting: HostingState }) {
  const session = useSession();
  const href = manageHref(hosting.manageUrl);
  if (!href) return null;
  if (activeWorkspace(session.data)?.role !== 'owner')
    return <span className="shrink-0 text-fine text-muted">Ask an owner to manage billing.</span>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={action}>
      Manage billing ↗
    </a>
  );
}

/** Settings → Usage, above the counts. Nothing until the control plane has sent a state. */
export function HostingPlan() {
  const stats = useStats();
  const hosting = stats.data?.hosting;
  if (stats.isError && hosting?.hosted !== false)
    return (
      <LoadError
        what={hosting?.hosted ? 'subscription status' : 'instance status'}
        onRetry={() => void stats.refetch()}
      />
    );
  if (!hosting?.hosted || hosting.status === null) return null;
  return (
    <Panel>
      <div className="flex flex-wrap items-center gap-3 px-4 py-3" data-testid="hosting-plan">
        <span className="flex min-w-0 flex-1 basis-60 items-center gap-3">
          <Dot state={hosting.state} />
          <span className="flex min-w-0 flex-col gap-px">
            <span className="text-cell text-ink">Subscription: {STATUS_WORDS[hosting.status]}</span>
            <span className="text-fine text-muted">{details(hosting)}</span>
          </span>
        </span>
        <ManageBilling hosting={hosting} />
      </div>
    </Panel>
  );
}

/** Never on a healthy subscription: a paying customer is not reminded of it on every screen. */
export function HostingBanner() {
  const hosting = useStats().data?.hosting;
  const owner = activeWorkspace(useSession().data)?.role === 'owner';
  if (!hosting?.hosted || hosting.state === 'open') return null;
  return (
    <div
      className="flex items-center gap-3 border-b border-rule bg-wash px-6 py-2"
      data-testid="hosting-banner"
      role="status"
    >
      <Dot state={hosting.state} />
      <p className="min-w-0 grow text-fine text-ink">{notice(hosting, owner)}</p>
      <Link to="/settings" search={{ section: 'usage' }} className={action}>
        See subscription
      </Link>
    </div>
  );
}

function Dot({ state }: { state: HostingState['state'] }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-block size-[7px] shrink-0 rounded-[2px]',
        state === 'open' ? 'bg-healthy' : state === 'grace' ? 'bg-solid' : 'bg-ink',
      )}
    />
  );
}
