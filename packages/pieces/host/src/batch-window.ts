import { tracingEnabled, withSpan } from '@ocmgr/telemetry';

/** Keep the coalescing window separate from the transport work it releases. */
export function scheduleBatchFlush(
  flush: () => Promise<void>,
  reason: 'analytics.batch' | 'amplitude.batch',
): ReturnType<typeof setTimeout> {
  if (!tracingEnabled()) return setTimeout(() => void flush(), 10);
  let ready!: () => void;
  const waiting = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const span = withSpan(
    'pacing.wait',
    'INTERNAL',
    {
      'pacing.reason': reason,
      'pacing.planned_ms': 10,
    },
    () => waiting,
  );
  // Register outside the wait span's context: transport is its sibling, not its child.
  void span.then(flush);
  return setTimeout(ready, 10);
}
