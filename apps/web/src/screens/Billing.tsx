/**
 * Settings → Billing, and the banner that appears everywhere when a plan has
 * lapsed (ADR 0018).
 *
 * Both are **absent** rather than disabled when `OCMGR_BILLING=off`, which
 * is what every self-hosted install is: `workspace_stats.billing.mode` says so,
 * and a section that said "billing: not applicable" on a self-hosted instance would
 * be a permanent piece of somebody else's business model on somebody's own
 * screen.
 *
 * There is no card form here and there never will be. Both buttons hand the
 * browser to a Polar-hosted page — a checkout, and the customer portal where
 * the card, the invoices and the cancel button live. The moment this repository
 * renders a card field it is handling card details, and the reason ADR 0018
 * chose a Merchant of Record was to never do that.
 *
 * The two things the screen is careful to say out loud:
 *
 * 1. **What still works.** Somebody arriving here because a write failed wants
 *    to know whether their community is gone. It is not, it never will be, and
 *    the sentence saying so is the first one under a locked status rather than
 *    a footnote.
 * 2. **Whether they can do anything about it.** Only an owner may check out or
 *    open the portal, so a member sees the state and is told who to ask,
 *    instead of a button that answers 403.
 */

import { useState } from 'react';
import { workspaceFetch } from '../api/browser-session.js';
import { BASE_URL } from '../api/client.js';
import { useStats, useUsage, useWorkspaceSettings } from '../api/queries/workspace.js';
import { useScreenScope } from '../api/screen-request.js';
import { activeWorkspace, useSession, useSwitchWorkspace } from '../api/session.js';
import { dayMonthYear } from '../lib/language.js';
import { Fact, FactStrip } from '../ui/Facts.js';
import { FamilyUsage } from '../ui/FamilyUsage.js';
import { Control, Panel } from '../ui/primitives.js';
import { SettingsHeading } from '../ui/SettingsHeading.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { Usage } from './Usage.js';

type BillingState = NonNullable<ReturnType<typeof useStats>['data']>['billing'];

const STATUS_WORDS: Record<string, string> = {
  none: 'No subscription',
  trialing: 'Trial',
  active: 'Active',
  past_due: 'Payment failed',
  canceled: 'Cancelled',
};

/**
 * `POST /v1/billing/{checkout,portal}` and follow the URL it returns.
 *
 * A plain `fetch` rather than the generated client, because these two routes
 * are deliberately not in `/openapi.json`: they are not MCP tools, for the
 * reason `packages/mcp`'s `REST_WITHOUT_TOOL` gives — an agent has no browser
 * and no card. Same origin, so the session cookie goes by itself.
 */
async function billingUrl(what: 'checkout' | 'portal', tier: 'starter' | 'pro'): Promise<string> {
  const response = await workspaceFetch(
    new Request(new URL(`v1/billing/${what}`, BASE_URL), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(what === 'checkout' ? { tier } : {}),
    }),
  );
  const body = (await response.json().catch(() => ({}))) as {
    url?: string;
    error?: { message?: string };
  };
  if (!response.ok || typeof body.url !== 'string') {
    throw new Error(body.error?.message ?? `That did not go through (${response.status}).`);
  }
  /*
   * The one string in this app that becomes a *navigation* rather than an
   * `href`, and the only one that comes from outside the instance: it is
   * whatever Polar put in `url`. `lib/href.ts` makes the same argument about
   * links, and the same allowlist applies with `mailto:` taken out — there is
   * no version of "pay for this" that is a scheme other than https.
   */
  let parsed: URL;
  try {
    parsed = new URL(body.url);
  } catch {
    throw new Error('That did not go through: the payment page could not be reached.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('That did not go through: the payment page could not be reached.');
  }
  return parsed.href;
}

/**
 * The Settings section. Renders nothing at all when billing is off, which is
 * why it is safe for `Settings.tsx` to mount it unconditionally.
 */
