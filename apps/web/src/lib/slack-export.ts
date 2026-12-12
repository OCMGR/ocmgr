/**
 * Reads a Slack export off the main thread, so an in-limit archive does not freeze
 * the tab: inflating and parsing up to 256 MB of JSON happens in a worker, one
 * batch at a time. Where a worker cannot start (a stale tab whose hashed file is
 * gone after a deploy, or no `Worker` at all) the same code runs here instead.
 */
import {
  type ArchiveSummary,
  type ExportBatch,
  type FromArchiveWorker,
  streamSlackBatches,
  summariseSlackArchive,
  type ToArchiveWorker,
} from './slack-export-parse.js';

export type { ExportBatch } from './slack-export-parse.js';
export type SlackArchive = Omit<ArchiveSummary, 'observedAt'> & {
  /**
   * Reads the ZIP from its File again and yields one batch at a time, so no record
   * is held between uploads and a retry can start over. Holds a File handle, not
   * its bytes. Batch ids are stable across calls.
   */
  batches(): AsyncGenerator<ExportBatch>;
};

class WorkerUnavailable extends Error {}

function startWorker(): Worker | undefined {
  if (typeof Worker === 'undefined') return undefined;
  try {
    return new Worker(new URL('./slack-export.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return undefined;
  }
}

/** A parsing failure comes back as a message, so an error event means the worker itself died. */
function ask(worker: Worker, message: ToArchiveWorker): Promise<FromArchiveWorker> {
  return new Promise((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<FromArchiveWorker>) =>
      event.data.kind === 'failed' ? reject(new Error(event.data.message)) : resolve(event.data);
    worker.onerror = (event) => {
      event.preventDefault();
      reject(new WorkerUnavailable());
    };
    worker.onmessageerror = () => reject(new WorkerUnavailable());
    worker.postMessage(message);
  });
}

async function summarise(file: File): Promise<ArchiveSummary> {
  const worker = startWorker();
  if (!worker) return summariseSlackArchive(file);
  try {
    const reply = await ask(worker, { kind: 'summarise', file });
    if (reply.kind !== 'summary') throw new WorkerUnavailable();
    return reply.summary;
  } catch (error) {
    if (error instanceof WorkerUnavailable) return summariseSlackArchive(file);
    throw error;
  } finally {
    worker.terminate();
  }
}

async function* stream(file: File, observedAt: string): AsyncGenerator<ExportBatch> {
  const worker = startWorker();
  if (!worker) {
    yield* streamSlackBatches(file, observedAt);
    return;
  }
  let sent = false;
  try {
    let reply = await ask(worker, { kind: 'stream', file, observedAt });
    while (reply.kind === 'batch') {
      sent = true;
      yield reply.batch;
      reply = await ask(worker, { kind: 'next' });
    }
  } catch (error) {
    if (!(error instanceof WorkerUnavailable)) throw error;
    // Nothing sent yet, so starting over here repeats nothing. Partway through, a
    // retry of the whole ZIP is already safe: batch ids are stable.
    if (sent) throw new Error('The ZIP stopped being readable partway through.');
    yield* streamSlackBatches(file, observedAt);
  } finally {
    worker.terminate();
  }
}

/** Walks the archive once in a worker, so a bad export is refused when it is chosen. */
export async function readSlackArchive(file: File): Promise<SlackArchive> {
  const { observedAt, ...summary } = await summarise(file);
  return { ...summary, batches: () => stream(file, observedAt) };
}
