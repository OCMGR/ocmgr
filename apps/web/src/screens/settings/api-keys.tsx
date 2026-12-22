import { useSession } from '../../api/session.js';
import { dayMonthYear } from '../../lib/language.js';
import { Confirm } from '../../ui/Confirm.js';
import { ChevronDown, Control, cx, Panel } from '../../ui/primitives.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { message } from './shared.js';
import { useApiKeySettings } from './use-api-keys.js';

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

export const SCOPE_SETS: {
  label: string;
  scopes: ('read' | 'write' | 'admin' | 'report')[];
  what: string;
}[] = [
  { label: 'Read', scopes: ['read'], what: 'Search members, read the queue, export.' },
  {
    label: 'Read and write',
    scopes: ['read', 'write'],
    what: 'Also decide the queue and merge.',
  },
  { label: 'Admin', scopes: ['admin'], what: 'Also undo a pinned merge, and erase a person.' },
  {
    label: 'Workflow reports only',
    scopes: ['report'],
    what: 'Report progress and member actions on paired runs. No member read access.',
  },
];

const MODE_NAMES = {
  standard: 'Standard',
  masked: 'Masked',
  pseudonymous: 'Pseudonymous',
} as const;

export function ApiKeys({ isOwner }: { isOwner: boolean }) {
  const workflows = useSession().data?.workflows;
  const {
    keys,
    issueKey,
    issuing,
    issueError,
    revoke,
    toast,
    name,
    setName,
    scopeSet,
    setScopeSet,
    mode,
    purpose,
    purposeReady,
    setPurpose,
    minted,
    setMinted,
    creating,
    setCreating,
    revoking,
    setRevoking,
  } = useApiKeySettings({ isOwner });

  if (!isOwner) {
    return (
      <section className="flex flex-col gap-5 border-t border-rule pt-7">
        <h3 className="text-section font-semibold text-ink">API keys</h3>
        <p className="text-base text-muted">
          Only an owner can see or issue this workspace's API keys.
        </p>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-5 border-t border-rule pt-7">
      <SettingsLeaveGuard
        dirty={creating && name !== ''}
        pending={issuing}
        secret={minted !== null}
      />
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-section font-semibold text-ink">API keys</h3>
          <p className="text-base leading-5 text-muted">
            For scripts and agents. New keys are shown only once.
          </p>
        </div>
        <Control
          // One primary on the screen: while the form is open it is Create key.
          {...(creating ? {} : { variant: 'accent' as const })}
          aria-expanded={creating}
          disabled={minted !== null || issuing}
          onClick={() => setCreating(!creating)}
        >
          {creating ? 'Cancel' : 'Create API key'}
          <span className="disclosure">
            <ChevronDown />
          </span>
        </Control>
      </div>

      {minted !== null && (
        <div
          className="flex flex-col gap-2 rounded-panel border border-accent bg-accent-wash px-4 py-3"
          role="status"
        >
          <p className="text-base font-semibold text-ink">
            This is the only time {minted.name} will be shown.
          </p>
          <code className="overflow-x-auto rounded-control border border-rule bg-ground px-3 py-2 font-mono text-fine break-all text-ink">
            {minted.token}
          </code>
          <div className="flex items-center gap-2">
            <Control
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(minted.token);
                  toast({ message: 'Copied.' });
                } catch {
                  toast({
                    message: 'Could not copy. Select the key and copy it manually.',
                    tone: 'error',
                  });
                }
              }}
            >
              Copy
            </Control>
            <Control variant="ghost" onClick={() => setMinted(null)}>
              Done
            </Control>
          </div>
        </div>
      )}

      {creating && (
        <div className="surface-enter flex flex-col gap-4">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (issuing) return;
              const label = name.trim();
              const set = SCOPE_SETS[scopeSet];
              if (label === '' || set === undefined || !purposeReady) return;
              void issueKey({ name: label, scopes: set.scopes, ...(purpose ? { purpose } : {}) });
            }}
          >
            <label className="flex flex-col gap-1">
              <span className="text-fine text-muted">What is it for</span>
              <input
                disabled={issuing}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="zapier push"
                aria-label="What is it for"
                className="w-[280px] rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-fine text-muted">Can</span>
              <select
                disabled={issuing}
                value={scopeSet}
                aria-label="Scopes"
                onChange={(e) => setScopeSet(Number(e.target.value))}
                className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
              >
                {SCOPE_SETS.filter((s) => workflows || !s.scopes.includes('report')).map((s, i) => (
                  <option key={s.label} value={i}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-fine text-muted">Used by</span>
              <select
                disabled={issuing || !purposeReady}
                value={purpose ?? ''}
                aria-label="Used by"
                onChange={(e) => setPurpose(e.target.value === 'agent' ? 'agent' : 'integration')}
                className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
              >
                {purpose === undefined && <option value="">…</option>}
                <option value="agent">Agent</option>
                <option value="integration">Integration</option>
              </select>
            </label>
            <Control
              variant="accent"
              type="submit"
              disabled={issuing || name.trim() === '' || !purposeReady}
            >
              {issuing ? 'Creating…' : 'Create key'}
            </Control>
          </form>
          <p className="text-fine text-muted">
            {SCOPE_SETS[scopeSet]?.what}{' '}
            {purpose === 'agent' ? (
              <>
                Agent keys follow the privacy mode, now{' '}
                <span className="text-ink">{mode ? MODE_NAMES[mode] : '…'}</span>.
              </>
            ) : purpose === 'integration' ? (
              'Integration keys see what their access allows.'
            ) : null}
          </p>
          {issueError && (
            <p className="text-fine text-ink" role="alert">
              {issueError}
            </p>
          )}
        </div>
      )}
      {keys.isPending && <p className="text-base text-muted">Reading API keys…</p>}
      {keys.isError && <p role="alert">Could not read API keys. {message(keys.error)}</p>}
      {revoke.isError && <p role="alert">{message(revoke.error)}</p>}
      <Panel className="overflow-hidden">
        <div className="settings-table-row api-key-row settings-table-head hidden bg-panel text-fine text-muted md:grid">
          <span>Name</span>
          <span>Used by</span>
          <span>Access</span>
          <span>Last used</span>
          <span />
        </div>
        {(keys.data?.keys ?? []).map((k, index, all) => (
          <div
            key={k.id}
            className={cx(
              'settings-table-row api-key-row',
              index < all.length - 1 && 'border-b border-rule',
            )}
          >
            <span className="flex min-w-0 grow flex-col gap-0.5">
              <span className="truncate text-row font-medium text-ink">
                {k.name}
                {k.revokedAt !== null && <span className="text-muted"> · revoked</span>}
              </span>
              <span
                className="truncate font-mono text-fine text-muted"
                title={`${k.prefix}… · ${k.createdBy === null ? 'created at a terminal' : `created by ${k.createdBy}`}`}
              >
                {k.prefix}… ·{' '}
                {k.createdBy === null ? 'created at a terminal' : `created by ${k.createdBy}`}
              </span>
            </span>
            <span className="text-fine">
              <span className="rounded-chip bg-wash px-[7px] py-[2px] text-badge whitespace-nowrap">
                {k.purpose === 'agent' ? 'Agent' : 'Integration'}
              </span>
            </span>
            <span className="truncate text-base text-ink">
              {!k.scopes.length
                ? 'Reports only'
                : k.scopes.includes('admin')
                  ? 'Admin'
                  : k.scopes.includes('write')
                    ? 'Read and write'
                    : 'Read'}
            </span>
            <span className="text-fine text-muted">
              {k.lastUsedAt === null ? 'Never used' : dayMonthYear(k.lastUsedAt)}
            </span>
            {k.revokedAt === null && (
              <Control
                className="justify-self-end"
                disabled={revoke.isPending}
                onClick={() => setRevoking({ id: k.id, name: k.name })}
              >
                Revoke
              </Control>
            )}
          </div>
        ))}
        {keys.data?.keys.length === 0 && (
          <p className="px-4 py-3 text-base text-muted">
            None yet. Nothing needs one until something that is not a person has to read the graph.
          </p>
        )}
      </Panel>
      {revoking !== null && (
        <Confirm
          title={`Revoke ${revoking.name}?`}
          action="Revoke"
          busy={revoke.isPending}
          onClose={() => setRevoking(null)}
          onConfirm={() =>
            revoke.mutate(revoking.id, {
              onSuccess: () => {
                setRevoking(null);
                toast({ message: `${revoking.name} will not work again.` });
              },
              onError: (err) => {
                setRevoking(null);
                toast({ message: message(err) });
              },
            })
          }
        >
          Anything still using this key stops on its next request, and it cannot be un-revoked — the
          secret exists nowhere, so restoring it is issuing a new one and changing whatever was
          using it. The record of who issued it stays.
        </Confirm>
      )}
    </section>
  );
}
