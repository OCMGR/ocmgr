/**
 * `ocmgr billing status` (ADR 0018).
 *
 * The read half of billing, at a terminal. There is deliberately no write half:
 * starting a subscription is a card form in a browser and cancelling one is
 * Polar's customer portal, and a command that could do either would be a
 * command that had to handle a payment method. The two links a person needs are
 * printed instead, which is the same `{human_url, what_to_say}` shape every
 * other vendor step in this repository uses (ADR 0019).
 *
 * It works with `OCMGR_BILLING` unset, which is the case for every
 * self-host install, and says so in one line rather than failing: "billing is
 * off on this instance" is the answer, and it is a true and useful one.
 */
import { BILLING_HINT, billingConfigProblem, billingFromEnv, planAccess } from '@ocmgr/auth';
import { lastPolarEvent, readBillingWorkspace, readPlan } from '@ocmgr/db';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { type GlobalOptions, withOutput } from './shared.js';

export function registerBilling(program: Command): void {
  const billing = program
    .command('billing')
    .description('What this workspace is paying for, and until when (hosted only)');

  billing
    .command('status')
    .description('Plan status, trial or renewal date, and whether writes are gated')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const ws = requireWorkspace(opts.workspace);
        const config = billingFromEnv();
        const problem = billingConfigProblem(process.env);
        const h = openHandles();
        try {
          const { plan, last, billingWorkspace } = await h.db.tenant(ws, async (tx) => ({
            plan: await readPlan(tx),
            last: await lastPolarEvent(tx),
            billingWorkspace: config.mode === 'polar' ? await readBillingWorkspace(tx) : null,
          }));
          const access = planAccess(plan);
          /*
           * The columns are reported whatever the mode, and the *gate* is
           * reported as off when billing is off. That split matters for
           * support: a self-host instance that has somehow acquired a
           * `canceled` row is not gated, and saying "canceled" without saying
           * "and nothing is enforcing it here" would send somebody looking for
           * a problem they do not have.
           */
          out.result({
            workspaceId: ws,
            mode: config.mode,
            ...(config.mode === 'polar' ? { billingWorkspace } : {}),
            ...(problem !== null ? { problem } : {}),
            plan: {
              ...(config.mode === 'polar'
                ? { tier: plan.tier, includedEvents: plan.includedEvents }
                : {}),
              status: plan.status,
              endsAt: plan.endsAt?.toISOString() ?? null,
              customerId: plan.customerId,
              subscriptionId: plan.subscriptionId,
            },
            gate:
              config.mode === 'off'
                ? { enforced: false, writes: true, state: 'open' }
                : {
                    enforced: true,
                    writes: access.writes,
                    state: access.state,
                    writesStopAt: access.writesStopAt?.toISOString() ?? null,
                  },
            lastPolarEvent:
              last === undefined
                ? null
                : { type: last.type, receivedAt: last.receivedAt.toISOString() },
          });
          if (config.mode === 'off') {
            out.note(
              'billing: off on this instance. Nothing gates any write, and there is nothing to pay.',
            );
            return;
          }
          if (access.message !== null) out.note(access.message);
          out.note(BILLING_HINT);
        } finally {
          await h.close();
        }
      }),
    );
}
