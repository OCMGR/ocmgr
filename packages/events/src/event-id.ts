/**
 * Event ids that sort in the order they were made (UUIDv7).
 *
 * The log's order is `(commit, occurred_at, id)`, and changes made in one
 * transaction often share one `occurred_at`: somebody who enters a segment and
 * leaves it again in the same recompute has two events with the same instant.
 * A random id put those two in either order, so half the time a poller kept a
 * member who had left. A transaction is recorded by one process, so an order
 * kept per process is enough.
 */
const COUNTER_MAX = 0xfff;
let lastMs = 0;
let counter = 0;

export function nextEventId(now: number = Date.now()): string {
  if (now > lastMs) {
    lastMs = now;
    counter = 0;
  } else if (counter < COUNTER_MAX) {
    counter += 1;
  } else {
    // More than 4,096 in a millisecond, or a clock set back: borrow the next one.
    lastMs += 1;
    counter = 0;
  }
  const time = lastMs.toString(16).padStart(12, '0');
  const order = counter.toString(16).padStart(3, '0');
  // The variant and the 62 random bits come from an ordinary random id.
  return `${time.slice(0, 8)}-${time.slice(8)}-7${order}-${crypto.randomUUID().slice(19)}`;
}
