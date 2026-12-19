import type { ChartPalette, ChartTheme } from '@ocmgr/chart-theme';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, api, type Json200, unwrap } from './client.js';
import { withReportRenderer } from './report-render-queue.js';
import { useSessionScope } from './screen-request.js';
export type Report = Json200<'get_report'>;
export type ReportRun = Json200<'run_report'>;
export type ReportParams = Report['params'];
export function useReports() {
  return useQuery({
    queryKey: ['reports'],
    queryFn: async () => unwrap(await api.GET('/v1/reports', {})),
    staleTime: 30000,
  });
}
/** The server's two chart slots were both in use: retry, do not report a failure. */
export function isRendererBusy(error: unknown): boolean {
  return error instanceof ApiError && error.status === 429;
}
/** Retries after a busy refusal, and the wait before each: 1s, 2s, 4s, 8s, 8s. */
const RENDERER_RETRIES = 5;
export const rendererRetryDelay = (failures: number) => Math.min(1000 * 2 ** failures, 8000);
/**
 * A chart render outside a query — a PNG export — asked again while the
 * renderer is busy, as `useReportRun` does through TanStack's retry. Each
 * attempt queues for a client slot afresh, so the wait does not hold one.
 */
export async function retryWhileRendererBusy<T>(
  attempt: () => Promise<T>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<T> {
  for (let failures = 0; ; failures++) {
    try {
      return await attempt();
    } catch (error) {
      if (!isRendererBusy(error) || failures >= RENDERER_RETRIES) throw error;
      await wait(rendererRetryDelay(failures));
    }
  }
}
export function useReportRun(
  id: string,
  params: ReportParams,
  rendering: {
    format: 'json' | 'svg';
    theme: ChartTheme;
    palette: ChartPalette;
    compact?: boolean;
  },
) {
  return useQuery({
    queryKey: ['report-run', id, params, rendering],
    queryFn: async ({ signal }) => {
      const run = async () =>
        unwrap(
          await api.POST('/v1/reports/{id}/run', {
            params: { path: { id } },
            body: { params, ...rendering },
            signal,
          }),
        );
      return rendering.format === 'svg' ? withReportRenderer(run, signal) : run();
    },
    // The server has two render slots per instance, shared by every viewer; a
    // busy refusal is a 429 worth asking again, not a broken report.
    retry: (failures, error) => isRendererBusy(error) && failures < RENDERER_RETRIES,
    retryDelay: rendererRetryDelay,
    refetchOnWindowFocus: false,
    staleTime: 30000,
  });
}
export function useSaveReport() {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      id: string;
      name?: string;
      description?: string | null;
      params?: ReportParams;
      pinned?: boolean;
      starred?: boolean;
    }) => {
      const { id, ...body } = input;
      return unwrap(await api.PATCH('/v1/reports/{id}', { params: { path: { id } }, body }));
    },
    onSuccess: async (_, input) => {
      await cache.invalidateQueries({ queryKey: ['reports'] });
      if (input.starred === undefined)
        await cache.invalidateQueries({ queryKey: ['report-run', input.id] });
    },
  });
}
export function useDeleteReport() {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) =>
      unwrap(await api.POST('/v1/reports/{id}/delete', { params: { path: { id } }, body: {} })),
    onSuccess: async () => {
      await cache.invalidateQueries({ queryKey: ['reports'] });
      cache.removeQueries({ queryKey: ['report-run'] });
    },
  });
}
export async function exportReport(
  id: string,
  params: ReportParams,
  format: 'png' | 'csv',
  theme: 'light' | 'dark',
  palette: 'categorical' | 'sequential' | 'diverging',
  currentSession: () => boolean,
) {
  const run = async () => {
    if (!currentSession()) return;
    return unwrap(
      await api.POST('/v1/reports/{id}/run', {
        params: { path: { id } },
        body: { params, format, theme, palette },
      }),
    );
  };
  const result =
    format === 'png' ? await retryWhileRendererBusy(() => withReportRenderer(run)) : await run();
  if (!result || !currentSession()) return;
  const data = result.data ?? '';
  const blob =
    format === 'png'
      ? new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'image/png' })
      : new Blob([data], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${result.report.name.replace(/[^a-z0-9-]/gi, '-')}.${format}`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function useRestoreDefaults() {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async () => unwrap(await api.POST('/v1/reports/restore-defaults', { body: {} })),
    onSuccess: async () => {
      await cache.invalidateQueries({ queryKey: ['reports'] });
    },
  });
}

const sameTag = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();
/**
 * The tags to save after an edit that started from an older copy: the report's
 * tags now, minus what the person removed, plus what they added. Another
 * person's or an agent's tag added meanwhile is kept rather than overwritten.
 */
export function mergeTagEdit(current: string[], add: string[], remove: string[]) {
  const kept = current.filter((tag) => !remove.some(sameTag(tag)));
  return [...kept, ...add.filter((tag) => !kept.some(sameTag(tag)))];
}

// The existing PATCH takes the workspace lock. Serialize additions, stop at the
// first failure, and refresh once even when only part of a selection succeeded.
// Finish a submitted batch across navigation, but never send a write in a new session.
// Only the change is sent: additions append on the server, and a removal reads
// the report first, so a tag somebody else added since the editor opened stays.
export function useReportTags() {
  const cache = useQueryClient();
  const current = useSessionScope();
  return useMutation({
    mutationFn: async ({
      ids,
      add,
      remove = [],
    }: {
      ids: string[];
      add: string[];
      remove?: string[];
    }) => {
      for (const [i, id] of ids.entries()) {
        if (!current()) return;
        try {
          if (remove.length) {
            const report = unwrap(await api.GET('/v1/reports/{id}', { params: { path: { id } } }));
            if (!current()) return;
            unwrap(
              await api.PATCH('/v1/reports/{id}', {
                params: { path: { id } },
                body: { tags: mergeTagEdit(report.tags ?? [], add, remove) },
              }),
            );
          } else if (add.length)
            unwrap(
              await api.PATCH('/v1/reports/{id}', {
                params: { path: { id } },
                body: { add_tags: add },
              }),
            );
        } catch (error) {
          if (!i) throw error;
          throw new Error(
            `Updated ${i} of ${ids.length} reports. ${error instanceof Error ? error.message : 'Please retry.'}`,
          );
        }
      }
    },
    onSettled: async () => {
      if (current()) await cache.invalidateQueries({ queryKey: ['reports'] });
    },
  });
}
