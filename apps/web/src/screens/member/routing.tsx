import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, type Member, unwrap } from '../../api/client.js';
import { ROUTING_RULES_KEY } from '../../api/queries/keys.js';
import { useDiscoveredTargets, useMemberDeliveries } from '../../api/queries.js';
import { docsUrl } from '../../lib/docs.js';
import { deliveryLabel, readableRuleName } from '../../lib/messaging.js';
import { uiErrorText } from '../../lib/ui-error-text.js';
import { Confirm } from '../../ui/Confirm.js';
import { Disclosure } from '../../ui/Disclosure.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { useToast } from '../../ui/Toast.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { shortDate } from './contributions.js';
import { textAction } from './parts.js';

export function useMemberRules(memberId: string) {
  return useQuery({
    queryKey: [...ROUTING_RULES_KEY, 'member', memberId],
    queryFn: async ({ signal }) => {
      const read = async (cursor?: string) =>
        unwrap(
          await api.GET('/v1/routing-rules', {
            signal,
            params: { query: { member_id: memberId, limit: 200, ...(cursor ? { cursor } : {}) } },
          }),
        );
      const result = await read();
      let cursor = result.nextCursor;
      while (cursor) {
        const page = await read(cursor);
        result.rules.push(...page.rules);
        cursor = page.rules.length ? page.nextCursor : undefined;
      }
      return result;
    },
  });
}
export function MemberRouting({ memberId }: { memberId: string }) {
  const rules = useMemberRules(memberId);
  const count = rules.data?.rules.length;
  return (
    <div className="flex items-baseline gap-3 text-fine">
      <span className="w-[72px] shrink-0 text-muted">routing</span>
      <span>
        {rules.isError
          ? "Couldn't check"
          : rules.isPending
            ? '—'
            : count
              ? `${count} ${count === 1 ? 'rule' : 'rules'}`
              : 'no rule'}
      </span>
      <Tooltip
        content="Post this person's activity into a Slack or Teams channel or your DMs."
        docsHref={docsUrl('routing', 'create-a-rule')}
      >
        <Link
          to="/settings"
          search={{ section: 'routing', ...(count ? {} : { rule: 'new', member: memberId }) }}
          className={textAction}
        >
          {count ? 'Manage' : 'Add routing rule'}
        </Link>
      </Tooltip>
    </div>
  );
}
export function MemberEnrichment({ member }: { member: Member }) {
  const usage = useQuery({
    queryKey: ['enrichment-usage'],
    queryFn: async ({ signal }) => unwrap(await api.GET('/v1/enrichment/usage', { signal })),
  });
  const [confirm, setConfirm] = useState(false);
  const client = useQueryClient();
  const toast = useToast();
  const configured = usage.data?.providers.filter((p) => p.hasKey) ?? [];
  const provider = configured.find((p) => p.cap > 0 && p.remaining > 0);
  const budgetStatus = configured.some((p) => p.cap > 0) ? 'Monthly cap reached' : 'Off';
  const enrich = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/v1/members/{id}/enrich', {
          params: { path: { id: member.memberId } },
          body: {},
        }),
      ),
    onSuccess: () => {
      setConfirm(false);
      toast({ message: 'Lookup queued' });
      void client.invalidateQueries({ queryKey: ['member'] });
      void client.invalidateQueries({ queryKey: ['enrichment-usage'] });
    },
  });
  const observation = member.enrichment?.[0];
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-3 text-fine">
        <span className="w-[72px] shrink-0 text-muted">enrichment</span>
        <span>
          {observation
            ? `${observation.server} · ${shortDate(observation.observedAt)}`
            : usage.isError
              ? "Couldn't check"
              : usage.isPending
                ? '—'
                : provider
                  ? 'not yet'
                  : configured.length
                    ? budgetStatus
                    : 'none'}
        </span>
        {provider && !observation ? (
          <Tooltip
            content="Sends this person to your provider for a capped lookup."
            docsHref={docsUrl('sources/enrichment')}
          >
            <button type="button" className={textAction} onClick={() => setConfirm(true)}>
              Enrich now
            </button>
          </Tooltip>
        ) : (
          <Tooltip
            content={
              configured.length
                ? 'Manage provider budgets. A monthly cap of zero keeps a provider off; an exhausted cap prevents further lookups this month.'
                : 'Bring your own provider to fill in title and company.'
            }
            docsHref={docsUrl('sources/enrichment')}
          >
            <Link to="/settings" search={{ section: 'enrichment' }} className={textAction}>
              {observation || configured.length ? 'Manage' : 'Set up enrichment'}
            </Link>
          </Tooltip>
        )}
      </div>
      {confirm && (
        <Confirm
          title="Enrich this member?"
          action="Enrich now"
          busy={enrich.isPending}
          onClose={() => setConfirm(false)}
          onConfirm={() => enrich.mutate()}
        >
          Send this person to {provider?.provider} for one lookup?
          <ErrorLine as="span">{enrich.error?.message}</ErrorLine>
        </Confirm>
      )}
    </>
  );
}

function HistoricalTarget({
  delivery,
  open,
}: {
  delivery: import('../../api/client.js').Delivery;
  open: boolean;
}) {
  const discovery = useDiscoveredTargets(
    open && !delivery.destinationName && !delivery.channelName
      ? delivery.postedConnectionId
      : undefined,
  );
  const label = deliveryLabel(delivery, discovery.data);
  const name = readableRuleName(delivery.ruleName);
  return <>{name.endsWith(` → ${label}`) ? name : `${name} → ${label}`}</>;
}

/** The full delivery log remains available without occupying the default rail. */
export function MemberDeliveryHistory({ memberId }: { memberId: string }) {
  const deliveries = useMemberDeliveries(memberId);
  const [open, setOpen] = useState(false);
  return (
    <Disclosure title="Delivery history" className="text-fine" onToggle={setOpen}>
      {deliveries.isPending ? (
        <span>Loading…</span>
      ) : deliveries.isError ? (
        <LoadError what="deliveries" onRetry={() => void deliveries.refetch()} />
      ) : deliveries.data?.deliveries.length === 0 ? (
        <span className="text-muted">No deliveries.</span>
      ) : (
        <ul>
          {deliveries.data?.deliveries.map((d) => (
            <li key={d.id} className="py-1">
              <HistoricalTarget delivery={d} open={open} /> · {d.status}
              {d.postedAt && (
                <>
                  {' · '}
                  <time dateTime={d.postedAt}>
                    {new Date(d.postedAt).toLocaleString('en-GB', {
                      day: 'numeric',
                      month: 'short',
                      year: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                      timeZone: 'UTC',
                    })}
                  </time>
                </>
              )}
              {d.error ? ` · ${uiErrorText(d.error)}` : ''}
            </li>
          ))}
        </ul>
      )}
    </Disclosure>
  );
}
