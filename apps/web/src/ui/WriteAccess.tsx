import type { ReactNode } from 'react';
import { useCanWrite } from '../api/permissions.js';

/** Shared gate for workspace mutations; reading, filtering and agent connection stay available. */
export function WriteAccess({ children }: { children: ReactNode }) {
  return useCanWrite() ? children : null;
}
