import { useMutation } from '@tanstack/react-query';
import type { operations } from '../api/schema.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';

type ImportResult = operations['run_backfill']['responses'][202]['content']['application/json'];

/**
 * A walk pins its courses, chat selection and fixed admin, so a walk in progress
 * refuses to resume across a change to them. Sits above the forms that make those
 * changes because saving one can remount it.
 */
export function CircleRestartPrompt({
  onRestart,
  importing,
}: {
  onRestart: () => Promise<ImportResult>;
  importing: boolean;
}) {
  const restart = useMutation({ mutationFn: onRestart });
  return (
    <div className="flex flex-col items-start gap-2 rounded-control border border-rule p-4">
      <p role="status" className="text-base">
        Circle selection saved. Restart the import to use it: an import in progress cannot resume
        after this change.
      </p>
      <Control
        disabled={importing || restart.isPending}
        onClick={() => {
          if (!restart.isPending) restart.mutate();
        }}
      >
        {restart.isPending ? 'Starting…' : 'Restart import'}
      </Control>
      {restart.data?.status === 'enqueued' && (
        <p role="status">Import queued with the saved settings.</p>
      )}
      {restart.data?.status === 'no_worker' && (
        <ErrorLine>No worker is available. Start a worker, then retry.</ErrorLine>
      )}
      {restart.data?.status === 'dry_run' && (
        <ErrorLine>Import was not started. Retry with dry-run mode off.</ErrorLine>
      )}
      {restart.error && <ErrorLine>Could not restart the import. Try again.</ErrorLine>}
    </div>
  );
}
