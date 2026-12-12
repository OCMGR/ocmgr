import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { Control } from '../ui/primitives.js';

interface Discovery {
  forms: { id: string; name: string }[];
  page: number;
  hasMore: boolean;
  form?: { id: string; name: string; emailQuestions: { ref: string; name: string }[] };
}

export function TypeformFields({
  id,
  form,
  email,
  disabled,
  onForm,
  onEmail,
}: {
  id: string;
  form: string;
  email: string;
  disabled: boolean;
  onForm: (value: string) => void;
  onEmail: (value: string) => void;
}) {
  const [page, setPage] = useState(1);
  const discovery = useQuery({
    queryKey: ['typeform-setup', id, page],
    retry: false,
    queryFn: async ({ signal }) => {
      const result = unwrap(
        await api.GET('/v1/connections/{id}/discover', {
          signal,
          headers: { 'X-OCMGR-Evaluation-Intent': 'evaluate' },
          params: { path: { id }, query: { page } },
        }),
      );
      return result.details as unknown as Discovery;
    },
  });
  // Keep the form list usable if a saved form was deleted or its access changed.
  const detail = useQuery({
    queryKey: ['typeform-form', id, form],
    enabled: !!form,
    retry: false,
    queryFn: async ({ signal }) => {
      const result = unwrap(
        await api.GET('/v1/connections/{id}/discover', {
          signal,
          headers: { 'X-OCMGR-Evaluation-Intent': 'evaluate' },
          params: { path: { id }, query: { resource_id: form } },
        }),
      );
      return (result.details as unknown as Discovery).form;
    },
  });
  const data = discovery.data;
  const selected = detail.data;
  return (
    <div className="flex flex-col gap-4">
      <label className="flex flex-col gap-1.5 text-base">
        Form
        <select
          aria-label="Form"
          required
          value={form}
          disabled={disabled || discovery.isPending || discovery.isError}
          onChange={(event) => onForm(event.target.value)}
          className="rounded-control border border-rule bg-ground px-3 py-2"
        >
          <option value="">{discovery.isPending ? 'Loading forms…' : 'Choose a form'}</option>
          {form && !data?.forms.some((item) => item.id === form) && (
            <option value={form}>{selected?.name ?? form}</option>
          )}
          {data?.forms.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      {(page > 1 || data?.hasMore) && (
        <div className="flex items-center gap-3">
          <Control
            type="button"
            disabled={disabled || discovery.isFetching || page === 1}
            onClick={() => setPage(page - 1)}
          >
            Previous forms
          </Control>
          <span className="text-fine">Page {page}</span>
          <Control
            type="button"
            disabled={disabled || discovery.isFetching || !data?.hasMore}
            onClick={() => setPage(page + 1)}
          >
            More forms
          </Control>
        </div>
      )}
      {data && data.forms.length === 0 && (
        <p className="text-base text-muted">
          No forms found. Create a form in Typeform, then refresh.
        </p>
      )}
      {form && selected && (
        <label className="flex flex-col gap-1.5 text-base">
          Email question
          <select
            aria-label="Email question"
            value={email}
            disabled={disabled || detail.isFetching}
            onChange={(event) => onEmail(event.target.value)}
            className="rounded-control border border-rule bg-ground px-3 py-2"
          >
            <option value="">Do not use an email question</option>
            {email && !selected.emailQuestions.some((item) => item.ref === email) && (
              <option value={email}>Unavailable question ({email})</option>
            )}
            {selected.emailQuestions.map((item) => (
              <option key={item.ref} value={item.ref}>
                {item.name}
              </option>
            ))}
          </select>
          <span className="text-fine text-muted">
            Without an email question or hidden member ID, each response creates a separate
            anonymous account. Configure a hidden member ID in advanced settings.
          </span>
        </label>
      )}
      {detail.error && <p role="alert">{detail.error.message}</p>}
      {discovery.error && <p role="alert">{discovery.error.message}</p>}
      <Control
        type="button"
        disabled={disabled || discovery.isFetching}
        onClick={() => {
          void discovery.refetch();
          if (form) void detail.refetch();
        }}
      >
        Refresh forms
      </Control>
    </div>
  );
}
