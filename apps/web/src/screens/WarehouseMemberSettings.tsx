import { type ReactNode, useId } from 'react';
import { Checkbox } from '../ui/Checkbox.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Table, TableBody, TableHead, TableRow, Td, Th } from '../ui/Table.js';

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
    <Table framed columns="content" label="Example member rows after a merge">
      <TableHead>
        <Th>After a merge</Th>
        {['member_id', 'name', 'merged'].map((field) => (
          <Th key={field} className="font-mono">
            {snowflake ? field.toUpperCase() : field}
          </Th>
        ))}
      </TableHead>
      <TableBody>
        {[
          { label: 'Current profile', id: '42bc…d19a', name: 'Mia Chen', merged: false },
          { label: 'Old ID', id: '29fe…305b', name: null, merged: true },
        ].map((row) => (
          <TableRow key={row.id} density="compact">
            <Td kind="anchor">{row.label}</Td>
            <Td kind="meta" className="font-mono text-fine">
              {row.id}
            </Td>
            <Td>{row.name ?? <code className="text-fine text-muted">NULL</code>}</Td>
            <Td className="font-mono text-fine">{String(row.merged)}</Td>
          </TableRow>
        ))}
      </TableBody>
    </Table>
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
        <Checkbox
          label="Mark merged member IDs"
          checked={checked}
          disabled={disabled}
          aria-describedby={missingTopic ? `${hint} ${error}` : hint}
          aria-invalid={missingTopic}
          onChange={(e) => onChange(e.target.checked)}
        />
        <p id={hint} className="pl-5.5 text-fine text-muted">
          Keep the old ID, clear its profile and set <code className="text-ink">{column}</code> to
          true.
        </p>
        {missingTopic && (
          <ErrorLine id={error} className="pl-5.5">
            Select “a merge” above or turn off merge markers to save.
          </ErrorLine>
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
