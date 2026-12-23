import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap, type WorkspaceSettings } from '../../api/client.js';
import { useWorkspaceSettings } from '../../api/queries.js';
import { Checkbox } from '../../ui/Checkbox.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control } from '../../ui/primitives.js';
import { Refunded } from '../../ui/Refunded.js';
import { SettingsHeading } from '../../ui/SettingsHeading.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import { useToast } from '../../ui/Toast.js';

export function Matching({ isOwner }: { isOwner: boolean }) {
  const settings = useWorkspaceSettings();
  const usage = useQuery({
    queryKey: ['usage'],
    queryFn: async () => unwrap(await api.GET('/v1/usage')),
  });
  return (
    <section className="flex flex-col gap-7">
      <SettingsHeading
        title="Matching"
        description="Judgment and thread tone are included when enabled by your operator."
      />
      {settings.data ? (
        <>
          <SettingsSection
            title="Judgment and thread tone"
            description="Sends account descriptions and message text to TypeSafe. Datum keeps the tone label, never the message. Judgment only records what it would have decided: it never merges anyone or changes a score."
          >
            <JudgmentControl settings={settings.data} isOwner={isOwner} />
          </SettingsSection>
          <SettingsSection title="Usage">
            {(['judgment', 'tone'] as const).map((purpose) => {
              const row = usage.data?.[purpose];
              const previous = usage.data?.months?.[1]?.[purpose];
              return (
                <p key={purpose} className="text-base text-ink">
                  {purpose === 'tone' ? 'Thread tone' : 'Matching judgments'}:{' '}
                  {row ? (
                    <>
                      {row.calls.toLocaleString()} calls this month
                      <Refunded units={row.refunded} />
                      {previous ? (
                        <>
                          {' '}
                          · {previous.calls.toLocaleString()} last month /{' '}
                          {previous.cap.toLocaleString()}
                          <Refunded units={previous.refunded} />
                        </>
                      ) : null}
                      {row.provider === 'off'
                        ? ' · off'
                        : row.cap === 0
                          ? ' · cap 0: nothing sent'
                          : ''}
                    </>
                  ) : usage.isError ? (
                    'Could not read usage.'
                  ) : (
                    'Reading usage…'
                  )}
                </p>
              );
            })}
            <p className="text-base text-muted">
              {settings.data.toneEvaluatedAt
                ? `Tone evaluation recorded ${new Date(settings.data.toneEvaluatedAt).toLocaleDateString()}`
                : 'Tone: uncalibrated'}
            </p>
          </SettingsSection>
        </>
      ) : settings.isError ? (
        <LoadError what="settings" onRetry={() => void settings.refetch()} />
      ) : (
        <p className="text-base text-muted">Reading settings…</p>
      )}
    </section>
  );
}

function JudgmentControl({ settings, isOwner }: { settings: WorkspaceSettings; isOwner: boolean }) {
  const [enabled, setEnabled] = useState<boolean>();
  const selected = enabled ?? settings.judgmentEnabled;
  const dirty = selected !== settings.judgmentEnabled;
  const client = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: async () =>
      unwrap(await api.PATCH('/v1/settings', { body: { judgment: { enabled: selected } } })),
    onSuccess: async () => {
      setEnabled(undefined);
      // Confirmed like General's Save, not only by the "· off" suffix.
      toast({
        message: selected
          ? 'Saved. Judgment and thread tone are on.'
          : 'Saved. Judgment and thread tone are off.',
      });
      await client.invalidateQueries({ queryKey: ['workspace-settings'] });
      await client.invalidateQueries({ queryKey: ['usage'] });
    },
  });
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (save.isPending) return;
        save.mutate();
      }}
    >
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <div className="flex items-center justify-between gap-4">
        <Checkbox
          label="Allow judgment and thread tone"
          checked={selected}
          disabled={!isOwner || save.isPending}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        {isOwner && (
          <Control type="submit" variant="accent" disabled={!dirty || save.isPending}>
            Save
          </Control>
        )}
      </div>
      {!isOwner && <p className="text-fine text-muted">Only an owner can change this setting.</p>}
      <ErrorLine>{save.isError && 'Could not save judgment settings.'}</ErrorLine>
    </form>
  );
}