export function Billing() {
  const settings = useWorkspaceSettings();
  const stats = useStats();
  const session = useSession();
  const isOwner = activeWorkspace(session.data)?.role === 'owner';
  const toast = useToast();
  const currentScreen = useScreenScope();
  const [tier, setTier] = useState<'starter' | 'pro'>('starter');
  const [busy, setBusy] = useState<'checkout' | 'portal' | null>(null);
  const billing = stats.data?.billing;

  if (billing === undefined || billing.mode === 'off' || settings.isPending) return null;
  if (settings.error && billing.billingWorkspace === undefined)
    return <p role="alert">{settings.error.message}</p>;
  const parent = settings.data?.billingWorkspace ?? billing.billingWorkspace;
  if (parent) return <ChildBilling parent={parent} billing={billing} />;

  const go = (what: 'checkout' | 'portal') => async () => {
    setBusy(what);
    try {
      // A full navigation rather than a new tab: a popup blocker eats the
      // second one on the click of a button that has just awaited a fetch, and
      // a checkout the customer never sees is worse than losing this page —
      // which the success URL brings them straight back to anyway.
      const url = await billingUrl(what, tier);
      if (currentScreen()) globalThis.location.assign(url);
    } catch (err) {
      if (!currentScreen()) return;
      toast({
        message: err instanceof Error ? err.message : 'That did not go through.',
        tone: 'error',
      });
      setBusy(null);
    }
  };

  return (
    <section className="flex flex-col gap-5" data-testid="billing">
      <div className="flex flex-col gap-2">
        <SettingsHeading title="Billing" description="Manage your subscription and invoices." />
        <p className="text-fine text-muted">{planLine(billing)}</p>
      </div>

      {isOwner && (billing.status === 'none' || billing.status === 'canceled') && (
        <label>
          Plan{' '}
          <select
            aria-label="Plan"
            value={tier}
            onChange={(e) => setTier(e.target.value as 'starter' | 'pro')}
          >
            <option value="starter">Starter</option>
            <option value="pro">Pro</option>
          </select>
        </label>
      )}
      <Panel>
        <div className="flex items-center gap-3 border-b border-rule px-4 py-3">
          <span
            className={cxDot(billing.state)}
            aria-hidden="true"
            data-testid="billing-state-dot"
          />
          <span className="flex min-w-0 grow flex-col gap-px">
            <span className="text-cell text-ink" data-testid="billing-status">
              {STATUS_WORDS[billing.status] ?? billing.status}
            </span>
            <span className="text-fine text-muted">{sentence(billing)}</span>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 px-4 py-3">
          {isOwner ? (
            <>
              {billing.status === 'none' ? (
                <Control variant="accent" disabled={busy !== null} onClick={go('checkout')}>
                  {busy === 'checkout' ? 'Opening…' : 'Start the 14-day trial'}
                </Control>
              ) : (
                <Control variant="accent" disabled={busy !== null} onClick={go('portal')}>
                  {busy === 'portal' ? 'Opening…' : 'Manage subscription'}
                </Control>
              )}
              {billing.status !== 'none' && (
                <Control disabled={busy !== null} onClick={go('portal')}>
                  Invoices
                </Control>
              )}
              {billing.status === 'canceled' && (
                <Control disabled={busy !== null} onClick={go('checkout')}>
                  Subscribe again
                </Control>
              )}
            </>
          ) : (
            <p className="text-base text-muted">
              Only an owner of this workspace can change the subscription. Everything on this screen
              is visible to you; the buttons are theirs.
            </p>
          )}
        </div>
      </Panel>

      <p className="text-fine text-muted">
        The card, the invoices and the cancel button are on Polar's own pages — Datum never sees a
        card number. A workspace whose plan lapses becomes read-only after a fortnight: searching,
        reading and exporting keep working, ingest stops, and nothing is ever deleted.
      </p>
      <FamilyUsage />
      <Usage />
    </section>
  );
}

