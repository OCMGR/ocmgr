import { useMutation } from '@tanstack/react-query';
import { workspaceFetch } from '../browser-session.js';
import { ApiError } from '../client.js';
import { useSessionScope } from '../screen-request.js';

/** Fetched rather than followed, so a refusal is shown on this page. */
export function useMemberExport() {
  const currentSession = useSessionScope();
  return useMutation({
    mutationFn: async (href: string): Promise<void> => {
      const response = await workspaceFetch(new Request(href, { credentials: 'same-origin' }));
      if (response.headers.get('content-type')?.includes('application/json')) {
        const result = (await response.json()) as {
          error?: { code: string; message: string; hint?: string };
        };
        if (!currentSession()) return;
        if (result.error)
          throw new ApiError(
            response.status,
            result.error.code,
            result.error.message,
            result.error.hint,
          );
        throw new Error('The export did not return a CSV.');
      }
      if (!response.ok) throw new Error('The export could not be downloaded. Try again.');
      const blob = await response.blob();
      if (!currentSession()) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'members.csv';
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      const revoke = URL.revokeObjectURL.bind(URL);
      setTimeout(() => revoke(url), 1000);
    },
  });
}
