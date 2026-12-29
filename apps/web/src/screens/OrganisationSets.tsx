import { ORGANISATION_FIELDS } from '@ocmgr/core/organisation-filter';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import { counted } from '../lib/counted.js';
import { docsUrl } from '../lib/docs.js';
import { dayMonthYear } from '../lib/language.js';
import {
  type BuilderNode,
  filterIsReady,
  type SegmentFieldDescriptor,
  type SegmentFilter,
  toBuilderRoot,
  toFilter,
} from '../lib/segment-filter.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { Tooltip } from '../ui/Tooltip.js';
import { FilterBuilder, problemsOffTheRows } from './FilterBuilder.js';

const fields = ORGANISATION_FIELDS.map((field) => ({
  ...field,
  group: 'organisation',
})) as readonly SegmentFieldDescriptor[];
const initial = { field: 'organisation.members', op: 'gte' as const, value: 3 };
type SetDraft = {
  id?: string;
  name: string;
  root: BuilderNode;
  saved?: boolean;
};

// Keep the criteria for reuse, but start a new preview when leaving an edit.
function newSet(root: BuilderNode): SetDraft {
  return { name: '', root: { ...root } };
}

export function OrganisationSets({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const canWrite = useCanWrite();
  const [open, setOpen] = useState(initiallyOpen);
  const [cursor, setCursor] = useState<string>();
  const [viewId, setViewId] = useState<string>();
  const [memberCursor, setMemberCursor] = useState<string>();
  const [draft, setDraft] = useState<SetDraft>(() => ({ name: '', root: toBuilderRoot(initial) }));
  const { id, name, root } = draft;
  const cache = useQueryClient();
  const filter = toFilter(root);
  const list = useQuery({
    queryKey: ['organisation-sets', cursor],
    enabled: open,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/organisation-sets', {
          params: { query: { limit: 50, ...(cursor ? { cursor } : {}) } },
        }),
      ),
  });
  const check = useMutation({
    mutationFn: async (node: BuilderNode) => {
      const filter = toFilter(node);
      if (!filter) throw new Error('Choose an organization filter.');
      const { count } = unwrap(
        await api.POST('/v1/organisation-sets/preview', { body: { filter } }),
      );
      return { count, filter };
    },
  });
  // Renaming keeps the preview. Editing the filter or opening another set replaces the root.
  const preview = check.variables === root ? check.data : undefined;
  const detail = useQuery({
    queryKey: ['organisation-sets', 'detail', viewId, memberCursor],
    enabled: open && !!viewId,
    queryFn: async () => {
      if (!viewId) throw new Error('Choose an organization set.');
      return unwrap(
        await api.GET('/v1/organisation-sets/{id}', {
          params: {
            path: { id: viewId },
            query: { limit: 50, ...(memberCursor ? { cursor: memberCursor } : {}) },
          },
        }),
      );
    },
  });
  const refresh = useMutation({
    mutationFn: async (setId: string) =>
      unwrap(
        await api.POST('/v1/organisation-sets/{id}/refresh', {
          params: { path: { id: setId } },
          body: {},
        }),
      ),
    onSuccess: async () => {
      await cache.invalidateQueries({ queryKey: ['organisation-sets'] });
    },
  });
  const archive = useMutation({
    mutationFn: async (setId: string) =>
      unwrap(
        await api.DELETE('/v1/organisation-sets/{id}', {
          params: { path: { id: setId } },
        }),
      ),
    onSuccess: async (_result, targetId) => {
      if (viewId === targetId) setViewId(undefined);
      setDraft((current) => (current.id === targetId ? newSet(current.root) : current));
      await cache.invalidateQueries({ queryKey: ['organisation-sets'] });
    },
  });
  const save = useMutation({
    mutationFn: async ({
      draft: { id, name },
      filter,
    }: {
      draft: SetDraft;
      filter: SegmentFilter;
    }) => {
      const body = { name, filter };
      return id
        ? unwrap(await api.PATCH('/v1/organisation-sets/{id}', { params: { path: { id } }, body }))
        : unwrap(await api.POST('/v1/organisation-sets', { body }));
    },
    onSuccess: async (_, { draft: submitted }) => {
      setDraft((current) =>
        current === submitted ? { ...newSet(current.root), saved: true } : current,
      );
      await cache.invalidateQueries({ queryKey: ['organisation-sets'] });
    },
  });
  const problem =
    (check.variables === root ? check.error?.message : undefined) ??
    (save.variables?.draft === draft ? save.error?.message : undefined);
  return (
    <section className="border-b border-rule px-6 py-3" aria-label="Organization sets">
      <Control onClick={() => setOpen(!open)} aria-expanded={open}>
        Organization sets
      </Control>
      {open && (
        <div className="space-y-4 py-4">
          <Tooltip
            content="Saved company criteria, with your team excluded; time-based filters refresh hourly."
            docsHref={docsUrl('members/organisations')}
          >
            <span className="text-fine text-muted">Saved sets</span>
          </Tooltip>
          {list.isPending && <p>Loading sets…</p>}
          <ErrorLine>{list.error?.message}</ErrorLine>
          {list.data?.sets.length === 0 && <p>No organization sets yet.</p>}
          <ul className="space-y-2">
            {list.data?.sets.map((set) => (
              <li key={set.id} className="flex flex-wrap items-center gap-3">
                <span>
                  {set.name} · {counted(set.organisationCount, 'organization')}
                  {set.evaluatedAt ? '' : ' · refresh pending'}
                </span>
                <Control
                  onClick={() => {
                    setViewId(set.id);
                    setMemberCursor(undefined);
                  }}
                >
                  View {set.name}
                </Control>
                {canWrite && (
                  <>
                    <Control
                      onClick={() => {
                        setDraft({
                          id: set.id,
                          name: set.name,
                          root: toBuilderRoot(set.filter as SegmentFilter),
                        });
                      }}
                    >
                      Edit {set.name}
                    </Control>
                    <Control disabled={refresh.isPending} onClick={() => refresh.mutate(set.id)}>
                      Refresh {set.name}
                    </Control>
                    <Control disabled={archive.isPending} onClick={() => archive.mutate(set.id)}>
                      Archive {set.name}
                    </Control>{' '}
                  </>
                )}
              </li>
            ))}
          </ul>
          <ErrorLine>{refresh.error?.message}</ErrorLine>
          <ErrorLine>{archive.error?.message}</ErrorLine>
          {refresh.isSuccess && <p role="status">Organization set refreshed.</p>}
          {archive.isSuccess && <p role="status">Organization set archived.</p>}
          {viewId && (
            <section aria-label="Set membership" className="space-y-2">
              {detail.isPending && <p>Loading membership…</p>}
              <ErrorLine>{detail.error?.message}</ErrorLine>
              {detail.data && (
                <>
                  <h3>{detail.data.set.name} · current membership</h3>
                  {detail.data.organisations.length === 0 && <p>No organizations in this set.</p>}
                  <ul>
                    {detail.data.organisations.map((org) => (
                      <li key={org.organisationId}>
                        <Link to="/organisations/$key" params={{ key: org.organisationId }}>
                          {org.name ?? org.key ?? 'Unnamed organization'}
                        </Link>{' '}
                        · entered {dayMonthYear(org.enteredAt)}
                      </li>
                    ))}
                  </ul>
                  {memberCursor && (
                    <Control onClick={() => setMemberCursor(undefined)}>
                      First membership page
                    </Control>
                  )}
                  {detail.data.nextCursor && (
                    <Control onClick={() => setMemberCursor(detail.data?.nextCursor ?? undefined)}>
                      More organizations
                    </Control>
                  )}
                </>
              )}
              <Control onClick={() => setViewId(undefined)}>Close membership</Control>
            </section>
          )}
          {cursor && <Control onClick={() => setCursor(undefined)}>First page</Control>}
          {list.data?.nextCursor && (
            <Control onClick={() => setCursor(list.data?.nextCursor ?? undefined)}>
              More sets
            </Control>
          )}
          {canWrite && (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (preview && name.trim() && !save.isPending)
                  save.mutate({ draft, filter: preview.filter });
              }}
            >
              <h3 className="font-semibold">
                {id ? 'Edit organization set' : 'Create organization set'}
              </h3>
              <Field label="Set name">
                <TextInput
                  value={name}
                  maxLength={200}
                  onChange={(event) =>
                    setDraft({ ...draft, name: event.target.value, saved: false })
                  }
                  required
                />
              </Field>
              <FilterBuilder
                root={root}
                fields={fields}
                onChange={(root) => setDraft({ ...draft, root, saved: false })}
                error={problem}
              />
              <ErrorLine>{problemsOffTheRows(problem, root)}</ErrorLine>
              <div className="flex gap-2">
                <Control
                  disabled={!filter || !filterIsReady(filter) || check.isPending}
                  onClick={() => check.mutate(root)}
                >
                  Preview set
                </Control>
                <Control type="submit" disabled={!name.trim() || !preview || save.isPending}>
                  Save set
                </Control>
                {id && (
                  <Control
                    onClick={() => {
                      setDraft(newSet(root));
                    }}
                  >
                    New set
                  </Control>
                )}
              </div>
              {preview && <p role="status">{preview.count} organizations match.</p>}
              {draft.saved && <p role="status">Organization set saved.</p>}
            </form>
          )}
        </div>
      )}
    </section>
  );
}
