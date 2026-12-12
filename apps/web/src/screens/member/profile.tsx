import { customFieldValueProblem } from '@ocmgr/core';
import { QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import type { Member as MemberView } from '../../api/client.js';
import { api, unwrap } from '../../api/client.js';
import { useCanWrite } from '../../api/permissions.js';
import { useConnections } from '../../api/queries/connections.js';
import { PEOPLE_CHANGED } from '../../api/queries/shared.js';
import { invalidate, useSetCustomField } from '../../api/queries.js';
import { docsUrl } from '../../lib/docs.js';
import { displayUrl, profileText, safeHref } from '../../lib/href.js';
import { Control, Lane } from '../../ui/primitives.js';
import { useToast } from '../../ui/Toast.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { WriteAccess } from '../../ui/WriteAccess.js';
import { CrmFacts } from '../CrmFacts.js';
import { railHeading, railSection } from './parts.js';

/** "Staff Engineer at Lattice · Bengaluru, IN · first seen Nov 2019". */
export function headline(member: MemberView | undefined): string {
  if (member === undefined) return '';
  const profile = member.profile ?? {};
  const one = (key: string): string | undefined => {
    const v = profile[key];
    const s = Array.isArray(v) ? v[0] : v;
    return s === undefined || s.trim() === '' ? undefined : s;
  };
  const title = one('title');
  // `?.` because an older server — or a fixture — may not carry the field,
  // and a member page that throws is worse than one without a company line.
  const company = member.organisations?.[0]?.name ?? one('company');
  const role =
    title !== undefined && company !== undefined
      ? `${title} at ${company}`
      : (title ?? (company === undefined ? undefined : `at ${company}`));
  return role ?? '';
}

/**
 * The golden record, with a sentence per row saying where the value came from.
 *
 * The sentences arrive from the API (`fields: ["provenance"]`) rather than
 * being assembled here, so the screen cannot say something the golden record's
 * `why` does not support. The card falls back to the raw profile when
 * provenance is absent — an older instance, or a member whose profile has never
 * been rebuilt.
 */
export function Profile({
  member: maskedMember,
  revision = 0,
}: {
  member: MemberView | undefined;
  revision?: number;
}) {
  // A private query client follows the shared read's revision, but never puts
  // whole addresses in the shared cache. Hide cancels and discards these reads.
  const [privateClient] = useState(() => new QueryClient());
  useEffect(() => () => privateClient.clear(), [privateClient]);
  const canWrite = useCanWrite();
  const [revealed, setRevealed] = useState(false);
  const [crmHasAddresses, setCrmHasAddresses] = useState(false);
  const hubspot = (useConnections().data?.connections ?? []).some(
    (connection) => connection.connector === 'piece:hubspot',
  );
  const reveal = useQuery(
    {
      queryKey: ['revealed-member', maskedMember?.memberId, revision],
      enabled: revealed && canWrite,
      gcTime: 0,
      retry: false,
      queryFn: async ({ signal }) =>
        unwrap(
          await api.GET('/v1/members/{id}', {
            signal,
            params: {
              path: { id: maskedMember?.memberId ?? '' },
              query: { fields: 'profile,urls,emails,provenance,custom' },
            },
          }),
        ),
    },
    privateClient,
  );
  const addressesVisible = canWrite && revealed && reveal.data !== undefined;
  const member = addressesVisible ? reveal.data : maskedMember;
  /*
   * The fallback matters more than it looks. `provenance` is a `fields` opt-in
   * on an endpoint that has always returned the raw golden record, and an
   * instance that has not rebuilt its profiles — or an older server behind a
   * newer bundle — returns the record with no `why` behind it. Falling back to
   * the raw attributes shows the person their data without a sentence, which is
   * the honest degradation; rendering nothing would look like a member with no
   * profile at all.
   */
  const rows: {
    field: string;
    value: string[];
    sentence?: string | undefined;
    derived?: boolean | undefined;
    candidates?: { value: string; source: string; selected: boolean }[] | undefined;
  }[] =
    (member?.provenance ?? []).length > 0
      ? [...(member?.provenance ?? [])]
      : Object.entries(member?.profile ?? {})
          .filter(([, v]) => profileText(v).trim() !== '')
          .map(([field, value]) => ({
            field,
            value: [profileText(value)],
            sentence: undefined,
            derived: undefined,
          }));
  const urls = member?.urls ?? [];
  const hasAddresses =
    crmHasAddresses ||
    (maskedMember?.emailsMasked?.length ?? 0) > 0 ||
    containsMask([
      maskedMember?.profile,
      maskedMember?.provenance,
      maskedMember?.customFields,
      maskedMember?.emails,
    ]);
  const addressRows = rows.some((row) => row.field === 'email' || row.field === 'emails');
  if (!addressRows && (member?.emailsMasked?.length || member?.emails?.length))
    rows.push({
      field: 'emails',
      value: member.emails ?? member.emailsMasked ?? [],
      sentence: undefined,
      derived: undefined,
    });
  const [corrections, setCorrections] = useState<
    Record<string, { value: string; previous: string[] }>
  >({});
  const revealControl =
    canWrite && member && hasAddresses ? (
      <Tooltip
        content={revealed ? 'Masks addresses again.' : 'Reveals addresses; the reveal is logged.'}
        docsHref={docsUrl('members/profiles')}
      >
        <Control
          variant="bare"
          className="text-accent-text"
          aria-label={revealed ? 'Hide addresses' : 'Show addresses'}
          onClick={() => {
            setCorrections({});
            if (revealed) {
              setRevealed(false);
              privateClient.clear();
            } else setRevealed(true);
          }}
        >
          {revealed ? 'Hide' : 'Show'}
        </Control>
      </Tooltip>
    ) : null;
  return (
    <section className={railSection}>
      <header className="flex items-baseline justify-between gap-3">
        <h2 className={railHeading}>Profile</h2>
        {!rows.some((row) => row.field === 'email' || row.field === 'emails') && revealControl}
      </header>
      {reveal.isError && (
        <p role="alert" className="px-4 py-3 text-base text-muted">
          {reveal.error.message}
        </p>
      )}
      {rows.map((row) => (
        <div
          key={`${row.field}:${addressesVisible}`}
          // The value's basis is zero, so however long it is the provenance and
          // the edit control stay on its line; an open editor takes a line of
          // its own (`basis-full` on the form).
          className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1 py-1"
        >
          {/* DESIGN.md rule 3: the label sits in a fixed lane, muted and in
              sentence case; the value is ink and a size up. */}
          <span className="w-[88px] shrink-0 text-base text-muted first-letter:uppercase">
            {row.field === 'email' ? 'emails' : row.field.replaceAll('_', ' ')}
          </span>
          <span className="min-w-0 flex-1 basis-0 text-base text-ink">
            {row.value.length === 0 && !corrections[row.field] ? (
              <span className="text-muted">Cleared at source</span>
            ) : row.field === 'links' ? (
              row.value.map((v) => <ProfileLink key={v} url={v} />)
            ) : addressesVisible ? (
              row.value.join(', ')
            ) : (
              (corrections[row.field]?.value ?? row.value.join(', '))
            )}
            {row.field === 'handle' &&
              row.candidates
                ?.filter((c) => !c.selected)
                .map((candidate) => (
                  <span
                    key={`${candidate.source}:${candidate.value}`}
                    className="block text-fine text-muted"
                  >
                    {candidate.value} · {candidate.source}
                  </span>
                ))}
            {corrections[row.field] && (
              <span className="block text-fine text-muted">
                Previously: {corrections[row.field]?.previous.join(', ')}
              </span>
            )}
          </span>
          {(row.field === 'email' || row.field === 'emails') && revealControl}
          {(row.sentence !== undefined || corrections[row.field]) && (
            <Tooltip
              content={
                corrections[row.field]
                  ? 'you, just now'
                  : `${row.sentence}${row.derived ? ' — worked out, not stated' : ''}`
              }
              docsHref={docsUrl('members/profiles')}
            >
              <span className="shrink-0 text-fine text-muted">
                {corrections[row.field] ? 'you, just now' : 'Source'}
              </span>
            </Tooltip>
          )}
          {member &&
            row.derived !== true &&
            editableFields(row.field).length > 0 &&
            (addressesVisible ||
              (row.field !== 'email' &&
                !containsMask([
                  row.value,
                  editableFields(row.field).map((field) => member.profile?.[field]),
                ]))) && (
              <WriteAccess>
                <CorrectValue
                  memberId={member.memberId}
                  field={row.field}
                  value={row.value}
                  profile={member.profile ?? {}}
                  onSaved={(value) => {
                    // Address-bearing edits must come from the refreshed server
                    // projection. A pending save can finish after Hide/unmount.
                    if (value.includes('@') || row.value.some((previous) => previous.includes('@')))
                      return;
                    setCorrections((old) => ({
                      ...old,
                      [row.field]: { value, previous: old[row.field]?.previous ?? row.value },
                    }));
                  }}
                />
              </WriteAccess>
            )}
        </div>
      ))}
      {rows.every((r) => r.field !== 'links') && urls.length > 0 && (
        <div className="flex items-start gap-3 border-t border-rule py-1">
          <Lane>links</Lane>
          <span className="flex grow flex-col gap-1">
            {urls.map((url) => (
              <ProfileLink key={url} url={url} />
            ))}
          </span>
        </div>
      )}
      {member !== undefined &&
        (member.customFields ?? []).map((field) => (
          <CustomFieldRow
            key={`${field.key}:${addressesVisible}`}
            memberId={member.memberId}
            field={field}
            editable={addressesVisible || !containsMask([field.key, field.value])}
          />
        ))}
      {/*
       * Only with a HubSpot connection: an empty disclosure would promise
       * fields the workspace does not have.
       */}
      {member && hubspot && (
        <CrmFacts
          memberId={member.memberId}
          revealed={addressesVisible}
          onMaskedAddresses={setCrmHasAddresses}
          revision={revision}
          inline
        />
      )}
    </section>
  );
}

// Display masks are never valid editor seeds, including compound profile rows.
function containsMask(value: unknown): boolean {
  return JSON.stringify(value ?? '').includes('***@');
}

/**
 * One of the workspace's own fields, read-only until somebody presses Edit
 * (ADR 0036, decision 10).
 *
 * Its value type is on the row — "date", "number" — because a custom field is
 * whatever an import or a push said it was, and the person editing it should
 * know what the value is meant to be before they change it. Saving is
 * `set_custom_field`, which replaces the value (a custom field is a current
 * value, not a history); an empty box clears it. Never evidence: a custom
 * field does not take part in matching.
 */
function CustomFieldRow({
  memberId,
  field,
  editable,
}: {
  memberId: string;
  editable: boolean;
  field: { key: string; name: string; valueType: string; value: string | null };
}) {
  const canWrite = useCanWrite();
  const setField = useSetCustomField();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(field.value ?? '');
  // Validate with the API's rules before Save: an int field must hold a number
  // for numeric filters to match it.
  const problem =
    draft.trim() === '' ? undefined : customFieldValueProblem(field.valueType, draft, field.name);
  const problemId = useId();
  const save = () =>
    setField.mutate(
      { memberId, field: field.key, value: draft.trim() === '' ? null : draft.trim() },
      {
        onSuccess: () => {
          setEditing(false);
          toast({ message: `Saved ${field.name}.` });
        },
        onError: (e) => toast({ message: e.message }),
      },
    );
  return (
    <div className="flex items-start gap-3 border-t border-rule py-1" data-testid="custom-field">
      <Lane>{field.name}</Lane>
      {editing ? (
        <form
          className="flex min-w-0 grow items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (problem === undefined) save();
          }}
        >
          <div className="flex min-w-0 grow flex-col gap-1">
            <input
              aria-label={`Edit ${field.name}`}
              aria-invalid={problem !== undefined}
              aria-describedby={problem !== undefined ? problemId : undefined}
              disabled={setField.isPending}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="min-w-0 grow rounded-control border border-input-rule bg-ground px-2 py-[3px] text-fine text-ink outline-none focus:border-accent"
            />
            {problem !== undefined && (
              <span id={problemId} role="alert" className="text-cap text-ink">
                {problem}
              </span>
            )}
          </div>
          <Control type="submit" disabled={setField.isPending || problem !== undefined}>
            Save
          </Control>
          <Control variant="ghost" disabled={setField.isPending} onClick={() => setEditing(false)}>
            Cancel
          </Control>
        </form>
      ) : (
        <span className="min-w-0 grow text-fine text-ink">
          {field.value ?? <span className="text-muted">—</span>}
        </span>
      )}
      <span className="shrink-0 font-mono text-cap text-muted">{field.valueType}</span>
      {canWrite && !editing && editable && (
        <Control
          variant="ghost"
          aria-label={`Edit ${field.name}`}
          onClick={() => {
            setDraft(field.value ?? '');
            setEditing(true);
          }}
        >
          ✎
        </Control>
      )}
    </div>
  );
}

