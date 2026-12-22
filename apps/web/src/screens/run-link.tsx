import { useMutation, useQueryClient } from '@tanstack/react-query';

import { api, type Json200, unwrap } from '../api/client.js';
import { useSession } from '../api/session.js';
import { originalRunHref, webHref } from '../lib/href.js';

import { Control } from '../ui/primitives.js';

type WorkflowRun = Json200<'get_workflow_run'>;

const LABELS: Record<string, string> = {
  OpenClaw: 'Open this run in OpenClaw ↗',
  Hermes: 'Open this chat in Hermes ↗',
};

/**
 * The link from a run to the app that ran it. An agent can only report an
 * address, so an owner is asked about each new one before anyone sees a link.
 * Datum returns `link_address` to owners alone, which is what limits the
 * question and the controls to them.
 */
export function RunLink({
  run,
  label = 'Open original run ↗',
  manage = false,
  showLink = true,
}: {
  run: WorkflowRun;
  /** What to call the link when the agent has no wording of its own. */
  label?: string;
  /** Also let an owner reverse the decision. */
  manage?: boolean;
  /** False where the page has its own button for the link. */
  showLink?: boolean;
}) {
  const workspace = useSession().data?.activeWorkspaceId;
  const cache = useQueryClient();
  const reported = run.link_address;
  const runs = ['attention', workspace, 'run'];
  const decide = useMutation({
    mutationFn: async (allowed: boolean) =>
      unwrap(
        await api.POST('/v1/workflow-runs/{id}/link', {
          params: { path: { id: run.id } },
          body: { address: reported?.address ?? '', allowed },
        }),
      ),
    // Show the saved choice even if the refresh below fails.
    onSuccess: async (saved) => {
      // A read that began before the save still holds the old choice.
      await cache.cancelQueries({ queryKey: runs });
      // The run page and the receipt each read the run under this key.
      cache.setQueriesData({ queryKey: [...runs, run.id] }, saved);
    },
    // One decision covers every run from this agent at the address, not only this one.
    onSettled: () => cache.invalidateQueries({ queryKey: runs }),
  });
  const host = reported?.address.replace('https://', '');
  const agent = run.agent ?? 'The agent';
  // The server builds these links from addresses an admin entered or allowed, so
  // any explicit web address is a link; another scheme is only ever text.
  const href = originalRunHref(run.link) ?? webHref(run.link);
  const link = href ? (
    <a
      className="block w-fit text-accent-text"
      target="_blank"
      rel="noopener noreferrer"
      href={href}
    >
      {LABELS[run.agent ?? ''] ?? label}
    </a>
  ) : (
    run.link && <p>{run.link}</p>
  );
  const failed = decide.isError && (
    <span role="alert" className="text-fine text-ink">
      Couldn’t save your choice. Try again.
    </span>
  );
  if (reported?.state === 'undecided')
    return (
      <section
        aria-label="Allow run links"
        className="flex flex-col gap-3 rounded-[7px] border border-rule bg-panel p-3.5"
      >
        <span className="flex flex-col gap-0.5">
          <span className="text-base font-medium text-ink">Link runs to {host}?</span>
          <span className="text-fine text-muted">
            {agent} reported this address. Allow it if it’s your gateway. Your team will then see a
            link on every run from it.
          </span>
        </span>
        <span className="flex gap-2">
          <Control disabled={decide.isPending} onClick={() => decide.mutate(true)}>
            Allow links
          </Control>
          <Control variant="ghost" disabled={decide.isPending} onClick={() => decide.mutate(false)}>
            Don’t allow
          </Control>
        </span>
        {failed}
      </section>
    );
  if (!manage || !reported) return (showLink && link) || null;
  const allowed = reported.state === 'allowed';
  return (
    <div className="flex flex-col gap-1">
      {showLink && link}
      <span className="text-fine text-muted">
        Links to {host} are {allowed ? 'allowed' : 'off'}.{' '}
        <button
          type="button"
          className="text-ink underline"
          disabled={decide.isPending}
          onClick={() => decide.mutate(!allowed)}
        >
          {allowed ? 'Stop linking' : 'Allow links'}
        </button>
      </span>
      {failed}
    </div>
  );
}
