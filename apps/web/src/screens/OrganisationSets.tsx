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
export function OrganisationSets({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const canWrite = useCanWrite();
  const [open, setOpen] = useState(initiallyOpen);
  const [cursor, setCursor] = useState<string>();
  const [id, setId] = useState<string>();
  const [viewId, setViewId] = useState<string>();
  const [memberCursor, setMemberCursor] = useState<string>();
  const [name, setName] = useState('');
  const [root, setRoot] = useState<BuilderNode>(() => toBuilderRoot(initial));
  const [preview, setPreview] = useState<{ count: number; filter: string } | null>(null);
  const cache = useQueryClient();
  const filter = toFilter(root);
  const encoded = JSON.stringify(filter);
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
    mutationFn: async () => {
      if (!filter) throw new Error('Choose an organization filter.');
      const result = unwrap(await api.POST('/v1/organisation-sets/preview', { body: { filter } }));
      return { ...result, filter: encoded };
    },
    onSuccess: setPreview,
  });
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
      if (id === targetId) {
        setId(undefined);
        setName('');
        setPreview(null);
      }
      await cache.invalidateQueries({ queryKey: ['organisation-sets'] });
    },
  });
  const save = useMutation({
    mutationFn: async () => {
      if (!filter || preview?.filter !== encoded)
        throw new Error('Preview this filter before saving.');
      const body = { name, filter };
      return id
        ? unwrap(await api.PATCH('/v1/organisation-sets/{id}', { params: { path: { id } }, body }))
        : unwrap(await api.POST('/v1/organisation-sets', { body }));
    },
    onSuccess: async () => {
      setId(undefined);
      setName('');
      setPreview(null);
      await cache.invalidateQueries({ queryKey: ['organisation-sets'] });
    },
  });
  const problem = check.error?.message ?? save.error?.message;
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
                        setId(set.id);
                        setName(set.name);
                        setRoot(toBuilderRoot(set.filter as SegmentFilter));
                        setPreview(null);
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
                save.mutate();
              }}
            >
              <h3 className="font-semibold">
                {id ? 'Edit organization set' : 'Create organization set'}
              </h3>
              <Field label="Set name">
                <TextInput
                  value={name}
                  maxLength={200}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </Field>
              <FilterBuilder root={root} fields={fields} onChange={setRoot} error={problem} />
              <ErrorLine>{problemsOffTheRows(problem, root)}</ErrorLine>
              <div className="flex gap-2">
                <Control
                  disabled={!filter || !filterIsReady(filter) || check.isPending}
                  onClick={() => check.mutate()}
                >
                  Preview set
                </Control>
                <Control
                  type="submit"
                  disabled={!name.trim() || preview?.filter !== encoded || save.isPending}
                >
                  Save set
                </Control>
                {id && (
                  <Control
                    onClick={() => {
                      setId(undefined);
                      setName('');
                      setPreview(null);
                    }}
                  >
                    New set
                  </Control>
                )}
              </div>
              {preview?.filter === encoded && (
                <p role="status">{preview.count} organizations match.</p>
              )}
              {save.isSuccess && <p role="status">Organization set saved.</p>}
            </form>
          )}
        </div>
      )}
    </section>
  );
}