/**
 * One URL off a member's profile.
 *
 * These are the least trustworthy strings in the product: a GitHub "blog"
 * field, a Slack profile link, a column of a CSV somebody exported from a tool
 * they no longer run. A scheme this app will not follow is shown as text with
 * the reason next to it, rather than dropped — the operator can still see what
 * the source claimed, which is often the interesting part.
 */
export function ProfileLink({ url }: { url: string }) {
  const href = safeHref(url);
  if (href === undefined) {
    return (
      <Tooltip
        content="Not a web address; shown without a link."
        docsHref={docsUrl('members/profiles')}
      >
        <span className="font-mono text-fine text-ink">{displayUrl(url)}</span>
      </Tooltip>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      title={displayUrl(url)}
      className="block max-w-full truncate text-base text-accent-text hover:underline"
    >
      {displayUrl(url)}
    </a>
  );
}

type FragmentField =
  | 'name'
  | 'title'
  | 'company'
  | 'email'
  | 'handle'
  | 'bio'
  | 'location_city'
  | 'location_country'
  | 'url'
  | 'profile_url';
function editableFields(field: string): FragmentField[] {
  if (field === 'location') return ['location_city', 'location_country'];
  if (field === 'links') return ['url', 'profile_url'];
  return [
    'name',
    'title',
    'company',
    'email',
    'handle',
    'bio',
    'location_city',
    'location_country',
    'url',
    'profile_url',
  ].includes(field)
    ? [field as FragmentField]
    : [];
}
function CorrectValue({
  memberId,
  field,
  value,
  profile,
  onSaved,
}: {
  memberId: string;
  field: string;
  value: string[];
  profile: Record<string, string | string[]>;
  onSaved: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const fields = editableFields(field);
  const fieldValue = (target: FragmentField) =>
    profileText(profile[target] ?? (fields.length === 1 ? value : ''));
  const [draft, setDraft] = useState(() => fieldValue(fields[0] as FragmentField));
  const [target, setTarget] = useState(fields[0] as FragmentField);
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: async ({ target, draft }: { target: FragmentField; draft: string }) =>
      unwrap(
        await api.POST('/v1/members/{id}/fragments', {
          params: { path: { id: memberId } },
          body: { source: 'manual', field: target, value: draft },
        }),
      ),
    onSuccess: async (_result, { target, draft }) => {
      onSaved(
        fields.length === 1
          ? draft
          : fields
              .map((f) => (f === target ? draft : fieldValue(f)))
              .filter(Boolean)
              .join(', '),
      );
      setOpen(false);
      // A first manual fragment can attach a new identity; every correction
      // rebuilds the profile and its derived memberships and displayed names.
      invalidate(client, [...PEOPLE_CHANGED, ['connections']]);
    },
  });
  if (!open)
    return (
      <Control
        variant="ghost"
        className="shrink-0 px-1! py-1!"
        aria-label={`Correct ${field}`}
        onClick={() => {
          setDraft(fieldValue(target));
          setOpen(true);
        }}
      >
        ✎
      </Control>
    );
  return (
    <form
      className="flex basis-full flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        mutation.mutate({ target, draft });
      }}
    >
      {fields.length > 1 && (
        <select
          aria-label="Field to correct"
          disabled={mutation.isPending}
          value={target}
          onChange={(e) => {
            const next = e.target.value as FragmentField;
            setTarget(next);
            setDraft(fieldValue(next));
          }}
        >
          {fields.map((f) => (
            <option key={f} value={f}>
              {f.replaceAll('_', ' ')}
            </option>
          ))}
        </select>
      )}
      <input
        aria-label={`New ${field}`}
        disabled={mutation.isPending}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        className="h-8 min-w-0 grow rounded-control border border-input-rule bg-ground px-2.5 text-base text-ink outline-none focus:border-accent"
      />
      <Control type="submit" disabled={!draft.trim() || mutation.isPending}>
        Save correction
      </Control>
      <Control disabled={mutation.isPending} onClick={() => setOpen(false)}>
        Cancel
      </Control>
      {mutation.isError && <p role="alert">{mutation.error.message}</p>}
    </form>
  );
}
