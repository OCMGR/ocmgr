/** Scale the count difference first and round ties away from zero in both directions. */
export function percentChange(current: number, previous: number): number | null {
  if (previous === 0) return null;
  const delta = current - previous;
  const magnitude = Math.round((Math.abs(delta) * 100) / previous);
  return magnitude === 0 ? 0 : Math.sign(delta) * magnitude;
}
