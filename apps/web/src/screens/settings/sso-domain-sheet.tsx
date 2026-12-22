import { useState } from 'react';
import { type SsoDomain, useAddSsoDomain, useVerifySsoDomain } from '../../api/sso.js';
import { CopyField } from '../../ui/Copy.js';
import { Field, inputClass } from '../../ui/Field.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control, cx } from '../../ui/primitives.js';
import { ResultDot } from '../../ui/StatusDot.js';
import { message } from './shared.js';
import { SsoSteps } from './sso-shared.js';

export function SsoDomainSheet({
  initial,
  domains,
  onClose,
}: {
  initial?: SsoDomain | undefined;
  domains: SsoDomain[];
  onClose: () => void;
}) {
  const [domain, setDomain] = useState(initial?.domain ?? '');
  const [record, setRecord] = useState(initial);
  const [editing, setEditing] = useState(!initial);
  const [checked, setChecked] = useState<Date | null>(null);
  const add = useAddSsoDomain();
  const verify = useVerifySsoDomain();
  const current = domains.find((d) => d.domain === record?.domain) ?? record;
  const verified = current?.status === 'verified';
  const step = editing ? 0 : verified ? 2 : 1;
  const busy = add.isPending || verify.isPending;
  return (
    <Overlay side title="Add domain" onClose={onClose}>
      <p className="-mt-2 text-fine text-muted">Prove you own it with one DNS record.</p>
      <SsoSteps labels={['Domain', 'Add the record', 'Verified']} step={step} />
      {editing ? (
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const result = await add.mutateAsync(domain.trim());
              const row = result.domains.find(
                (d) => d.domain === new URL(`https://${domain.trim()}`).hostname,
              );
              if (row) {
                setRecord(row);
                setEditing(false);
                setChecked(null);
                verify.reset();
              }
            } catch {
              /* Render the API message below. */
            }
          }}
        >
          <Field label="Domain">
            <input
              required
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="acme.com"
              className={cx(inputClass, 'w-full')}
            />
          </Field>
          {add.isError && (
            <p role="alert" className="text-fine text-ink">
              {message(add.error)}
            </p>
          )}
          <Control
            type="submit"
            variant="accent"
            className="self-end"
            disabled={busy || !domain.trim()}
          >
            {add.isPending ? 'Adding…' : 'Continue'}
          </Control>
        </form>
      ) : (
        current && (
          <>
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-row font-medium" title={current.domain}>
                {current.domain}
              </span>
              {!verified && (
                <Control variant="ghost" onClick={() => setEditing(true)}>
                  Change
                </Control>
              )}
            </div>
            {verified ? (
              <div className="rounded-sheet border border-rule p-4">
                <ResultDot tone="healthy">Verified</ResultDot>
                <p className="mt-2 text-fine text-muted">
                  You can now use {current.domain} for single sign-on.
                </p>
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-4">
                  <div>
                    <h3 className="text-base font-semibold">Add this TXT record</h3>
                    <p className="mt-1 text-fine text-muted">
                      At your DNS provider, add one TXT record with this name and value.
                    </p>
                  </div>
                  <CopyField label="Name" value={current.txt.name} />
                  <CopyField label="Value" value={current.txt.value} />
                </div>
                <div className="flex flex-col gap-3 rounded-sheet bg-panel p-4">
                  <p className="text-base">Waiting for DNS. This can take a few minutes.</p>
                  {checked && (
                    <p className="text-fine text-muted">
                      Last checked at{' '}
                      {checked.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.
                    </p>
                  )}
                  <Control
                    variant="accent"
                    className="self-start"
                    disabled={busy}
                    onClick={async () => {
                      try {
                        const result = await verify.mutateAsync(current.domain);
                        setRecord(result.domains.find((d) => d.domain === current.domain));
                      } catch {
                        /* Render the API message below. */
                      } finally {
                        setChecked(new Date());
                      }
                    }}
                  >
                    {verify.isPending ? 'Checking…' : 'Check now'}
                  </Control>
                  {verify.isError && (
                    <p role="alert" className="text-fine text-muted">
                      {message(verify.error)}
                    </p>
                  )}
                </div>
              </>
            )}
          </>
        )
      )}
      <div className="mt-auto flex items-center justify-between gap-4 border-t border-rule pt-4">
        <p className="text-fine text-muted">
          You can close this. Datum keeps checking while Security is open.
        </p>
        <Control onClick={onClose}>Done</Control>
      </div>
    </Overlay>
  );
}
