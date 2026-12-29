import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useRecordConnectionSettings } from '../api/queries/connections.js';
import { useScreenRequest } from '../api/screen-request.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Disclosure } from '../ui/Disclosure.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

/** Optional account snapshots; ordinary Circle imports need only the Admin token. */
export function CircleCourses({
  connectionId,
  config,
  onScopeChange,
}: {
  connectionId: string;
  config: Record<string, unknown>;
  onScopeChange?: () => void;
}) {
  const client = useQueryClient();
  const record = useRecordConnectionSettings();
  const initialCourses = Array.isArray(config.courseIds) ? config.courseIds.join(', ') : '';
  const initialMember = typeof config.headlessMemberId === 'string' ? config.headlessMemberId : '';
  // The fixed admin is shared: the chat check reads as it, and the attendance
  // setup probe must come from it. Turning courses off must not take it from them.
  const memberStillUsed =
    Boolean(config.chatAccessCheck) ||
    (Array.isArray(config.attendanceEvents) && config.attendanceEvents.length > 0);
  const form = useEditForm(
    connectionId,
    { member: initialMember, courses: initialCourses, enabled: Boolean(initialCourses) },
    {
      equal: {
        courses: (a, b) =>
          a
            .split(/[\s,]+/)
            .filter(Boolean)
            .join(',') ===
          b
            .split(/[\s,]+/)
            .filter(Boolean)
            .join(','),
      },
    },
  );
  const { enabled, member, courses } = form.values;
  const [token, setToken] = useState('');
  // A walk pins the ordered IDs, independent of the separators used to enter them.
  const courseIds = enabled ? courses.split(/[\s,]+/).filter(Boolean) : [];
  const nextMember = enabled ? member : memberStillUsed ? initialMember : '';
  const scopeChanged = nextMember !== initialMember || courseIds.join(', ') !== initialCourses;
  const dirty = Boolean(token) || enabled !== Boolean(initialCourses) || (enabled && scopeChanged);
  const save = useScreenRequest(
    async () => {
      if (
        enabled &&
        (!/^[1-9]\d*$/.test(member) ||
          !courseIds.length ||
          courseIds.some((id) => !/^[1-9]\d*$/.test(id)))
      )
        throw new Error('Enter the admin member ID and at least one numeric course ID.');
      // Secret stays in this form closure and request, never mutation variables/cache.
      try {
        return await unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: connectionId } },
            body: {
              config: {
                headlessMemberId: nextMember || null,
                courseIds,
              },
              ...(enabled && token ? { credentials: { headlessAuthToken: token } } : {}),
            },
          }),
        );
      } catch {
        throw new Error(
          'Could not save course settings. Check the IDs and connection access, then retry.',
        );
      }
    },
    (updated) => {
      setToken('');
      if (scopeChanged) onScopeChange?.();
      record(updated, connectionId);
      form.clearSubmitted();
      void client.invalidateQueries({ queryKey: ['connections'] });
    },
  );
  return (
    <Disclosure
      title="Course quiz results"
      meta="Optional"
      inset={false}
      className="rounded-sheet border border-rule px-4 py-2.5"
    >
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <form
        className="mt-3 flex flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !save.isPending) void save.run();
        }}
      >
        <p className="text-base text-muted">
          Latest results for selected courses. Requires Headless access using one admin account; no
          answers, grades or completion history.
        </p>
        <Checkbox
          label="Import quiz results"
          checked={enabled}
          disabled={save.isPending}
          onChange={(event) => {
            form.change('enabled', event.target.checked);
            if (!event.target.checked) setToken('');
          }}
        />
        {enabled && (
          <>
            <Field label="Headless Auth token" className="w-full">
              <TextInput
                type="password"
                autoComplete="off"
                value={token}
                disabled={save.isPending}
                onChange={(event) => setToken(event.target.value)}
                placeholder="Leave empty to keep the saved token"
              />
            </Field>
            <Field label="Admin community member ID" className="w-full">
              <TextInput
                value={member}
                inputMode="numeric"
                disabled={save.isPending}
                onChange={(event) => form.change('member', event.target.value)}
              />
            </Field>
            <Field label="Course IDs" className="w-full">
              <TextInput
                value={courses}
                disabled={save.isPending}
                onChange={(event) => form.change('courses', event.target.value)}
                placeholder="Comma-separated IDs, up to 25"
              />
            </Field>
            <p className="text-fine text-muted">
              Only this admin account uses Headless MAU allowance. Its last-seen snapshot is
              excluded from presence while Headless access is configured.
            </p>
          </>
        )}
        <EditConflicts
          conflicts={form.conflicts}
          labels={{
            enabled: 'Import quiz results',
            member: 'Admin community member ID',
            courses: 'Course IDs',
          }}
          disabled={save.isPending}
          reset={form.resetConflicts}
          overwrite
        />
        <Control type="submit" disabled={!dirty || save.isPending}>
          Save course settings
        </Control>
        {/* Both messages are written here: the request's own error never reaches this. */}
        <ErrorLine>{save.error?.message}</ErrorLine>
        {save.status === 'success' && (
          <p role="status">
            Course settings saved. Verify the connection, then import to refresh results.
          </p>
        )}
      </form>
    </Disclosure>
  );
}
