import { Callout } from '../../ui/Callout.js';
import { EditConflicts } from '../../ui/EditConflicts.js';
import { Field, Textarea, TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control } from '../../ui/primitives.js';
import { SettingsHeading } from '../../ui/SettingsHeading.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import { WorkspaceLogo } from './logo.js';
import { message } from './shared.js';
import { MAX_REPLY_SLA_HOURS, useTeamSettings } from './use-team.js';

const HOURS_ERROR = `The reply window is a whole number of hours, from 1 to ${MAX_REPLY_SLA_HOURS.toLocaleString('en')} (a year).`;

/**
 * Your own domains, and the reply window.
 *
 * This is the setting that decides what every other number on every other
 * screen means. "18,402 people" is the community *without* the workspace's own
 * staff in it, and a workspace that has never set a domain is counting its
 * founders as members — so the panel says so out loud when the list is empty
 * rather than sitting there looking configured.
 *
 * The list is replaced, not appended to, which is why the editor is a textarea
 * of the whole thing rather than an "add domain" box: a setter that can only
 * add is one where removing a domain means finding the CLI.
 */
export function Team({ isOwner }: { isOwner: boolean }) {
  const {
    settings,
    save,
    toast,
    form,
    domainField,
    hoursField,
    reset,
    onStored,
    failure,
    setFailure,
    current,
    domains,
    dirty,
  } = useTeamSettings();

  return (
    <section className="flex flex-col gap-7">
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <SettingsHeading
        title="Workspace"
        description="Set your logo, define your team and choose how you measure community activity."
      />
      {settings.isPending && <p className="text-base text-muted">Reading…</p>}
      {settings.isError && (
        <LoadError
          what="workspace settings"
          reason={message(settings.error)}
          onRetry={() => void settings.refetch()}
        />
      )}
      <WorkspaceLogo logo={settings.data?.logo} isOwner={isOwner} />
      <SettingsSection
        title="Your team"
        description="Keep your own staff out of community counts and default activity filters."
      >
        <Field
          label="Team email domains"
          hint="One domain per line. Only verified email addresses count."
        >
          <Textarea
            mono
            value={domainField.value}
            onChange={(e) => domainField.setValue(e.target.value)}
            spellCheck={false}
            disabled={!isOwner || settings.data === undefined || save.isPending}
          />
        </Field>
        {!settings.isPending && !settings.isError && domains.length === 0 && !domainField.dirty && (
          <p className="text-base text-ink">
            No team domains set. Members with the team tag still count as staff.
          </p>
        )}
        <Callout
          title="Some teammates use a personal email."
          detail={`Apply the ‘${current?.teamTag ?? 'team'}’ tag to their member profile to include them as staff.`}
        />
      </SettingsSection>
      <SettingsSection
        title="Response timing"
        description="Set the window for spotting community questions that need a reply."
      >
        <Field as="div" label="Flag unanswered questions after">
          <span className="flex items-center gap-2.5">
            <TextInput
              aria-label="Flag unanswered questions after"
              aria-describedby={failure === HOURS_ERROR ? 'team-error' : undefined}
              aria-invalid={failure === HOURS_ERROR || undefined}
              value={hoursField.value}
              onChange={(e) => hoursField.setValue(e.target.value)}
              inputMode="numeric"
              disabled={!isOwner || settings.data === undefined || save.isPending}
              className="w-[88px]"
            />
            <span className="text-base text-muted">hours</span>
          </span>
          <span className="text-fine text-muted">
            Questions stay flagged until someone replies.
          </span>
        </Field>
        {current !== undefined && current.replySlaHours > MAX_REPLY_SLA_HOURS && (
          <p className="text-fine text-muted">
            Existing window exceeds {MAX_REPLY_SLA_HOURS.toLocaleString('en')} hours. You can keep
            it unchanged; changing it requires a value from 1 to{' '}
            {MAX_REPLY_SLA_HOURS.toLocaleString('en')} hours.
          </p>
        )}
      </SettingsSection>
      {!isOwner && (
        <p className="text-base text-muted">Only a workspace owner can change these settings.</p>
      )}
      <EditConflicts
        conflicts={form.conflicts}
        labels={{ domains: 'team email domains', hours: 'reply window' }}
        disabled={save.isPending}
        reset={form.resetConflicts}
        subject="Workspace settings"
        overwrite
      />
      <ErrorLine id="team-error">{failure}</ErrorLine>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <p className="text-fine text-muted">Changes apply to everyone in this workspace.</p>
        <div className="flex items-center gap-2">
          <Control disabled={!dirty || save.isPending} onClick={reset}>
            Cancel
          </Control>
          <Control
            variant="accent"
            disabled={!isOwner || !dirty || save.isPending || settings.data === undefined}
            onClick={() => {
              setFailure(null);
              const parsed = Number(hoursField.value);
              const hoursChanged = parsed !== current?.replySlaHours;
              if (
                hoursChanged &&
                (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_REPLY_SLA_HOURS)
              ) {
                setFailure(HOURS_ERROR);
                return;
              }
              const teamDomains = domainField.value
                .split(/[\n,\s]+/)
                .map((d) => d.trim())
                .filter((d) => d !== '');
              const domainChanged = JSON.stringify(teamDomains) !== JSON.stringify(domains);
              save
                .mutateAsync({
                  ...(domainChanged ? { teamDomains } : {}),
                  ...(domainChanged || hoursChanged
                    ? {
                        expected: {
                          ...(domainChanged ? { team_domains: domains } : {}),
                          ...(hoursChanged && current
                            ? { reply_sla_hours: current.replySlaHours }
                            : {}),
                        },
                      }
                    : {}),
                  ...(hoursChanged ? { replySlaHours: parsed } : {}),
                })
                .then((updated) => {
                  onStored(updated);
                  toast({
                    message: 'Saved.',
                    detail: 'Every count on every screen has been recalculated.',
                  });
                })
                .catch((err: unknown) => setFailure(message(err)));
            }}
          >
            {save.isPending ? 'Saving…' : 'Save changes'}
          </Control>
        </div>
      </div>
    </section>
  );
}
