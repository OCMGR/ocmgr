import { useMutation } from '@tanstack/react-query';
import { api, unwrap } from '../api/client.js';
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
  const authorise = useMutation({
    mutationFn: async () => {
      const result = unwrap(
        await api.POST('/v1/connections/{id}/connect', {
          params: { path: { id: connectionId } },
          body: { scopes: 'sinks' },
        }),
      );
      const next = new URL(result.human_url, window.location.origin);
      if (!['https:', 'http:'].includes(next.protocol))
        throw new Error('The authorization link is not a web address.');
      return next.href;
    },
    onSuccess: (href) => window.location.assign(href),
  });
  return (
    <div className={className}>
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
