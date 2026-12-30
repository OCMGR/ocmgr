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
import { profileText } from '../../lib/href.js';
import { useEditForm } from '../../lib/use-edit-form.js';
import { EditConflicts } from '../../ui/EditConflicts.js';
import { CustomFieldInput, Select, Textarea, TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { Control, cx, Lane } from '../../ui/primitives.js';
import { useToast } from '../../ui/Toast.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { WriteAccess } from '../../ui/WriteAccess.js';
import { CrmFacts } from '../CrmFacts.js';
import { profileCard } from './parts.js';
import { ProfileLink, ProfileRow, Sources } from './profile-row.js';

/** The first value of one profile attribute; a blank one counts as absent. */
function firstOf(member: MemberView, key: string): string | undefined {
  const v = member.profile?.[key];
  const s = Array.isArray(v) ? v[0] : v;
  return s === undefined || s.trim() === '' ? undefined : s;
}

/** "Bengaluru, IN". A source with one location field puts all of it in the city. */
export function memberPlace(member: MemberView | undefined): string {
  if (member === undefined) return '';
  const city = firstOf(member, 'location_city');
  const country = firstOf(member, 'location_country');
  if (city === undefined || country === undefined) return city ?? country ?? '';
  const last = city.slice(city.lastIndexOf(',') + 1).trim();
  return last.toLowerCase() === country.trim().toLowerCase() ? city : `${city}, ${country}`;
}

/** "Staff Engineer at Lattice". */
export function headline(member: MemberView | undefined): string {
  if (member === undefined) return '';
  const one = (key: string) => firstOf(member, key);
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
  // whole addresses in the shared cache. Writes also retain their submitted text,
  // so use the same private client for mutations and invalidate shared reads separately.
  const [privateClient] = useState(() => new QueryClient());
  useEffect(() => () => privateClient.clear(), [privateClient]);
  const canWrite = useCanWrite();
  const [revealed, setRevealed] = useState(false);
  const [revealSession, setRevealSession] = useState(0);
  const [editing, setEditing] = useState(false);
  const [crmHasAddresses, setCrmHasAddresses] = useState(false);
  const hubspot = (useConnections().data?.connections ?? []).some(
    (connection) => connection.connector === 'piece:hubspot',
  );
  const reveal = useQuery<MemberView>(
    {
      queryKey: ['revealed-member', maskedMember?.memberId, revealSession, revision],
      // Keep focus through a refresh, but never reuse an answer from before Hide.
      placeholderData: (previous, query) =>
        revealed &&
        canWrite &&
        query?.queryKey[1] === maskedMember?.memberId &&
        query?.queryKey[2] === revealSession
          ? previous
          : undefined,
      enabled: revealed && canWrite,
      gcTime: 0,
      retry: false,
      queryFn: async ({ signal }) =>
        unwrap(
          await api.GET('/v1/members/{id}', {
            signal,
            params: {
              path: { id: maskedMember?.memberId ?? '' },
              query: { fields: ['profile', 'urls', 'emails', 'provenance', 'custom'] },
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
  const [saved, setCorrections] = useState<Record<string, Correction>>({});
  // Bridge the gap between a successful write and the next profile read.
  // Keep the receipt only while the refreshed row agrees with the correction.
  const corrections = Object.fromEntries(
    Object.entries(saved).filter(
      ([field, entry]) =>
        entry.revision === revision ||
        rows.some((row) => row.field === field && row.value.join(', ') === entry.value),
    ),
  );
  // Once superseded, a receipt must not reappear if an old value comes back.
  if (Object.keys(corrections).length !== Object.keys(saved).length) setCorrections(corrections);
  const revealControl =
    canWrite && member && hasAddresses ? (
      <Tooltip
        content={revealed ? 'Masks addresses again.' : 'Reveals addresses; the reveal is logged.'}
        docsHref={docsUrl('members/profiles')}
      >
        <Control
          variant="bare"
          className="px-0! py-0! text-accent-text"
          aria-label={revealed ? 'Hide addresses' : 'Show addresses'}
          onClick={() => {
            setCorrections({});
            if (revealed) {
              setRevealed(false);
              setRevealSession((n) => n + 1);
              privateClient.clear();
            } else setRevealed(true);
          }}
        >
          {revealed ? 'Hide' : 'Show'}
        </Control>
      </Tooltip>
    ) : null;
  // Give the contact methods the full width below the shorter profile rows.
  const isWide = (field: string) =>
    ['email', 'emails', 'links', 'url', 'profile_url'].includes(field);
  rows.sort((a, b) => Number(isWide(a.field)) - Number(isWide(b.field)));
  const sources = rows.filter((row) => row.sentence !== undefined || corrections[row.field]);
  const label = (field: string, values: string[]) => {
    if (field === 'email' || field === 'emails') return values.length === 1 ? 'Email' : 'Emails';
    if (
      field === 'links' &&
      values.length === 1 &&
      /^(https?:\/\/)?(www\.)?linkedin\.com\//i.test(values[0] ?? '')
    )
      return 'LinkedIn';
    return field.charAt(0).toUpperCase() + field.slice(1).replaceAll('_', ' ');
  };
  const canCorrect = (row: (typeof rows)[number]) =>
    member &&
    row.derived !== true &&
    editableFields(row.field).length > 0 &&
    (addressesVisible ||
      (row.field !== 'email' &&
        !containsMask([
          row.value,
          editableFields(row.field).map((field) => member.profile?.[field]),
        ])));
  const visibleProfile: Record<string, string[]> = Object.fromEntries(
    rows.map((row) => {
      const correction = corrections[row.field];
      return [row.field, !addressesVisible && correction ? [correction.value] : row.value];
    }),
  );
  if (!visibleProfile.links && urls.length) visibleProfile.links = urls;
  return (
    <section className={profileCard}>
      <header className="mb-3 flex items-baseline justify-between gap-3">
        <h2 className="text-section font-semibold text-ink">Profile</h2>
        {!addressRows && !rows.some((row) => row.field === 'emails') && revealControl}
        {canWrite && (editing || rows.some(canCorrect)) && (
          <Control
            variant="bare"
            className="px-0! py-0! text-cell text-accent-text"
            aria-pressed={editing}
            onClick={() => setEditing(!editing)}
          >
            {editing ? 'Done' : 'Edit profile'}
          </Control>
        )}
      </header>
      <ErrorLine className="py-3">{reveal.error?.message}</ErrorLine>
      {rows.map((row) => (
        <ProfileRow
          key={row.field}
          label={label(row.field, row.value)}
          wide={isWide(row.field)}
          action={
            editing &&
            member &&
            canCorrect(row) && (
              <WriteAccess>
                {/* Reset sensitive drafts on Hide without replacing the focused reveal button. A
                    refresh while addresses are shown reads them again and must keep the draft. */}
                <CorrectValue
                  privateClient={privateClient}
                  key={String(revealed)}
                  memberId={member.memberId}
                  field={row.field}
                  value={row.value}
                  profile={member.profile ?? {}}
                  pendingEdits={
                    corrections[row.field]?.revision === revision
                      ? corrections[row.field]?.edits
                      : undefined
                  }
                  onSaved={(value, target, draft) => {
                    // Address-bearing edits must come from the refreshed server
                    // projection. A pending save can finish after Hide/unmount.
                    if (value.includes('@') || row.value.some((previous) => previous.includes('@')))
                      return;
                    const prior = corrections[row.field];
                    setCorrections((old) => ({
                      ...old,
                      [row.field]: {
                        revision,
                        value,
                        previous: prior?.previous ?? row.value,
                        edits: {
                          ...(prior?.revision === revision ? prior.edits : {}),
                          [target]: draft,
                        },
                      },
                    }));
                  }}
                />
              </WriteAccess>
            )
          }
        >
          <span className={row.field === 'bio' ? 'whitespace-pre-line' : undefined}>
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
          {(row.field === 'email' || row.field === 'emails') && (
            <span className="ml-2">{revealControl}</span>
          )}
          {corrections[row.field] && (
            <span className="block text-fine text-muted">you, just now</span>
          )}
        </ProfileRow>
      ))}
      {rows.every((r) => r.field !== 'links') && urls.length > 0 && (
        <ProfileRow label={label('links', urls)} wide>
          {urls.map((url) => (
            <ProfileLink key={url} url={url} />
          ))}
        </ProfileRow>
      )}
      {sources.length > 0 && (
        <Sources label="Profile sources">
          {sources.map((row) => (
            <div key={row.field}>
              <strong className="font-medium text-ink">{label(row.field, row.value)}</strong>{' '}
              <span>
                {corrections[row.field]
                  ? 'Manual correction'
                  : row.sentence + (row.derived ? ' — worked out, not stated' : '')}
              </span>
            </div>
          ))}
        </Sources>
      )}
      {member !== undefined &&
        (member.customFields ?? []).map((field) => (
          <CustomFieldRow
            privateClient={privateClient}
            key={field.key}
            memberId={member.memberId}
            field={field}
            readId={maskedMember?.requestedMemberId ?? member.memberId}
            revealed={addressesVisible}
            editable={!containsMask([field.key, field.value])}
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
          profile={visibleProfile}
          revealControl={revealControl}
          revealError={reveal.error?.message}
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
  privateClient,
  readId,
  memberId,
  field,
  editable,
  revealed,
}: {
  privateClient: QueryClient;
  readId: string;
  revealed: boolean;
  memberId: string;
  editable: boolean;
  field: { key: string; name: string; valueType: string; value: string | null };
}) {
  const canWrite = useCanWrite();
  const setField = useSetCustomField(privateClient);
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const form = useEditForm(
    editing ? JSON.stringify([memberId, field.key, revealed]) : '',
    { value: field.value ?? '' },
    { pending: setField.isPending },
  );
  const { value: draft, setValue: setDraft } = form.field('value');
  if (editing && (!canWrite || (!editable && !revealed))) setEditing(false);
  // Validate with the API's rules before Save: an int field must hold a number
  // for numeric filters to match it.
  const problem =
    draft.trim() === '' ? undefined : customFieldValueProblem(field.valueType, draft, field.name);
  const problemId = useId();
  // Spaces typed around one line are a slip. In text with line breaks they are layout.
  const value = field.valueType === 'string' && /[\r\n]/.test(draft) ? draft : draft.trim();
  const save = () =>
    setField.mutate(
      {
        memberId,
        readId,
        field: field.key,
        revealed,
        expected: { value: field.value },
        value: draft.trim() === '' ? null : value,
      },
      {
        onSuccess: () => {
          form.clearSubmitted();
          setEditing(false);
          toast({
            message: field.name.includes('@') ? 'Custom field saved.' : `Saved ${field.name}.`,
          });
        },
        onError: (e) => toast({ message: e.message }),
      },
    );
  return (
    <div
      className={cx(
        'flex items-start gap-3 border-t border-rule py-1',
        editing && 'flex-wrap justify-between gap-y-1.5',
      )}
      data-testid="custom-field"
    >
      <Lane>{field.name}</Lane>
      {editing && editable && canWrite ? (
        // Under the name, so a value of several lines has the card's whole width.
        <form
          className="order-last flex min-w-0 basis-full flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!setField.isPending && problem === undefined) save();
          }}
        >
          <div className="flex min-w-0 flex-col gap-1">
            <CustomFieldInput
              aria-label={`Edit ${field.name}`}
              aria-invalid={problem !== undefined}
              aria-describedby={problem !== undefined ? problemId : undefined}
              disabled={setField.isPending}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="w-full"
            />
            {problem !== undefined && (
              <ErrorLine id={problemId} as="span">
                {problem}
              </ErrorLine>
            )}
          </div>
          <div className="flex gap-2">
            <EditConflicts
              conflicts={form.conflicts}
              labels={{ value: field.name }}
              disabled={setField.isPending}
              reset={form.resetConflicts}
              overwrite
            />
            <Control type="submit" disabled={setField.isPending || problem !== undefined}>
              Save
            </Control>
            <Control
              variant="ghost"
              disabled={setField.isPending}
              onClick={() => setEditing(false)}
            >
              Cancel
            </Control>
          </div>
        </form>
      ) : (
        <span className="min-w-0 grow whitespace-pre-wrap text-fine text-ink">
          {field.value ?? <span className="text-muted">—</span>}
        </span>
      )}
      <span className="shrink-0 font-mono text-cap text-muted">{field.valueType}</span>
      {canWrite && !editing && editable && (
        <Control
          variant="ghost"
          aria-label={`Edit ${field.name}`}
          onClick={() => {
            setEditing(true);
          }}
        >
          ✎
        </Control>
      )}
    </div>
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
interface Correction {
  revision: number;
  previous: string[];
  value: string;
  edits: Partial<Record<FragmentField, string>>;
}

function CorrectValue({
  privateClient,
  memberId,
  field,
  value,
  profile,
  pendingEdits,
  onSaved,
}: {
  privateClient: QueryClient;
  memberId: string;
  field: string;
  value: string[];
  profile: Record<string, string | string[]>;
  pendingEdits: Correction['edits'] | undefined;
  onSaved: (value: string, target: FragmentField, draft: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const fields = editableFields(field);
  const fieldValue = (target: FragmentField) =>
    pendingEdits?.[target] ?? profileText(profile[target] ?? (fields.length === 1 ? value : ''));
  const [target, setTarget] = useState(fields[0] as FragmentField);
  const form = useEditForm(
    open ? JSON.stringify([memberId, field]) : '',
    Object.fromEntries(fields.map((k) => [k, fieldValue(k)])),
  );
  const draft = form.values[target] ?? '';
  const Input = target === 'bio' ? Textarea : TextInput;
  const client = useQueryClient();
  const mutation = useMutation(
    {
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
          target,
          draft,
        );
        // Save one observation at a time. Leave another edited component open.
        form.clearField(target);
        const other = fields.find((f) => f !== target && form.field(f).dirty);
        if (other) {
          setTarget(other);
        } else setOpen(false);
        // A first manual fragment can attach a new identity; every correction
        // rebuilds the profile and its derived memberships and displayed names.
        invalidate(client, [...PEOPLE_CHANGED, ['connections']]);
      },
    },
    privateClient,
  );
  if (!open)
    return (
      <Control
        variant="ghost"
        className="shrink-0 px-1! py-1!"
        aria-label={`Correct ${field}`}
        onClick={() => {
          mutation.reset();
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
        if (!mutation.isPending && draft.trim()) mutation.mutate({ target, draft });
      }}
    >
      {fields.length > 1 && (
        <Select
          label="Field to correct"
          disabled={mutation.isPending}
          value={target}
          onChange={(e) => {
            const next = e.target.value as FragmentField;
            setTarget(next);
            mutation.reset();
          }}
        >
          {fields.map((f) => (
            <option key={f} value={f}>
              {f.replaceAll('_', ' ')}
            </option>
          ))}
        </Select>
      )}
      <Input
        autoFocus
        aria-label={`New ${field}`}
        disabled={mutation.isPending}
        value={draft}
        onChange={(e) => {
          // Textarea normalizes CRLF to LF. Keep the original line endings on edit.
          const text = e.target.value;
          const next =
            target === 'bio' && fieldValue(target).includes('\r\n')
              ? text.replaceAll('\n', '\r\n')
              : text;
          form.change(target, next);
        }}
        className="grow"
      />
      <EditConflicts
        conflicts={form.conflicts.map(String)}
        labels={
          {
            name: 'Name',
            title: 'Title',
            company: 'Company',
            email: 'Email',
            handle: 'Handle',
            bio: 'Bio',
            location_country: 'Country',
            location_city: 'City',
            url: 'URL',
            profile_url: 'Profile URL',
          } satisfies Record<FragmentField, string>
        }
        disabled={mutation.isPending}
        reset={form.resetConflicts}
        overwrite
      />
      <Control type="submit" disabled={!draft.trim() || mutation.isPending}>
        Save correction
      </Control>
      <Control disabled={mutation.isPending} onClick={() => setOpen(false)}>
        Cancel
      </Control>
      <ErrorLine>{mutation.error?.message}</ErrorLine>
    </form>
  );
}
