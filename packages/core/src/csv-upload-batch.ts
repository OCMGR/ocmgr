export const CSV_UPLOAD_MAX_BATCH_BYTES = 768 * 1024;
export const CSV_UPLOAD_BATCH_TOO_LARGE = 'CSV_UPLOAD_BATCH_TOO_LARGE';

/** A small CSV may expand into many observations. Split only batches explicitly
 * refused for size, preserving the first batch's ID and stable child IDs on retry. */
export async function sendCsvUploadBatch(
  rows: string[][],
  batchId: string,
  send: (rows: string[][], batchId: string) => Promise<void>,
): Promise<void> {
  try {
    await send(rows, batchId);
  } catch (error) {
    const refused =
      error instanceof Error &&
      (('hint' in error && error.hint === CSV_UPLOAD_BATCH_TOO_LARGE) ||
        ('status' in error && error.status === 413));
    if (!refused || rows.length < 2) throw error;
    const middle = Math.ceil(rows.length / 2);
    for (const [part, half] of [rows.slice(0, middle), rows.slice(middle)].entries()) {
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(`${batchId}:split:${part}`),
      );
      const childId = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      await sendCsvUploadBatch(half, childId, send);
    }
  }
}