function ChildBilling({
  parent,
  billing,
}: {
  parent: { id: string; name: string };
  billing: BillingState;
}) {
  const session = useSession();
  const settings = useWorkspaceSettings();
  const usage = useUsage();
  const switching = useSwitchWorkspace('billing');
  const member = session.data?.workspaces?.some((workspace) => workspace.id === parent.id);
  const family = usage.data?.family;
  const included = usage.data?.included_events;
  const limit = settings.data?.workspaceLimit;
  const open = (
    <Control disabled={!member || switching.isPending} onClick={() => switching.mutate(parent.id)}>
      Open {parent.name} billing
    </Control>
  );
  return (
    <section className="flex flex-col gap-9" data-testid="billing">
      <SettingsHeading
        title="Billing"
        description={`${activeWorkspace(session.data)?.name ?? 'This workspace'} is billed with ${parent.name}.`}
      />
      <section className="flex flex-col gap-4" aria-label="Shared plan">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex grow flex-col gap-0.5">
            <h3 className="text-base font-semibold text-ink">Plan</h3>
            <p className="text-fine text-muted">
              Owners of {parent.name} change the plan and payment details.
            </p>
          </div>
          {member ? (
            open
          ) : (
            <Tooltip content={`You are not a member of ${parent.name}`} disabledReason>
              {open}
            </Tooltip>
          )}
        </div>
        {switching.error && (
          <p role="alert" className="text-fine text-ink">
            {switching.error.message}
          </p>
        )}
        <FactStrip label="Shared plan facts" columns={3}>
          <Fact
            label="Plan"
            value={billing.tier === 'pro' ? 'Pro' : billing.tier === 'starter' ? 'Starter' : '—'}
          />
          <Fact
            label="Events this month, all workspaces"
            value={family ? (family.eventsIn + family.eventsOut).toLocaleString('en-GB') : '—'}
            note={included == null ? undefined : `of ${included.toLocaleString('en-GB')}`}
          />
          <Fact
            label={limit ? 'Workspaces on this instance' : 'Workspaces on this plan'}
            value={limit?.used ?? family?.workspaces.length ?? '—'}
            note={limit ? `of ${limit.max}` : undefined}
          />
        </FactStrip>
      </section>
      {usage.error && (
        <p role="alert" className="text-fine text-ink">
          {usage.error.message}
        </p>
      )}
      <FamilyUsage />
      <Usage />
    </section>
  );
}

/**
 * The banner in the shell.
 *
 * Only on `grace` and `locked`, and never on a healthy plan: a paying customer
 * should not be reminded that they are paying every time they open the app.
 */
export function BillingBanner() {
  const stats = useStats();
  const billing = stats.data?.billing;
  if (billing === undefined || billing.mode === 'off') return null;
  if (billing.state === 'open') return null;
  return (
    <div
      className="flex items-center gap-3 border-b border-rule bg-wash px-6 py-2"
      data-testid="billing-banner"
      role="status"
    >
      <span className={cxDot(billing.state)} aria-hidden="true" />
      <p className="min-w-0 grow text-fine text-ink">
        {sentence(billing)}{' '}
        {billing.writes
          ? 'Everything still works for now.'
          : 'This workspace is read-only: reading, search and export are unaffected and nothing has been deleted.'}
      </p>
      <a
        href="/settings?section=billing"
        className="pressable shrink-0 rounded-control border border-rule px-2.5 py-[5px] text-fine text-ink hover:bg-panel"
      >
        Billing
      </a>
    </div>
  );
}

function planLine(billing: BillingState): string {
  if (billing.endsAt === null) return 'Starter and Pro: platform subscription plus metered usage';
  const when = dayMonthYear(billing.endsAt);
  if (billing.status === 'trialing') return `Trial ends ${when}`;
  if (billing.status === 'active') return `Renews ${when}`;
  return `Paid up to ${when}`;
}

function sentence(billing: BillingState): string {
  switch (billing.state) {
    case 'open':
      return billing.status === 'trialing'
        ? 'Your card is on file and nothing has been charged yet.'
        : 'Everything is working.';
    case 'grace':
      return billing.status === 'past_due'
        ? 'The last payment did not go through. Update the card to keep writing.'
        : 'The subscription is cancelled and will stop at the end of the paid period.';
    default:
      return billing.status === 'none'
        ? 'This workspace has never subscribed, so it cannot ingest or change anything yet.'
        : 'The subscription ended and the grace period has run out.';
  }
}

/** Green, amber, red — the same three the connection list uses for health. */
function cxDot(state: BillingState['state']): string {
  const tone = state === 'open' ? 'bg-healthy' : state === 'grace' ? 'bg-solid' : 'bg-ink';
  return `inline-block size-[7px] shrink-0 rounded-[2px] ${tone}`;
}
