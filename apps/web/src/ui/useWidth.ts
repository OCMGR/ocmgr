import { useLayoutEffect, useState } from 'react';

/**
 * The width of one box, for a table that drops columns when a panel opens
 * beside it. CSS can hide a cell, but a `colSpan` still counts the column, so
 * a day heading or footer would keep an empty column where each hidden one was.
 *
 * Give the box `contain-inline-size`, so that a long word in the table cannot
 * widen the box it is measured by.
 *
 * Before the first measurement, and in a test, the width is `Infinity`: every
 * column shows.
 */
export function useWidth() {
  const [box, ref] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(Number.POSITIVE_INFINITY);
  useLayoutEffect(() => {
    if (!box) return;
    const measure = () => setWidth(box.clientWidth || Number.POSITIVE_INFINITY);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [box]);
  return [ref, width] as const;
}
