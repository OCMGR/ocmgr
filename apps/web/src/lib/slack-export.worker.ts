import { archiveWorkerHost, type ToArchiveWorker } from './slack-export-parse.js';

const handle = archiveWorkerHost((message) => self.postMessage(message));
self.onmessage = (event: MessageEvent<ToArchiveWorker>) => void handle(event.data);
