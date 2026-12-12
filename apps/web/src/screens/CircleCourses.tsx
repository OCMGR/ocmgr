import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useScreenRequest } from '../api/screen-request.js';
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
  const initialCourses = Array.isArray(config.courseIds) ? config.courseIds.join(', ') : '';
  const initialMember = typeof config.headlessMemberId === 'string' ? config.headlessMemberId : '';
  // The fixed admin is shared: the chat check reads as it, and the attendance
  // setup probe must come from it. Turning courses off must not take it from them.
  const memberStillUsed =
    Boolean(config.chatAccessCheck) ||
    (Array.isArray(config.attendanceEvents) && config.attendanceEvents.length > 0);
  const [member, setMember] = useState(initialMember);
  const [courses, setCourses] = useState(initialCourses);
  const [token, setToken] = useState('');
  const [enabled, setEnabled] = useState(Boolean(initialCourses));
  const dirty =
    Boolean(token) ||
    member !== initialMember ||
    courses !== initialCourses ||
    enabled !== Boolean(initialCourses);
  const save = useScreenRequest(
    async () => {
      const courseIds = enabled ? courses.split(/[\s,]+/).filter(Boolean) : [];
      if (
        enabled &&
        (!/^[1-9]\d*$/.test(member) ||
          !courseIds.length ||
          courseIds.some((id) => !/^[1-9]\d*$/.test(id)))
      )
        throw new Error('Enter the admin member ID and at least one numeric course ID.');
      // Secret stays in this form closure and request, never mutation variables/cache.
      try {
        await unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: connectionId } },
            body: {
              config: {
                headlessMemberId: enabled
                  ? member || null
                  : memberStillUsed
                    ? initialMember || null
                    : null,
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
    () => {
      setToken('');
      const nextMember = enabled ? member : memberStillUsed ? initialMember : '';
      if (nextMember !== initialMember || (enabled ? courses : '') !== initialCourses)
        onScopeChange?.();
      if (!enabled) {
        setMember(memberStillUsed ? initialMember : '');
        setCourses('');
      }
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
      void client.invalidateQueries({ queryKey: ['connections'] });
    },
  );
  return (
    <details className="rounded-control border border-rule p-4">
      <summary className="cursor-pointer text-base font-semibold">
        Course quiz results (optional)
      </summary>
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
        <label className="flex gap-2 text-base">
          <input
            type="checkbox"
            checked={enabled}
            disabled={save.isPending}
            onChange={(event) => {
              setEnabled(event.target.checked);
              if (!event.target.checked) setToken('');
            }}
          />
          Import quiz results
        </label>
        {enabled && (
          <>
            <label className="w-full text-base">
              Headless Auth token
              <input
                type="password"
                autoComplete="off"
                value={token}
                disabled={save.isPending}
                onChange={(event) => setToken(event.target.value)}
                placeholder="Leave empty to keep the saved token"
                className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
              />
            </label>
            <label className="w-full text-base">
              Admin community member ID
              <input
                value={member}
                inputMode="numeric"
                disabled={save.isPending}
                onChange={(event) => setMember(event.target.value)}
                className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
              />
            </label>
            <label className="w-full text-base">
              Course IDs
              <input
                value={courses}
                disabled={save.isPending}
                onChange={(event) => setCourses(event.target.value)}
                placeholder="Comma-separated IDs, up to 25"
                className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
              />
            </label>
            <p className="text-fine text-muted">
              Only this admin account uses Headless MAU allowance. Its last-seen snapshot is
              excluded from presence while Headless access is configured.
            </p>
          </>
        )}
        <Control type="submit" disabled={!dirty || save.isPending}>
          Save course settings
        </Control>
        {/* Both messages are written here: the request's own error never reaches this. */}
        {save.error && <p role="alert">{save.error.message}</p>}
        {save.status === 'success' && (
          <p role="status">
            Course settings saved. Verify the connection, then import to refresh results.
          </p>
        )}
      </form>
    </details>
  );
}
