import { sweepExportFiles } from './exports.js';

/** Each serving process owns retention for the export files on its filesystem. */
export function startExportSweeper(options: {
  exportDir: string;
  ttlHours: number;
  log: (message: string) => void;
}) {
  let running: Promise<void> | undefined;
  const sweep = () => {
    // A slow filesystem must not accumulate overlapping directory walks.
    running ??= sweepExportFiles(options.exportDir, options.ttlHours)
      .then((removed) => {
        if (removed) options.log(`export: ${removed} expired files removed`);
      })
      .catch(() => options.log('export: retention failed; check export directory permissions'))
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(sweep, 3_600_000);
  timer.unref();
  sweep();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
