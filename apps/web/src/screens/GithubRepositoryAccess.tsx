import { useMutation } from '@tanstack/react-query';
import { api, unwrap } from '../api/client.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';

/** Read the existing discovery contract; never change the installation or import selection. */
export function GithubRepositoryAccess({ connectionId }: { connectionId: string }) {
  const check = useMutation({
    mutationFn: async () => {
      try {
        const result = await unwrap(
          await api.GET('/v1/connections/{id}/discover', {
            headers: { 'X-OCMGR-Evaluation-Intent': 'evaluate' },
            params: { path: { id: connectionId } },
          }),
        );
        if (result.ok === false) throw new Error('Discovery refused');
        return result.targets.filter((target) => target.kind === 'repo');
      } catch {
        throw new Error('Could not check repository access. Verify the connection and try again.');
      }
    },
  });
  return (
    <section aria-label="GitHub repository access" className="flex flex-col items-start gap-3">
      <h3 className="text-title font-semibold text-ink">Repository access</h3>
      <p className="text-fine text-muted">
        Lists repositories visible to this connection after its saved import filters.
      </p>
      <Control disabled={check.isPending} onClick={() => check.mutate()}>
        {check.isPending ? 'Checking…' : 'Check repository access'}
      </Control>
      <ErrorLine>{check.error?.message}</ErrorLine>
      {check.data && (
        <>
          <p role="status" className="text-base">
            {check.data.length === 0
              ? 'No repositories found with the current access and filters.'
              : `${check.data.length} ${check.data.length === 1 ? 'repository' : 'repositories'} found.`}
          </p>
          {check.data.length > 0 && (
            <ul className="flex flex-col gap-2 text-base">
              {check.data.map((repo) => (
                <li key={repo.id}>
                  <span className="font-mono text-fine">{repo.id}</span>
                  {repo.note && <span className="text-muted"> · {repo.note}</span>}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
