import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, type Member, type TagPage, unwrap } from '../client.js';
import { unwrapEdit } from '../edit.js';
import { useCanTag } from '../permissions.js';
import { useSessionScope } from '../screen-request.js';
import { SEGMENT_DERIVED_TOUCHES, TAG_TOUCHES } from './keys.js';
import { invalidate } from './shared.js';

// ---------------------------------------------------------------------------
// Tags and settings
// ---------------------------------------------------------------------------

export function useTags(query = '', includeArchived = false) {
  return useQuery<TagPage, Error>({
    queryKey: ['tags', query, includeArchived],
    staleTime: 30_000,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/tags', {
          params: {
            query: {
              limit: 200,
              ...(includeArchived ? { include_archived: true } : {}),
              ...(query !== '' ? { query } : {}),
            },
          },
        }),
      ),
  });
}

/**
 * The tags a bulk Tag menu offers this person, and what the name typed in it
 * means for the people ticked. `choice` changes when the person ticks somebody
 * else, but not when a reload drops somebody.
 */
export function useTagChoices(people: ReadonlySet<string>, choice: object, preview = false) {
  const [draft, setDraft] = useState('');
  const [remove, setRemove] = useState(false);
  const [missing, setMissing] = useState<string>();
  // Keep a draft when reopening for the same recipients. A selection the person
  // changes starts a new operation in both the Members and segment menus. When
  // a reload drops somebody, the draft stays: clearing it would turn a removal
  // being typed back into an addition.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the person's choice is the reset boundary.
  useLayoutEffect(() => {
    setDraft('');
    setRemove(false);
    setMissing(undefined);
  }, [choice]);
  const all = useTags();
  const matching = useTags(draft.trim());
  const canTag = useCanTag();
  const name = draft.trim().toLowerCase();
  // What Enter asks for: this name, on or off, for these people, for real or not.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of any of them is a new question.
  const question = useMemo(() => ({}), [name, remove, people, preview]);
  const latest = useRef(question);
  latest.current = question;
  const waiting = useRef<{ question: object; form: HTMLFormElement }>(undefined);
  const named = (page: TagPage | undefined) =>
    page?.tags.find((t) => t.name.toLowerCase() === name)?.name;
  const options = (matching.data?.tags ?? []).filter((t) => canTag(t.name));
  const typed = named(all.data) ?? named(matching.data);
  const ownersOnly = name === 'team' && !canTag(name);
  const absent = missing === name || (matching.isSuccess && options.length === 0);
  return {
    draft,
    setDraft,
    remove,
    setRemove,
    matching,
    options,
    canTag,
    typed,
    problem: ownersOnly
      ? 'Only an owner can add or remove the team tag.'
      : remove && name !== '' && typed === undefined && absent
        ? 'No tag has that name.'
        : undefined,
    /**
     * The tag Enter means. A tag nobody has cannot come off anybody, so taking
     * one off waits for the search to say whether it exists. Where the search
     * cannot say (it failed, or matched more tags than one page holds), the
     * name goes as typed: the server looks for exactly that name. An answer
     * to a question that has changed meanwhile is dropped, and Enter again
     * during the wait is the same question, not a second one.
     */
    submit: async (form: HTMLFormElement): Promise<string | undefined> => {
      if (name === '' || ownersOnly) return undefined;
      if (!remove) return draft.trim();
      if (typed !== undefined) return typed;
      // A menu closed during the wait gave its question up; opened again, it asks anew.
      if (waiting.current?.question === question && waiting.current.form === form) return undefined;
      const mine = { question, form };
      waiting.current = mine;
      const page = matching.data ?? (await matching.refetch()).data;
      if (waiting.current === mine) waiting.current = undefined;
      if (latest.current !== question) return undefined;
      const found = named(page);
      if (found === undefined && page !== undefined && page.total <= page.tags.length) {
        setMissing(name);
        return undefined;
      }
      return found ?? draft.trim();
    },
  };
}

