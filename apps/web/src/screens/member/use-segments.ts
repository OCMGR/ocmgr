import { useState } from 'react';
import {
  memberSegments,
  type SegmentStatusDef,
  useSegmentMembership,
  useSegments,
  useSetSegmentStatus,
} from '../../api/segments.js';
import { useToast } from '../../ui/Toast.js';

export function useMemberSegments({ value }: { value: unknown }) {
  const segments = memberSegments(value);
  const all = useSegments();
  const membership = useSegmentMembership();
  const toast = useToast();
  const [adding, setAdding] = useState(false);

  const inThem = new Set(segments.map((s) => s.name));
  const candidates = (all.data?.segments ?? []).filter((s) => !inThem.has(s.name));
  const setStatus = useSetSegmentStatus();
  const vocabularyOf = (segmentId: string) =>
    ((all.data?.segments ?? []).find((s) => s.id === segmentId)?.statuses ??
      []) as SegmentStatusDef[];
  return {
    segments,
    membership,
    toast,
    adding,
    setAdding,
    candidates,
    setStatus,
    vocabularyOf,
  };
}
