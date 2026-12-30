import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { Field, Select } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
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
      <Field label="Form">
        <Select
          aria-label="Form"
          required
          value={form}
          disabled={disabled || discovery.isPending || discovery.isError}
          onChange={(event) => onForm(event.target.value)}
        >
          <option value="">{discovery.isPending ? 'Loading forms…' : 'Choose a form'}</option>
          <HeldOption
            value={form}
            choices={data?.forms.map((item) => item.id) ?? []}
            label={selected?.name ?? form}
            loaded={discovery.isSuccess && detail.isSuccess && !selected}
          />
          {data?.forms.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </Select>
      </Field>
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
        <Field
          label="Email question"
          hint="Without an email question or hidden member ID, each response creates a separate anonymous account. Configure a hidden member ID in advanced settings."
        >
          <Select
            aria-label="Email question"
            value={email}
            disabled={disabled || detail.isFetching}
            onChange={(event) => onEmail(event.target.value)}
          >
            <option value="">Do not use an email question</option>
            <HeldOption
              value={email}
              choices={selected.emailQuestions.map((item) => item.ref)}
              loaded={detail.isSuccess}
              unavailable={`Unavailable question (${email})`}
            />
            {selected.emailQuestions.map((item) => (
              <option key={item.ref} value={item.ref}>
                {item.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <ErrorLine>{detail.error?.message}</ErrorLine>
      <ErrorLine>{discovery.error?.message}</ErrorLine>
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
