import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query';

import { api, type Json200, unwrap } from '../api/client.js';
import { useSession } from '../api/session.js';
import { originalRunHref, webHref } from '../lib/href.js';
import { ErrorLine } from '../ui/FormMessage.js';

import { Control, cx, textLink } from '../ui/primitives.js';

type WorkflowRun = Json200<'get_workflow_run'>;
type Addresses = Json200<'list_run_link_addresses'>;

/** Runs and the stored decisions about their links, so one refresh reaches both. */
export const runsKey = (workspace: string | null | undefined) => ['attention', workspace, 'run'];

/**
 * Show a saved decision everywhere it applies, even if the refresh after it
 * fails: the server decides by agent and address, not by run. A withdrawn link
 * goes at once. A newly allowed one needs the server, which builds it.
 */
export async function applyLinkDecision(
  cache: QueryClient,
  workspace: string | null | undefined,
  saved: { agent: string | null | undefined; address: string; allowed: boolean },
) {
  const runs = runsKey(workspace);
  // A read that began before the save still holds the old choice.
  await cache.cancelQueries({ queryKey: runs });
  const { agent, address, allowed } = saved;
  cache.setQueriesData<WorkflowRun | Addresses>({ queryKey: runs }, (old) => {
    if (!old) return old;
    if ('addresses' in old)
      return {
        addresses: old.addresses.map((row) =>
          row.agent === agent && row.address === address ? { ...row, allowed } : row,
        ),
      };
    if (old.agent !== agent || old.link_address?.address !== address) return old;
    return {
      ...old,
      link: allowed ? old.link : null,
      link_address: { address, state: allowed ? 'allowed' : 'declined' },
    };
  });
}

/** An owner's decision on the address a run reported. */
export function useLinkDecision(run: WorkflowRun | undefined) {
  const workspace = useSession().data?.activeWorkspaceId;
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (allowed: boolean) => {
      if (!run?.link_address) throw new Error('This run reported no address.');
      const { address } = run.link_address;
      const saved = await api.POST('/v1/workflow-runs/{id}/link', {
        params: { path: { id: run.id } },
        body: { address, allowed },
      });
      return { address, allowed, run: unwrap(saved) };
    },
    onSuccess: async ({ address, allowed, run: saved }) => {
      await applyLinkDecision(cache, workspace, { agent: saved.agent, address, allowed });
      cache.setQueryData([...runsKey(workspace), saved.id], saved);
    },
    onSettled: () => cache.invalidateQueries({ queryKey: runsKey(workspace) }),
  });
}

/** `RunLinkView` with its own decision, for a page that shows it once. */
export function RunLink(props: Omit<Parameters<typeof RunLinkView>[0], 'decide'>) {
  return <RunLinkView {...props} decide={useLinkDecision(props.run)} />;
}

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
export function RunLinkView({
  run,
  decide,
  label = 'Open original run ↗',
  manage = false,
  showLink = true,
}: {
  run: WorkflowRun;
  decide: ReturnType<typeof useLinkDecision>;
  /** What to call the link when the agent has no wording of its own. */
  label?: string;
  /** Also let an owner reverse the decision. */
  manage?: boolean;
  /** False where the page has its own button for the link. */
  showLink?: boolean;
}) {
  const reported = run.link_address;
  const host = reported?.address.replace('https://', '');
  const agent = run.agent ?? 'The agent';
  // The server builds these links from addresses an admin entered or allowed, so
  // any explicit web address is a link; another scheme is only ever text.
  const href = originalRunHref(run.link) ?? webHref(run.link);
  const link = href ? (
    <a
      className={cx(textLink, 'block w-fit')}
      target="_blank"
      rel="noopener noreferrer"
      href={href}
    >
      {LABELS[run.agent ?? ''] ?? label}
    </a>
  ) : (
    run.link && <p className="text-muted">{run.link}</p>
  );
  const failed = decide.isError && (
    <ErrorLine as="span">Couldn’t save your choice. Try again.</ErrorLine>
  );
  if (reported?.state === 'undecided')
    return (
      <section
        aria-label="Allow run links"
        className="flex flex-col gap-3 self-stretch rounded-[7px] border border-rule bg-panel p-3.5"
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
