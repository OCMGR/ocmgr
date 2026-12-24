import { Control } from '../../ui/primitives.js';
import { SettingsHeading } from '../../ui/SettingsHeading.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { message, SettingRow } from './shared.js';
import { MAX_REPLY_SLA_HOURS, useTeamSettings } from './use-team.js';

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
    draft,
    setDraft,
    setHours,
    failure,
    setFailure,
    current,
    domains,
    text,
    slaText,
    dirty,
  } = useTeamSettings();

  return (
    <section className="flex flex-col gap-8">
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <SettingsHeading
        title="Workspace"
        description="Define your team and how you measure community activity."
      />
      {settings.isPending && <p className="text-base text-muted">Reading…</p>}
      {settings.isError && (
        <p role="alert">Could not read workspace settings. {message(settings.error)}</p>
      )}
      <SettingRow
        title="Your team"
        description="Keep your own staff out of community counts and default activity filters."
      >
        <label className="flex flex-col gap-2">
          <span className="text-cell font-medium">Team email domains</span>
          <textarea
            value={text}
            rows={3}
            onChange={(e) => setDraft(e.target.value)}
            spellCheck={false}
            disabled={!isOwner || settings.data === undefined || save.isPending}
            aria-describedby="team-domains-hint"
            className="min-h-[92px] rounded-control border border-rule bg-ground px-3.5 py-3 font-mono text-base leading-5 outline-none focus:border-accent"
          />
        </label>
        <p id="team-domains-hint" className="text-fine leading-[18px] text-muted">
          One domain per line. Only verified email addresses count.
        </p>
        {!settings.isPending && !settings.isError && domains.length === 0 && draft === null && (
          <p className="rounded-control border border-rule bg-panel p-4 text-base leading-5">
            No team domains set. Members with the team tag still count as staff.
          </p>
        )}
        <div className="mt-2 flex gap-3 rounded-control bg-panel p-4">
          <span aria-hidden="true" className="text-muted">
            ⓘ
          </span>
          <div className="flex flex-col gap-1">
            <p className="text-cell font-medium">Some teammates use a personal email.</p>
            <p className="text-base leading-5 text-muted">
              Apply the ‘{current?.teamTag ?? 'team'}’ tag to their member profile to include them
              as staff.
            </p>
          </div>
        </div>
      </SettingRow>
      <SettingRow
        title="Response timing"
        description="Set the window for spotting community questions that need a reply."
      >
        <label className="flex flex-col gap-2">
          <span className="text-cell font-medium">Flag unanswered questions after</span>
          <span className="flex items-center gap-2.5">
            <input
              value={slaText}
              onChange={(e) => setHours(e.target.value)}
              inputMode="numeric"
              disabled={!isOwner || settings.data === undefined || save.isPending}
              className="h-control w-[88px] rounded-control border border-rule bg-ground px-3 text-base outline-none focus:border-accent"
            />
            <span className="text-base text-muted">hours</span>
          </span>
        </label>
        <p className="text-fine leading-[18px] text-muted">
          Questions stay flagged until someone replies.
        </p>
        {current !== undefined && current.replySlaHours > MAX_REPLY_SLA_HOURS && (
          <p className="text-fine leading-[18px] text-muted">
            Existing window exceeds {MAX_REPLY_SLA_HOURS.toLocaleString('en')} hours. You can keep
            it unchanged; changing it requires a value from 1 to{' '}
            {MAX_REPLY_SLA_HOURS.toLocaleString('en')} hours.
          </p>
        )}
      </SettingRow>
      {!isOwner && (
        <p className="text-base text-muted">Only a workspace owner can change these settings.</p>
      )}
      {failure !== null && (
        <p role="alert" className="text-base">
          {failure}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-rule pt-6">
        <p className="text-fine leading-[18px] text-muted">
          Changes apply to everyone in this workspace.
        </p>
        <div className="flex items-center gap-2">
          <Control
            disabled={!dirty || save.isPending}
            onClick={() => {
              setDraft(null);
              setHours(null);
              setFailure(null);
            }}
          >
            Cancel
          </Control>
          <Control
            variant="accent"
            disabled={!isOwner || !dirty || save.isPending || settings.data === undefined}
            onClick={() => {
              setFailure(null);
              const parsed = Number(slaText);
              const hoursChanged = parsed !== current?.replySlaHours;
              if (
                hoursChanged &&
                (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_REPLY_SLA_HOURS)
              ) {
                setFailure(
                  `The reply window is a whole number of hours, from 1 to ${MAX_REPLY_SLA_HOURS.toLocaleString('en')} (a year).`,
                );
                return;
              }
              const teamDomains = text
                .split(/[\n,\s]+/)
                .map((d) => d.trim())
                .filter((d) => d !== '');
              save
                .mutateAsync({
                  ...(JSON.stringify(teamDomains) === JSON.stringify(domains)
                    ? {}
                    : { teamDomains }),
                  ...(hoursChanged ? { replySlaHours: parsed } : {}),
                })
                .then(() => {
                  setDraft(null);
                  setHours(null);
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
