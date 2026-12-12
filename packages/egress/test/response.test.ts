import { describe, expect, it } from 'vitest';
import { readBytesBounded, readJsonBounded } from '../src/index.js';

describe('bounded JSON responses', () => {
  it('reads fragmented JSON without retaining a separate buffer for every byte', async () => {
    const json = JSON.stringify({ value: 'x'.repeat(40_000) });
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === json.length) controller.close();
        else controller.enqueue(Uint8Array.of(json.charCodeAt(offset++)));
      },
    });
    await expect(readJsonBounded(new Response(body))).resolves.toEqual(JSON.parse(json));
  });

  it('copies small fragments instead of retaining mutable backing stores', async () => {
    const shared = new Uint8Array(1);
    let value = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (value === 128) controller.close();
          else {
            shared[0] = value++;
            controller.enqueue(shared);
          }
        },
      },
      { highWaterMark: 0 },
    );
    const bytes = await readBytesBounded(new Response(body), { maxBytes: 128 });
    expect([...bytes]).toEqual(Array.from({ length: 128 }, (_, i) => i));
  });

  it('does not wait for cancellation of a stalled underlying source', async () => {
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        return new Promise(() => {});
      },
    });
    await expect(readBytesBounded(new Response(body), { timeoutMs: 10 })).rejects.toThrow(
      'timed out',
    );
    expect(body.locked).toBe(false);
  });

  it('cancels an oversized chunked body before parsing, regardless of content-length', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(600));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      readJsonBounded(new Response(body, { headers: { 'content-length': '1' } }), {
        maxBytes: 1000,
      }),
    ).rejects.toThrow('byte limit');
    expect(cancelled).toBe(true);
  });

  it('bounds a stalled body even when the transport ignores abort', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    await expect(readJsonBounded(new Response(body), { timeoutMs: 10 })).rejects.toThrow(
      'timed out',
    );
    expect(cancelled).toBe(true);
  });

  it('honours caller cancellation and removes private parser diagnostics', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      readJsonBounded(new Response('{}'), { signal: controller.signal }),
    ).rejects.toThrow('aborted');
    await expect(readJsonBounded(new Response('PRIVATE-TOKEN'))).rejects.toThrow(
      'Source returned invalid JSON',
    );
    await expect(readJsonBounded(Response.json({ ok: true }))).resolves.toEqual({ ok: true });
  });

  it('drops a leading UTF-8 byte-order mark, as Response.json() does', async () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"a":1}')]);
    await expect(new Response(withBom).json()).resolves.toEqual({ a: 1 });
    await expect(readJsonBounded(new Response(withBom))).resolves.toEqual({ a: 1 });
    await expect(readJsonBounded(new Response('\uFEFF{"a":1}'))).resolves.toEqual({ a: 1 });
  });
});
