import type { Readable, Writable } from 'node:stream';

/** Refuse the length before allocating or parsing a child-controlled payload. */
export function readFrames(
  stream: Readable,
  cap: number,
  receive: (message: unknown) => void,
  invalid: () => void,
): void {
  const header = Buffer.alloc(4);
  let headerBytes = 0;
  let payload: Buffer | undefined;
  let payloadBytes = 0;
  let failed = false;
  const fail = () => {
    if (failed) return;
    failed = true;
    invalid();
  };
  stream.on('data', (chunk: Buffer) => {
    if (failed) return;
    let offset = 0;
    while (offset < chunk.length && !failed) {
      if (!payload) {
        const n = Math.min(4 - headerBytes, chunk.length - offset);
        chunk.copy(header, headerBytes, offset, offset + n);
        headerBytes += n;
        offset += n;
        if (headerBytes < 4) continue;
        const size = header.readUInt32BE();
        if (size === 0 || size > cap) return fail();
        payload = Buffer.alloc(size);
      }
      const n = Math.min(payload.length - payloadBytes, chunk.length - offset);
      chunk.copy(payload, payloadBytes, offset, offset + n);
      payloadBytes += n;
      offset += n;
      if (payloadBytes === payload.length) {
        let message: unknown;
        try {
          message = JSON.parse(payload.toString('utf8'));
        } catch {
          return fail();
        }
        payload = undefined;
        payloadBytes = 0;
        headerBytes = 0;
        receive(message);
      }
    }
  });
  stream.on('end', () => {
    if (headerBytes || payload) fail();
  });
  stream.on('error', fail);
}

export function writeFrame(stream: Writable, message: unknown): void {
  const payload = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  stream.write(Buffer.concat([header, payload]));
}