/** Load matching tags as the member filter opens further pages. */
export function useTagOptions(query: string) {
  return useInfiniteQuery({
    queryKey: ['tags', 'options', query],
    staleTime: 30_000,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      unwrap(
        await api.GET('/v1/tags', {
          params: {
            query: { limit: 30, ...(query && { query }), ...(pageParam && { cursor: pageParam }) },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}

/**
 * Every tag, walked page by page with the route's cursor (it pages at most
 * 200). The Tags screen lists the whole set — and its Archived tab can only
 * filter what it has read, since the route has no "archived only". Reading
 * just the first page would hide later archived tags and undercount the
 * header.
 */
export function useAllTags(query = '', includeArchived = false, enabled = true) {
  return useQuery<TagPage['tags'], Error>({
    queryKey: ['tags', 'every', query, includeArchived],
    enabled,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const rows: TagPage['tags'] = [];
      let cursor: string | undefined;
      do {
        const page = unwrap(
          await api.GET('/v1/tags', {
            params: {
              query: {
                limit: 200,
                ...(includeArchived ? { include_archived: true } : {}),
                ...(query !== '' ? { query } : {}),
                ...(cursor !== undefined ? { cursor } : {}),
              },
            },
            signal,
          }),
        );
        rows.push(...page.tags);
        cursor = page.tags.length > 0 ? page.nextCursor : undefined;
      } while (cursor !== undefined);
      return rows;
    },
  });
}

/** The workspace's custom fields: the column picker's optional columns (ADR 0036). */
export function useCustomFields(enabled = true) {
  return useQuery({
    queryKey: ['custom-fields', 'member'],
    enabled,
    staleTime: 60_000,
    // Member columns only: an organisation-only definition (ADR 0037) would be
    // a column that is always empty and a value the server refuses to set.
    queryFn: async () =>
      unwrap(await api.GET('/v1/custom-fields', { params: { query: { subject: 'member' } } })),
  });
}

/** One custom-field value, written inline from the Profile card (ADR 0036, decision 10). */
export function useSetCustomField(privateClient?: QueryClient) {
  const client = useQueryClient();
  const current = useSessionScope();
  return useMutation(
    {
      mutationFn: async (input: {
        memberId: string;
        // After a merge the profile URL can still use the old member ID.
        readId?: string;
        field: string;
        value: string | null;
        expected?: { value: string | null };
        revealed?: boolean;
      }) =>
        unwrapEdit(
          input.revealed && privateClient ? privateClient : client,
          input.revealed
            ? ['revealed-member', input.memberId]
            : ['member', input.readId ?? input.memberId],
          await api.POST('/v1/members/{id}/custom-fields', {
            params: { path: { id: input.memberId } },
            body: {
              field: input.field,
              value: input.value,
              ...(input.expected ? { expected: input.expected } : {}),
            },
          }),
        ),
      onSuccess: (result, input) => {
        if (!current()) return;
        const value = result.value === undefined ? input.value : result.value;
        const update = (member: Member | undefined) =>
          member?.customFields
            ? {
                ...member,
                customFields: member.customFields.map((field) =>
                  field.key === input.field ? { ...field, value } : field,
                ),
              }
            : member;
        privateClient?.setQueriesData<Member>(
          { queryKey: ['revealed-member', input.memberId] },
          update,
        );
        // A write can echo an unmasked address. Only the masked read may publish it.
        if (!value?.includes('@')) {
          client.setQueriesData<Member>({ queryKey: ['member', input.memberId] }, update);
          if (input.readId && input.readId !== input.memberId)
            client.setQueriesData<Member>({ queryKey: ['member', input.readId] }, update);
        }
      },
      onSettled: () => {
        // A custom field is a segment condition too (`contact.custom.*`), and
        // setting one re-evaluates this person's segments as it is written.
        for (const key of [
          ...SEGMENT_DERIVED_TOUCHES,
          ['custom-fields'],
          ['segment-fields'],
          ['segments'],
          ['segment'],
          ['segment-history'],
        ]) {
          void client.invalidateQueries({ queryKey: key });
        }
      },
    },
    privateClient,
  );
}

/** Rename a tag or change its description — `update_tag`. */
export function useUpdateTag() {
  const client = useQueryClient();
  const current = useSessionScope();
  return useMutation({
    mutationFn: async (input: {
      tag: string;
      name?: string;
      description?: string;
      expected?: { name?: string | null; description?: string | null } | undefined;
    }) =>
      await unwrapEdit(
        client,
        ['tags', 'every'],
        await api.PATCH('/v1/tags/{id}', {
          params: { path: { id: input.tag } },
          body: {
            ...(input.expected ? { expected: input.expected } : {}),
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
          },
        }),
      ),
    onSuccess: (updated, { tag }) => {
      if (!current()) return;
      client.setQueriesData<TagPage['tags']>({ queryKey: ['tags', 'every'] }, (rows) =>
        rows?.map((row) => (row.id === tag ? { ...row, ...updated } : row)),
      );
    },
    onSettled: () => {
      invalidate(client, TAG_TOUCHES);
    },
  });
}

export function useTagMember() {
  const client = useQueryClient();
  return useMutation<unknown, Error, { memberId: string; tag: string; remove?: boolean }>({
    mutationFn: async ({ memberId, tag, remove }) =>
      remove === true
        ? unwrap(
            await api.POST('/v1/members/{id}/tags/remove', {
              params: { path: { id: memberId } },
              body: { tag },
            }),
          )
        : unwrap(
            await api.POST('/v1/members/{id}/tags', {
              params: { path: { id: memberId } },
              body: { tag },
            }),
          ),
    onSettled: () => {
      invalidate(client, TAG_TOUCHES);
    },
  });
}
