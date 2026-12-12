const PREFIX = 'ocmgr.review.pendingReason.';
export function reviewDraftKey(userId?: string, workspaceId?: string) {
  return userId && workspaceId ? PREFIX + JSON.stringify([userId, workspaceId]) : undefined;
}

export function clearReviewDrafts() {
  try {
    const storage = globalThis.sessionStorage;
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i);
      if (key?.startsWith(PREFIX)) storage.removeItem(key);
    }
  } catch {
    // The browser may deny access to session storage.
  }
}

export function readPendingReason(key: string | undefined): string | undefined {
  try {
    if (!key) return undefined;
    const raw = globalThis.sessionStorage?.getItem(key);
    return raw === null || raw === undefined || raw.trim() === '' ? undefined : raw;
  } catch {
    return undefined;
  }
}
export function writePendingReason(key: string | undefined, reason: string | undefined) {
  try {
    if (!key) return;
    if (reason === undefined) globalThis.sessionStorage?.removeItem(key);
    else globalThis.sessionStorage?.setItem(key, reason);
  } catch {
    // Storage refused (a private window): the reason still holds for this visit.
  }
}
