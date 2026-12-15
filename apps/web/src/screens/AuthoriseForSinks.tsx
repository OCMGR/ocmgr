import { useMutation } from '@tanstack/react-query';
import { api, unwrap } from '../api/client.js';
import { useConnector } from '../api/sources.js';
import { providerHref } from '../lib/redirect.js';
import { SetupGuide } from '../ui/OwnAppSteps.js';
import { Control } from '../ui/primitives.js';
import { message } from './settings/shared.js';

/**
 * Reconnect a HubSpot connection with the write scopes a sink needs.
 *
 * The same flow as `ocmgr connection connect <id> --for sinks`: the
 * `connect_connection` route with `scopes: 'sinks'` returns the provider's
 * authorization link, and the browser goes there. HubSpot sends the owner back
 * to Sources when they approve. Only the browser can finish it, since the
 * owner's own HubSpot sign-in is the approval.
 */
export function AuthoriseForSinks({
  connectionId,
  className,
}: {
  connectionId: string;
  className?: string;
}) {
  const setup = useConnector('piece:hubspot');
  const authorise = useMutation({
    mutationFn: async () => {
      const result = unwrap(
        await api.POST('/v1/connections/{id}/connect', {
          params: { path: { id: connectionId } },
          body: { scopes: 'sinks' },
        }),
      );
      return providerHref(result.human_url, 'connect');
    },
    onSuccess: (href) => window.location.assign(href),
  });
  return (
    <div className={className}>
      {setup.data?.ownApp && (
        <details className="mb-4">
          <summary>HubSpot app setup and destination scopes</summary>
          <SetupGuide setup={setup.data} />
        </details>
      )}
      <Control disabled={authorise.isPending} onClick={() => authorise.mutate()}>
        {authorise.isPending ? 'Opening HubSpot…' : 'Authorise for sinks'}
      </Control>
      {authorise.error && (
        <p role="alert" className="mt-1 text-fine text-ink">
          {message(authorise.error)}
        </p>
      )}
    </div>
  );
}
