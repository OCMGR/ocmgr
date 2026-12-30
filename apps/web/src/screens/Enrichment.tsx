import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap, type WorkspaceSettings } from '../api/client.js';
import { useSetWorkspaceSettings, useWorkspaceSettings } from '../api/queries.js';
import { useSessionScope } from '../api/screen-request.js';
import { useSession } from '../api/session.js';
import { docsUrl } from '../lib/docs.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SettingsHeading } from '../ui/SettingsHeading.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

function useEnrichmentUsage() {
  return useQuery({
    queryKey: ['enrichment-usage'],
    queryFn: async () => unwrap(await api.GET('/v1/enrichment/usage')),
    refetchInterval: 60000,
  });
}
export function MemberEnrichment() {
  const usage = useEnrichmentUsage();
  const connected = usage.data?.providers.filter((provider) => provider.hasKey) ?? [];
  return (
    <section className="flex flex-col gap-2 rounded-panel border border-rule p-4">
      <h2 className="text-base font-semibold text-ink">Enrichment</h2>
      {usage.isPending && <p className="text-fine text-muted">Reading provider status…</p>}
      {usage.error && <ErrorLine>Could not read enrichment status.</ErrorLine>}
      {usage.data &&
        (connected.length === 0 ? (
          <p className="text-fine text-muted">No provider connected.</p>
        ) : (
          <ul className="text-fine text-muted">
            {connected.map((provider) => (
              <li key={provider.provider}>
                {provider.provider === 'pdl'
                  ? 'People Data Labs'
                  : provider.provider === 'mcp'
                    ? 'MCP provider'
                    : 'Apollo'}{' '}
                ·{' '}
                {provider.cap === 0
                  ? 'Off — monthly cap is zero'
                  : provider.remaining === 0
                    ? 'Monthly cap reached'
                    : 'Enabled'}
              </li>
            ))}
          </ul>
        ))}
      <a className="text-fine text-accent-text underline" href="/settings?section=enrichment">
        Manage providers and caps
      </a>
    </section>
  );
}
export function Enrichment({ isOwner }: { isOwner: boolean }) {
  const usage = useEnrichmentUsage();
  const settings = useWorkspaceSettings(),
    save = useSetWorkspaceSettings(),
    client = useQueryClient();
  const currentSession = useSessionScope();
  const savedCaps = settings.data?.enrichmentCaps ?? { pdl: 0, apollo: 0, mcp: 0 };
  const form = useEditForm(useSession().data?.activeWorkspaceId ?? '', savedCaps, {
    pending: save.isPending,
  });
  const { values: caps, dirty, change: set, conflicts } = form;
  const [error, setError] = useState<string | null>(null);
  return (
    <section className="flex flex-col gap-5">
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <SettingsHeading
        title="Enrichment"
        description="Manage your providers and monthly usage limits."
      />
      {usage.isPending && <p className="text-base text-muted">Reading usage…</p>}
      {usage.error && <ErrorLine>Could not read enrichment usage.</ErrorLine>}
      {settings.error && <ErrorLine>Could not read the stored caps.</ErrorLine>}
      {usage.data && (
        <div className="flex flex-col rounded-panel border border-rule">
          {usage.data.providers.map((provider) => (
            /* A cap on a provider with no key is a number that does nothing:
               the row stays visible so the provider is discoverable, but reads
               as off, and the cap cannot be typed into until a key is
               connected. */
            <div
              key={provider.provider}
              className="flex flex-wrap items-center gap-4 border-b border-rule px-4 py-3.5 last:border-b-0"
              aria-disabled={!provider.hasKey}
            >
              <div className="flex min-w-0 grow flex-col gap-0.5">
                <span className="text-row font-medium text-ink">
                  {provider.provider === 'pdl'
                    ? 'People Data Labs'
                    : provider.provider === 'mcp'
                      ? 'MCP provider'
                      : 'Apollo'}
                </span>
                <span className="text-fine text-muted">
                  {provider.hasKey ? (
                    'Key stored'
                  ) : (
                    <>
                      No key connected
                      {isOwner && (
                        <>
                          {' '}
                          ·{' '}
                          <a className="text-accent-text" href="/sources/connect/enrichment">
                            Connect one
                          </a>
                        </>
                      )}
                    </>
                  )}
                </span>
              </div>
              <span className="text-cell text-muted">
                {provider.calls.toLocaleString()} reserved calls this month
              </span>
              <label className="flex items-center gap-2 text-cell text-muted">
                Monthly cap
                <TextInput
                  aria-label={`${provider.provider} monthly cap`}
                  type="number"
                  min={0}
                  max={1000000}
                  step={1}
                  disabled={
                    !isOwner || save.isPending || !provider.hasKey || settings.data === undefined
                  }
                  title={provider.hasKey ? undefined : 'Connect a key before setting a cap'}
                  value={caps[provider.provider]}
                  onChange={(e) => set(provider.provider, Number(e.target.value))}
                  className="w-24"
                />
              </label>
            </div>
          ))}
        </div>
      )}
      <p className="text-fine text-muted">
        A cap of 0 keeps a provider off. Set up provider keys through your agent or the{' '}
        <a className="text-accent-text" href={docsUrl('sources/enrichment')}>
          connection guide
        </a>
        .
      </p>
      {!isOwner && <p className="text-fine text-muted">Only a workspace owner can change caps.</p>}
      <EditConflicts
        conflicts={form.conflicts}
        labels={{
          pdl: 'People Data Labs monthly cap',
          apollo: 'Apollo monthly cap',
          mcp: 'MCP provider monthly cap',
        }}
        disabled={save.isPending}
        reset={form.resetConflicts}
      />
      {error && <ErrorLine>{error}</ErrorLine>}
      {isOwner && (
        <Control
          variant="accent"
          className="self-end"
          disabled={
            !dirty ||
            conflicts.length > 0 ||
            // `enrichment_caps` replaces all three, so a draft built on the
            // zeros shown before (or instead of) the stored caps would switch
            // every other provider off.
            settings.data === undefined ||
            save.isPending ||
            Object.values(caps).some((n) => !Number.isInteger(n) || n < 0 || n > 1000000)
          }
          onClick={() => {
            setError(null);
            save.mutate(
              {
                enrichmentCaps: caps,
                expected: { enrichment_caps: savedCaps },
              },
              {
                onSuccess: (updated) => {
                  if (!currentSession()) return;
                  client.setQueryData<WorkspaceSettings>(
                    ['workspace-settings'],
                    (current) => current && { ...current, enrichmentCaps: updated.enrichmentCaps },
                  );
                  form.clearSubmitted();
                  void client.invalidateQueries({ queryKey: ['enrichment-usage'] });
                },
                onError: (e) => setError(e.message),
              },
            );
          }}
        >
          Save caps
        </Control>
      )}
    </section>
  );
}
