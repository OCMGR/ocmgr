import { type ReactNode, useId } from 'react';
import { cx } from '../ui/primitives.js';

/** Stack the lanes when the settings navigation leaves too little room. */
export function WarehouseSection({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  const heading = useId();
  return (
    <section
      aria-labelledby={heading}
      className="grid min-w-0 gap-4 @min-[720px]:grid-cols-[232px_minmax(0,1fr)] @min-[720px]:gap-10"
    >
      <div className="flex flex-col gap-1">
        <h3 id={heading} className="text-section font-semibold">
          {title}
        </h3>
        <p className="text-fine leading-[17px] text-muted">{description}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
    </section>
  );
}

/** A fixed illustration. Opening or changing the setting never reads a real member. */
function MergeExample({ snowflake }: { snowflake: boolean }) {
  return (
    <div className="@container overflow-hidden rounded-sheet border border-rule">
      <table className="w-full table-fixed text-left text-fine [overflow-wrap:anywhere]">
        <caption className="sr-only">Example member rows after a merge</caption>
        <thead className="bg-panel text-muted">
          <tr className="h-[34px]">
            <th scope="col" className="w-[30%] px-2 font-medium text-ink @min-[440px]:pl-4">
              After a merge
            </th>
            {['member_id', 'name', 'merged'].map((field) => (
              <th
                key={field}
                scope="col"
                className={cx(
                  'pl-1 font-mono font-normal @min-[440px]:pl-4',
                  field === 'merged' && 'w-[20%]',
                )}
              >
                {snowflake ? field.toUpperCase() : field}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {[
            { label: 'Current profile', id: '42bc…d19a', name: 'Mia Chen', merged: false },
            { label: 'Old ID', id: '29fe…305b', name: null, merged: true },
          ].map((row) => (
            <tr key={row.id} className="h-[38px] border-t border-rule">
              <th scope="row" className="px-2 py-2 text-base font-medium @min-[440px]:pl-4">
                {row.label}
              </th>
              <td className="break-all pl-1 font-mono text-muted @min-[440px]:pl-4">{row.id}</td>
              <td className="pl-1 text-base @min-[440px]:pl-4">
                {row.name ?? <code className="text-fine text-muted">NULL</code>}
              </td>
              <td className="pl-1 font-mono @min-[440px]:pl-4">{String(row.merged)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MemberMergeSettings({
  mapping,
  checked,
  disabled,
  missingTopic,
  changed,
  enabled,
  onChange,
}: {
  mapping: string;
  checked: boolean;
  disabled: boolean;
  missingTopic: boolean;
  changed: boolean;
  enabled: boolean | undefined;
  onChange: (checked: boolean) => void;
}) {
  const hint = useId();
  const error = useId();
  const column = mapping === 'snowflake' ? 'MERGED' : 'merged';
  return (
    <WarehouseSection
      title="Member merges"
      description="Filter out old IDs when counting people. Historical activity keeps its original ID."
    >
      <div className="flex flex-col gap-1">
        <label className="flex items-center gap-2 text-cell font-semibold">
          <input
            className="size-[15px] shrink-0 accent-accent"
            type="checkbox"
            checked={checked}
            disabled={disabled}
            aria-describedby={missingTopic ? `${hint} ${error}` : hint}
            aria-invalid={missingTopic}
            onChange={(e) => onChange(e.target.checked)}
          />
          Mark merged member IDs
        </label>
        <p id={hint} className="pl-[23px] text-fine text-muted">
          Keep the old ID, clear its profile and set <code className="text-ink">{column}</code> to
          true.
        </p>
        {missingTopic && (
          <p role="alert" id={error} className="pl-[23px] text-fine font-medium">
            Select “a merge” above or turn off merge markers to save.
          </p>
        )}
      </div>
      {checked && <MergeExample snowflake={mapping === 'snowflake'} />}
      {(checked || mapping === 's3' || (changed && enabled !== undefined)) && (
        <div className="flex flex-col gap-1.5">
          {checked && mapping !== 's3' && (
            <>
              {changed && <h4 className="text-cell font-semibold">Before you save</h4>}
              <p className="text-cell">
                Existing tables need a nullable Boolean column named{' '}
                <code className="text-fine">{column}</code>
                {mapping === 'bigquery' && (
                  <>
                    {' '}
                    (type <code className="text-fine">BOOL</code>)
                  </>
                )}
                .
              </p>
            </>
          )}
          {mapping === 's3' && (
            <p className="text-cell">
              Use the highest <code className="text-fine">delivery_sequence</code> per ID in this
              sink before filtering. Earlier files stay unchanged.
            </p>
          )}
          {changed && enabled !== undefined && (
            <p role="status" className="text-fine leading-[17px] text-muted">
              {enabled
                ? 'Saving pauses regular writes until you verify the sink. Erasures continue.'
                : 'After saving, verify the sink and switch it on.'}
              {checked && (
                <>
                  <br />
                  Then run Backfill to mark earlier merges.
                </>
              )}
            </p>
          )}
        </div>
      )}
    </WarehouseSection>
  );
}
