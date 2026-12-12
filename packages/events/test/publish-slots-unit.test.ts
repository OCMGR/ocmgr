import { afterEach, expect, it } from 'vitest';
import {
  acquirePublicationSlots,
  PUBLICATION_CHUNK,
  PUBLICATION_SLOTS,
  publicationSlotState,
  releasePublicationSlots,
} from '../src/publish.js';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
  expect(publicationSlotState()).toEqual({ held: 0, waiting: 0 });
});

it('grants three concurrent full chunks on the slots whole, in order, with nothing held while waiting', async () => {
  expect(PUBLICATION_SLOTS).toBe(2 * PUBLICATION_CHUNK);
  const granted: string[] = [];
  const chunk = (name: string) =>
    acquirePublicationSlots(PUBLICATION_CHUNK).then(() => {
      granted.push(name);
    });
  const a = chunk('a');
  const b = chunk('b');
  const c = chunk('c');
  await a;
  await b;
  await tick();
  // a and b hold every slot; c waits holding none.
  expect(granted).toEqual(['a', 'b']);
  expect(publicationSlotState()).toEqual({ held: PUBLICATION_SLOTS, waiting: 1 });

  releasePublicationSlots(PUBLICATION_CHUNK);
  await c;
  expect(granted).toEqual(['a', 'b', 'c']);
  expect(publicationSlotState()).toEqual({ held: PUBLICATION_SLOTS, waiting: 0 });

  releasePublicationSlots(PUBLICATION_CHUNK);
  releasePublicationSlots(PUBLICATION_CHUNK);
});

it('keeps FIFO order: a later small request does not overtake a waiting larger one', async () => {
  await acquirePublicationSlots(PUBLICATION_SLOTS - 2);
  const order: string[] = [];
  const big = acquirePublicationSlots(4).then(() => order.push('big'));
  const small = acquirePublicationSlots(1).then(() => order.push('small'));
  await tick();
  // Two slots are free, but the head (4) does not fit, so the 1-slot request waits behind it.
  expect(order).toEqual([]);
  expect(publicationSlotState()).toEqual({ held: PUBLICATION_SLOTS - 2, waiting: 2 });
  releasePublicationSlots(PUBLICATION_SLOTS - 2);
  await big;
  await small;
  expect(order).toEqual(['big', 'small']);
  releasePublicationSlots(4);
  releasePublicationSlots(1);
});

it('refuses impossible requests and over-release', async () => {
  await expect(acquirePublicationSlots(0)).rejects.toThrow();
  await expect(acquirePublicationSlots(PUBLICATION_SLOTS + 1)).rejects.toThrow();
  expect(() => releasePublicationSlots(1)).toThrow();
});

it.each([true, false])('traces a queued publication slot request (enabled=%s)', async (enabled) => {
  const { memorySpans } = await import('../../telemetry/test/spans.js');
  const spans = memorySpans();
  if (!enabled) await spans.shutdown();
  try {
    await acquirePublicationSlots(PUBLICATION_SLOTS);
    const waiting = acquirePublicationSlots(2);
    releasePublicationSlots(PUBLICATION_SLOTS);
    await waiting;
    releasePublicationSlots(2);
    const collected = await spans.collect();
    expect(collected.map((s) => ({ name: s.name, attributes: s.attributes }))).toEqual(
      enabled
        ? [
            {
              name: 'events.gate.wait',
              attributes: {
                'gate.kind': 'publication',
                'gate.size': PUBLICATION_SLOTS,
                'gate.queue_position': 1,
                'event.count': 2,
              },
            },
          ]
        : [],
    );
  } finally {
    if (enabled) await spans.shutdown();
  }
});
