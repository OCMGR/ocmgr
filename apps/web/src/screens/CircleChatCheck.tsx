import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useScreenRequest } from '../api/screen-request.js';
import { verifyConnection } from '../api/verification.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Disclosure } from '../ui/Disclosure.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

const readSettings = (value: Record<string, unknown>) => {
  const selected = value.chatAccessCheck as
    | { spaceId?: string; roomUuid?: string; threadId?: string | null }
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
  // A successful PATCH takes effect before verification and its follow-up read.
  const [receipt, setReceipt] = useState<{
    read: typeof config;
    settings: ReturnType<typeof readSettings>;
  }>();
  if (receipt && receipt.read !== config) setReceipt(undefined);
  const saved = receipt?.read === config ? receipt.settings : readSettings(config);
  const form = useEditForm(connectionId, saved);
  const { enabled, collect, member, space, room, thread } = form.values;
  const [token, setToken] = useState('');
  const dirty = form.dirty || Boolean(token);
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
        setReceipt({
          read: config,
          settings: enabled ? form.values : readSettings({ headlessMemberId: saved.member }),
        });
        form.clearSubmitted();
      }
      if (!enabled)
        return {
          message: 'Chat selection removed; collection is disabled.',
          verificationFailed: false,
        };
      try {
        const result = await verifyConnection(connectionId, 'circle');
        return { message: result.message, verificationFailed: !result.ok };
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
  return (
    <Disclosure
      title="Selected chat space"
      meta="Optional"
      inset={false}
      className="rounded-sheet border border-rule px-4 py-2.5"
    >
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
        <Checkbox
          label="Select a community chat space"
          checked={enabled}
          disabled={save.isPending}
          onChange={(event) => {
            form.change('enabled', event.target.checked);
            if (!event.target.checked) {
              setToken('');
              form.change('collect', false);
            }
          }}
        />
        {enabled && (
          <>
            <Field label="Headless Auth token for chat check" className="w-full">
              <TextInput
                type="password"
                autoComplete="off"
                value={token}
                disabled={save.isPending}
                onChange={(event) => setToken(event.target.value)}
                placeholder="Leave empty to use the saved Headless token"
              />
            </Field>
            <Field label="Fixed admin member ID" className="w-full">
              <TextInput
                value={member}
                inputMode="numeric"
                disabled={save.isPending || Boolean(saved.member)}
                onChange={(event) => form.change('member', event.target.value)}
              />
            </Field>
            <Field label="Chat space ID" className="w-full">
              <TextInput
                value={space}
                inputMode="numeric"
                disabled={save.isPending}
                onChange={(event) => form.change('space', event.target.value)}
              />
            </Field>
            <Field label="Chat room UUID" className="w-full">
              <TextInput
                value={room}
                disabled={save.isPending}
                onChange={(event) => form.change('room', event.target.value)}
              />
            </Field>
            <Field label="Chat thread ID (optional)" className="w-full">
              <TextInput
                value={thread}
                inputMode="numeric"
                disabled={save.isPending}
                onChange={(event) => form.change('thread', event.target.value)}
              />
            </Field>
            <Checkbox
              label="Import message metadata from this space"
              checked={collect}
              disabled={save.isPending}
              onChange={(event) => form.change('collect', event.target.checked)}
            />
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
        <EditConflicts
          conflicts={form.conflicts}
          labels={{
            enabled: 'Select a community chat space',
            collect: 'Import message metadata from this space',
            member: 'Admin member ID',
            space: 'Chat space ID',
            room: 'Chat room UUID',
            thread: 'Chat thread ID',
          }}
          disabled={save.isPending}
          reset={form.resetConflicts}
          overwrite
        />
        <Control type="submit" disabled={save.isPending || (!enabled && !dirty)}>
          {save.isPending
            ? 'Checking…'
            : enabled
              ? dirty
                ? 'Save and check chat access'
                : 'Check chat access'
              : 'Remove chat access check'}
        </Control>
        <ErrorLine>{save.error?.message}</ErrorLine>
        {save.data && (
          <p role={save.data.verificationFailed ? 'alert' : 'status'}>{save.data.message}</p>
        )}
      </form>
    </Disclosure>
  );
}
