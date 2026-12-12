import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useScreenRequest } from '../api/screen-request.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

const readSettings = (value: Record<string, unknown>) => {
  const selected = value.chatAccessCheck as
    | { spaceId?: string; roomUuid?: string; threadId?: string }
    | undefined;
  return {
    enabled: Boolean(selected),
    collect: value.chatEnabled === true,
    member: typeof value.headlessMemberId === 'string' ? value.headlessMemberId : '',
    space: selected?.spaceId ?? '',
    room: selected?.roomUuid ?? '',
    thread: selected?.threadId ?? '',
  };
};

/** Diagnostic and explicit collection for one selected community chat space. */
export function CircleChatCheck({
  connectionId,
  config,
  onScopeChange,
}: {
  connectionId: string;
  config: Record<string, unknown>;
  onScopeChange?: () => void;
}) {
  const client = useQueryClient();
  const [saved, setSaved] = useState(() => readSettings(config));
  const [enabled, setEnabled] = useState(saved.enabled);
  const [collect, setCollect] = useState(saved.collect);
  const [member, setMember] = useState(saved.member);
  const [space, setSpace] = useState(saved.space);
  const [room, setRoom] = useState(saved.room);
  const [thread, setThread] = useState(saved.thread);
  const [token, setToken] = useState('');
  const seenConfig = useRef(config);
  const dirty =
    enabled !== saved.enabled ||
    collect !== saved.collect ||
    member !== saved.member ||
    space !== saved.space ||
    room !== saved.room ||
    thread !== saved.thread ||
    Boolean(token);
  const save = useScreenRequest(
    async () => {
      if (
        enabled &&
        (!/^[1-9]\d*$/.test(member) ||
          !/^[1-9]\d*$/.test(space) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(room) ||
          (thread !== '' && (!/^[1-9]\d*$/.test(thread) || !Number.isSafeInteger(Number(thread)))))
      )
        throw new Error('Enter numeric admin, space and optional thread IDs, and a room UUID.');
      if (dirty) {
        try {
          await unwrap(
            await api.PATCH('/v1/connections/{id}', {
              params: { path: { id: connectionId } },
              body: {
                config: enabled
                  ? {
                      headlessMemberId: saved.member || member,
                      chatEnabled: collect,
                      chatAccessCheck: {
                        spaceId: space,
                        roomUuid: room,
                        threadId: thread || null,
                      },
                    }
                  : { chatAccessCheck: null, chatEnabled: false },
                ...(enabled && token ? { credentials: { headlessAuthToken: token } } : {}),
              },
            }),
          );
        } catch {
          throw new Error('Could not save chat settings. Check connection access, then retry.');
        }
        // PATCH is durable even when the subsequent verification request fails.
        // The selection is part of a walk's traversal only while it collects.
        const collected = (selection: Omit<typeof saved, 'enabled' | 'member'>) =>
          selection.collect ? [selection.space, selection.room, selection.thread].join('|') : '';
        if (
          (enabled && !saved.member && Boolean(member)) ||
          collected({ collect: enabled && collect, space, room, thread }) !== collected(saved)
        )
          onScopeChange?.();
        setToken('');
        setSaved({
          enabled,
          collect: enabled && collect,
          member: saved.member || member,
          space,
          room,
          thread,
        });
      }
      if (!enabled)
        return {
          message: 'Chat selection removed; collection is disabled.',
          verificationFailed: false,
        };
      try {
        const result = await unwrap(
          await api.POST('/v1/connections/{id}/verify', {
            params: { path: { id: connectionId } },
            body: {},
          }),
        );
        return { message: result.message, verificationFailed: false };
      } catch {
        return {
          message:
            'Chat settings saved; verification failed. Retry the check using the saved access.',
          verificationFailed: true,
        };
      }
    },
    () => {
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
      void client.invalidateQueries({ queryKey: ['connections'] });
    },
  );
  // Keep the result visible across the saved-config refresh. Other settings
  // edits may change the shared actor; preserve any unsaved local form edits.
  useEffect(() => {
    if (seenConfig.current === config || save.isPending) return;
    seenConfig.current = config;
    const next = readSettings(config);
    setSaved(next);
    if (!dirty) {
      setEnabled(next.enabled);
      setCollect(next.collect);
      setMember(next.member);
      setSpace(next.space);
      setRoom(next.room);
      setThread(next.thread);
    }
  }, [config, dirty, save.isPending]);
  return (
    <details className="rounded-control border border-rule p-4">
      <summary className="cursor-pointer text-base font-semibold">
        Selected chat space (optional)
      </summary>
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <form
        className="mt-3 flex flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!save.isPending) void save.run();
        }}
      >
        <p className="text-base text-muted">
          Check one community chat space, then optionally import its message metadata. Private
          inboxes and message text are excluded.
        </p>
        <label className="flex gap-2 text-base">
          <input
            type="checkbox"
            checked={enabled}
            disabled={save.isPending}
            onChange={(event) => {
              setEnabled(event.target.checked);
              if (!event.target.checked) {
                setToken('');
                setCollect(false);
              }
            }}
          />
          Select a community chat space
        </label>
        {enabled && (
          <>
            <label className="w-full text-base">
              Headless Auth token for chat check
              <input
                type="password"
                autoComplete="off"
                value={token}
                disabled={save.isPending}
                onChange={(event) => setToken(event.target.value)}
                placeholder="Leave empty to use the saved Headless token"
                className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
              />
            </label>
            <label className="w-full text-base">
              Fixed admin member ID
              <input
                value={member}
                inputMode="numeric"
                disabled={save.isPending || Boolean(saved.member)}
                onChange={(event) => setMember(event.target.value)}
                className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
              />
            </label>
            <label className="w-full text-base">
              Chat space ID
              <input
                value={space}
                inputMode="numeric"
                disabled={save.isPending}
                onChange={(event) => setSpace(event.target.value)}
                className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
              />
            </label>
            <label className="w-full text-base">
              Chat room UUID
              <input
                value={room}
                disabled={save.isPending}
                onChange={(event) => setRoom(event.target.value)}
                className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
              />
            </label>
            <label className="w-full text-base">
              Chat thread ID (optional)
              <input
                value={thread}
                inputMode="numeric"
                disabled={save.isPending}
                onChange={(event) => setThread(event.target.value)}
                className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
              />
            </label>
            <label className="flex gap-2 text-base">
              <input
                type="checkbox"
                checked={collect}
                disabled={save.isPending}
                onChange={(event) => setCollect(event.target.checked)}
              />
              Import message metadata from this space
            </label>
            <p className="text-fine text-muted">
              Collection runs during imports and enabled daily reconciliation. Thread reply coverage
              may be partial.
            </p>
            <p className="text-fine text-muted">
              If the room omits its space binding, check one thread in that room. Its text is
              discarded.
            </p>
          </>
        )}
        <Control type="submit" disabled={save.isPending || (!enabled && !dirty)}>
          {save.isPending
            ? 'Checking…'
            : enabled
              ? dirty
                ? 'Save and check chat access'
                : 'Check chat access'
              : 'Remove chat access check'}
        </Control>
        {save.error && <p role="alert">{save.error.message}</p>}
        {save.data && (
          <p role={save.data.verificationFailed ? 'alert' : 'status'}>{save.data.message}</p>
        )}
      </form>
    </details>
  );
}
