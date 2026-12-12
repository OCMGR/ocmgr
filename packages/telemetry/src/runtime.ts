import {
  constants,
  monitorEventLoopDelay,
  PerformanceObserver,
  performance,
} from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import { observeMetric, recordMetric } from './index.js';
export function startRuntime(): () => void {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let previous = performance.eventLoopUtilization();
  let elu = 0;
  let p50 = 0;
  let p99 = 0;
  const timer = setInterval(() => {
    p50 = delay.percentile(50) / 1e9;
    p99 = delay.percentile(99) / 1e9;
    delay.reset();
    const current = performance.eventLoopUtilization();
    elu = performance.eventLoopUtilization(current, previous).utilization;
    previous = current;
  }, 15_000);
  timer.unref();
  const removers = [
    observeMetric('nodejs.eventloop.delay.p50', () => [{ value: p50 }]),
    observeMetric('nodejs.eventloop.delay.p99', () => [{ value: p99 }]),
    observeMetric('nodejs.eventloop.utilization', () => [{ value: elu }]),
    observeMetric('nodejs.heap.used', () => [{ value: getHeapStatistics().used_heap_size }]),
    observeMetric('nodejs.heap.total', () => [{ value: getHeapStatistics().total_heap_size }]),
  ];
  const kinds: Record<number, string> = {
    [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
    [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
    [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
    [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
  };
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const detail = (entry as unknown as { detail: { kind: number } }).detail;
      recordMetric('nodejs.gc.duration', entry.duration / 1000, {
        'gc.kind': kinds[detail.kind] ?? 'other',
      });
    }
  });
  observer.observe({ entryTypes: ['gc'] });
  return () => {
    clearInterval(timer);
    delay.disable();
    observer.disconnect();
    for (const remove of removers) remove();
  };
}
