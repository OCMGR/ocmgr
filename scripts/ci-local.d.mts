export const TARGETS: readonly string[];
export const EXTRA_TARGETS: readonly string[];
export const RELEASE_TARGETS: readonly string[];
export function contextFor(target: string): string;
export function searchSeeds(now: Date): number;
