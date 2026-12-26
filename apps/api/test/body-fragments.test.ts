import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { readBodyBytes, readJson } from '../src/body.js';
import { ApiError } from '../src/errors.js';

function appWithLimit(limit: number, timeoutMs?: number) {
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json(error.body, error.status);
    throw error;
  });
  app.post('/', async (c) => c.body(new Uint8Array(await readBodyBytes(c, limit, timeoutMs))));
  return app;
}

function request(body: ReadableStream<Uint8Array>) {
  return new Request('http://localhost/', {
    method: 'POST',
    body,
    duplex: 'half',
  } as RequestInit);
}

it('decodes JSON only after joining UTF-8 sequences split across chunks', async () => {
  const name = 'André 🦊';
  const encoded = Buffer.from(JSON.stringify({ name }));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of encoded) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const app = new Hono();
  app.post('/', async (c) => c.json(await readJson(c, encoded.length)));
  const response = await app.fetch(request(stream));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ name });
});

it('reads a full budget of one-byte chunks across buffer growth without retaining chunks', async () => {
  const size = 65_537;
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === size) controller.close();
      else controller.enqueue(Uint8Array.of(offset++ % 251));
    },
  });
  const response = await appWithLimit(size).fetch(request(stream));
  expect(response.status).toBe(200);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(
    Uint8Array.from({ length: size }, (_, i) => i % 251),
  );
});

it('copies only received bytes from small views over large backing buffers', async () => {
  const backing = new Uint8Array(128 * 1024);
  backing[backing.length - 1] = 42;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(backing.subarray(backing.length - 1));
      controller.close();
    },
  });
  const response = await appWithLimit(8).fetch(request(stream));
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(42));
});

it('returns 413 for fragmented overflow without waiting for cancellation', async () => {
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Uint8Array.of(65));
    },
    cancel,
  });
  const response = await appWithLimit(8).fetch(request(stream));
  expect(response.status).toBe(413);
  expect(cancel).toHaveBeenCalledOnce();
}, 1000);

it('returns 413 even when cancellation rejects', async () => {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(9));
    },
    cancel() {
      return Promise.reject(new Error('Transport failed'));
    },
  });
  expect((await appWithLimit(8).fetch(request(stream))).status).toBe(413);
});

it('bounds the whole body read even when chunks continue to arrive', async () => {
  vi.useFakeTimers();
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  const cancel = vi.fn(() => Promise.reject(new Error('Transport closed')));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
    },
    cancel,
  });
  try {
    const pending = appWithLimit(128, 100).fetch(request(stream));
    await vi.advanceTimersByTimeAsync(90);
    if (!source) throw new Error('missing stream controller');
    source.enqueue(Uint8Array.of(1));
    await vi.advanceTimersByTimeAsync(10);
    expect((await pending).status).toBe(408);
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
