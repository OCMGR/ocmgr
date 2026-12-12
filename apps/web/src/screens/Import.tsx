/** Local proposal editor. Acceptance produces the same persisted config as the CLI. */
import {
  type ColumnProposal,
  proposalFor,
  proposeColumns,
} from '@ocmgr/connector-catalogue/browser';
import { sendCsvUploadBatch } from '@ocmgr/core';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import { useConnections } from '../api/queries/connections.js';
import { useSegments } from '../api/segments.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { csvMappings, importCommands } from '../csv-import.js';
import { useCopyText } from '../lib/clipboard.js';
import { csvHeader, csvUploadBatches } from '../lib/csv-upload.js';
import { Control, Panel } from '../ui/primitives.js';
import { Page, PageHeader } from '../ui/Shell.js';

export function Import() {
  return useCanWrite() ? (
    <ImportForm />
  ) : (
    <p className="p-6 text-muted">View only. An owner can import members.</p>
  );
}

function ImportForm() {
  const copy = useCopyText();
  const selection = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const segments = useSegments();
  const [segment, setSegment] = useState('');
  const [picked, setPicked] = useState<{ name: string; headers: string[] } | null>(null);
  const [proposal, setProposal] = useState<ColumnProposal | null>(null);
  const [path, setPath] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const chosen = useRef<File | null>(null);
  const read = async (file: File) => {
    const current = ++selection.current;
    chosen.current = file;
    setAccepted(false);
    setFailure(null);
    setPicked(null);
    setProposal(null);
    try {
      const headers = await csvHeader(file);
      if (current !== selection.current) return;
      setPicked({ name: file.name, headers });
      setPath(file.name);
      setProposal(proposalFor(csvMappings, headers));
    } catch (err) {
      if (current !== selection.current) return;
      setFailure(err instanceof Error ? err.message : String(err));
    }
  };
  const mapping = csvMappings.find((m) => m.id === proposal?.mapping);
  const stream = proposal?.stream ? mapping?.streams[proposal.stream] : undefined;
  const assigned = new Set(proposal?.columns.flatMap((c) => (c.field ? [c.field] : [])) ?? []);
  const keys = stream?.kind === 'activity' ? stream.actor_from : stream?.external_id.from;
  const duplicate =
    (proposal?.columns.filter((c) => c.field !== null).length ?? 0) !== assigned.size;
  const usable =
    keys?.some((key) => assigned.has(key)) &&
    (stream?.kind !== 'activity' || assigned.has(stream.occurred_at ?? ''));
  const canAccept = Boolean(
    picked && proposal?.mapping && proposal.stream && path.trim() && usable && !duplicate,
  );
  const commands =
    accepted && picked && proposal ? importCommands(path, proposal, segment || undefined) : [];
  return (
    <>
      <PageHeader
        title="Import CSV"
        phoneTitle="Import"
        phoneSummary="A CSV of people, or a Slack export"
        phoneActions={null}
        summary="Your file is read on this device. Only the rows you import are sent to Datum."
      />
      <Page className="min-w-0 max-md:pt-1">
        <div className="flex flex-col items-center gap-3 rounded-more-tile-m border border-dashed border-input-rule bg-panel px-6 py-7 md:contents">
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            className="size-8 text-muted md:hidden"
          >
            <path d="M12 16V3m-5 5 5-5 5 5M4 15v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5" />
          </svg>
          <p className="text-admin-row-m font-medium md:hidden">Choose a file</p>
          <p className="text-center text-cell text-muted md:hidden">
            A CSV from Files, iCloud or Google Drive
          </p>
          <label className="hidden w-max cursor-pointer items-center gap-2.5 rounded-control border border-rule px-3.5 py-2.5 text-base text-ink hover:bg-wash md:flex">
            <input
              ref={fileInput}
              type="file"
              accept=".csv,text/csv"
              className="sr-only"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void read(file);
              }}
            />
            Choose a CSV
          </label>
          <Control
            variant="accent"
            className="min-h-search-m px-5 max-md:rounded-admin-card-m max-md:text-admin-row-m md:hidden"
            onClick={() => fileInput.current?.click()}
          >
            Choose file
          </Control>
        </div>
        <Link
          to="/sources/connect/$kind"
          params={{ kind: 'slack-export' }}
          className="text-base text-accent-text md:hidden"
        >
          Import a Slack export →
        </Link>
        <p className="text-cell text-muted md:hidden">
          Columns are matched for you. You can check them before anything is saved.
        </p>
        {failure && <p role="alert">{failure}</p>}
        {picked && proposal && (
          <>
            <section className="flex min-w-0 flex-col gap-3">
              <h2 className="break-words text-nav font-semibold text-ink">
                {picked.name} · {picked.headers.length} columns
              </h2>
              <p>
                {proposal.mapping
                  ? `Suggested mapping: ${proposal.mapping} / ${proposal.stream} · ${Math.round(proposal.confidence * 100)}% confidence`
                  : 'No confident mapping with a usable key. Choose a mapping and assign a key column.'}
              </p>
              <label>
                Catalogue mapping and stream
                <select
                  className="mt-1 block w-full min-w-0 rounded-control border border-rule bg-wash px-3 py-2"
                  aria-label="Catalogue mapping and stream"
                  value={proposal.mapping ? `${proposal.mapping}/${proposal.stream}` : ''}
                  onChange={(e) => {
                    const [id, name] = e.target.value.split('/');
                    const next = csvMappings.find((m) => m.id === id);
                    const target = name ? next?.streams[name] : undefined;
                    if (!next || !target || !name) return;
                    const columns = proposeColumns(target, picked.headers);
                    setProposal({
                      mapping: next.id,
                      stream: name,
                      confidence: columns.reduce((sum, c) => sum + c.score, 0) / columns.length,
                      columns,
                      fields: Object.keys(target.columns),
                      hint: 'Review the chosen mapping before accepting.',
                    });
                    setAccepted(false);
                  }}
                >
                  <option value="" disabled>
                    Choose a mapping
                  </option>
                  {csvMappings.flatMap((m) =>
                    Object.keys(m.streams).map((name) => (
                      <option key={`${m.id}/${name}`} value={`${m.id}/${name}`}>
                        {m.title} / {name}
                      </option>
                    )),
                  )}
                </select>
              </label>
              <Panel>
                {proposal.columns.map((column, index) => (
                  <div
                    key={column.header}
                    className="flex min-w-0 flex-col items-stretch gap-2 border-b border-rule px-4 py-3 last:border-b-0 md:flex-row md:flex-wrap md:items-baseline md:gap-3 md:py-2"
                  >
                    <span className="min-w-0 grow break-words font-mono text-cell text-ink">
                      {column.header}
                    </span>
                    <span className="text-fine text-muted">
                      {column.edited
                        ? 'Operator edit'
                        : `${column.how} · ${Math.round(column.score * 100)}%`}
                    </span>
                    <select
                      className="max-w-full rounded-control border border-rule bg-wash px-2 py-1 text-fine"
                      aria-label={`Map ${column.header}`}
                      value={column.field ?? ''}
                      disabled={!mapping}
                      onChange={(e) => {
                        setProposal({
                          ...proposal,
                          columns: proposal.columns.map((c, at) =>
                            at === index
                              ? { ...c, field: e.target.value || null, edited: true }
                              : c,
                          ),
                        });
                        setAccepted(false);
                      }}
                    >
                      <option value="">Unmapped (custom value)</option>
                      {proposal.fields.map((field) => (
                        <option key={field} value={field}>
                          {field}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </Panel>
              {duplicate && (
                <p role="alert">
                  Two headers target the same column. Choose one and leave the other unmapped.
                </p>
              )}
              {!usable && (
                <p>
                  A stable identifier column is required; activity streams also need a timestamp.
                </p>
              )}
              <label>
                CSV path on the machine running Datum (terminal import only)
                <input
                  aria-label="CSV path on the machine running Datum"
                  className="block w-full rounded-control border border-rule px-3 py-2"
                  value={path}
                  onChange={(e) => {
                    setPath(e.target.value);
                    setAccepted(false);
                  }}
                />
              </label>
              <Control
                className="max-w-full text-left max-md:whitespace-normal md:w-max"
                disabled={!canAccept}
                onClick={() => setAccepted(true)}
              >
                {/* Once a column is edited it is not the suggestion any more. */}
                {proposal?.columns.some((c) => c.edited)
                  ? 'Use this mapping'
                  : 'Use suggested mapping'}
              </Control>
              <p className="text-fine text-muted">
                You can edit any suggestion before accepting. Unmapped columns remain custom values.
                Accepting does not import rows yet.
              </p>
            </section>
            {accepted && picked && proposal && chosen.current && (
              <BrowserImport file={chosen.current} proposal={proposal} onFailure={setFailure} />
            )}
            {accepted && (
              <section aria-labelledby="terminal-import" className="flex min-w-0 flex-col gap-3">
                <h2 id="terminal-import" className="break-words text-nav font-semibold text-ink">
                  Or import at a terminal
                </h2>
                <p>
                  Replace CONNECTION_ID with the ID from create. Check verify and dry-run reports
                  before running the final ingest command.
                </p>
                <label className="text-base text-ink">
                  Add to segment after terminal import
                  <select
                    aria-label="Add to segment after terminal import"
                    value={segment}
                    onChange={(e) => setSegment(e.target.value)}
                    className="mt-2 block w-full min-w-0 rounded-control border border-rule bg-ground px-2 py-1 md:ml-2 md:mt-0 md:inline-block md:w-auto"
                  >
                    <option value="">No segment</option>
                    {(segments.data?.segments ?? []).map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
                {segments.isError && (
                  <p role="alert" className="text-base text-ink">
                    {segments.error.message}
                  </p>
                )}
                <pre className="overflow-x-auto rounded-panel border border-rule bg-wash px-4 py-3 font-mono text-fine text-ink">
                  {commands.join('\n')}
                </pre>
                <Control
                  onClick={() =>
                    copy(
                      commands.join('\n'),
                      'Copy failed. Select the commands and copy them manually.',
                    )
                  }
                >
                  Copy commands
                </Control>
              </section>
            )}
          </>
        )}
      </Page>
    </>
  );
}

type Proposal = NonNullable<ReturnType<typeof proposalFor>>;

/**
 * Send the accepted file to a browser-upload CSV source in bounded batches, so
 * a hosted workspace can import a CSV without placing a file in the server's
 * import directory. A new source uses the accepted columns plan; an existing
 * source's plan is replaced by this file's before uploading.
 */
function BrowserImport({
  file,
  proposal,
  onFailure,
}: {
  file: File;
  proposal: Proposal;
  onFailure: (message: string | null) => void;
}) {
  const session = useSession();
  const owner = activeWorkspace(session.data)?.role === 'owner';
  const connections = useConnections();
  const client = useQueryClient();
  const uploadable = (connections.data?.connections ?? []).filter(
    (c) => (c.connector ?? c.kind) === 'csv' && c.browserUpload === true,
  );
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [done, setDone] = useState<{ id: string; rows: number; dryRun: boolean } | null>(null);
  if (!owner)
    return (
      <section className="flex flex-col gap-2">
        <h2 className="break-words text-nav font-semibold text-ink">Import into Datum</h2>
        <p className="text-base text-muted">A workspace owner can import this file.</p>
      </section>
    );
  async function upload(dryRun = false) {
    if (!proposal.mapping || !proposal.stream) return;
    setBusy(true);
    setDone(null);
    onFailure(null);
    try {
      setProgress('Reading the file…');
      const batches = await csvUploadBatches(file);
      const plan = [
        {
          file: file.name,
          mapping: proposal.mapping,
          stream: proposal.stream,
          assignments: proposal.columns,
        },
      ];
      let id = target;
      if (dryRun && !id)
        throw new Error('Choose an existing CSV source to validate its saved mapping.');
      if (dryRun) {
        // Validate with the saved plan without editing the source configuration.
      } else if (id) {
        await api
          .PATCH('/v1/connections/{id}', {
            params: { path: { id } },
            body: { config: { columns: plan } },
          })
          .then(unwrap);
      } else {
        const created = unwrap(
          await api.POST('/v1/connections', {
            body: {
              kind: 'csv',
              name: file.name.replace(/\.[^.]+$/, '') || 'CSV upload',
              config: { browserUpload: true, columns: plan },
            },
          }),
        );
        id = created.id;
        setTarget(id);
        void client.invalidateQueries({ queryKey: ['connections'] });
      }
      let rows = 0;
      for (const [index, batch] of batches.entries()) {
        setProgress(`Sending batch ${index + 1} of ${batches.length}…`);
        await sendCsvUploadBatch(batch.rows, batch.batchId, async (part, batchId) => {
          const receipt = unwrap(
            await api.POST('/v1/connections/{id}/csv-upload', {
              params: { path: { id } },
              body: { ...batch, rows: part, batchId, dry_run: dryRun },
            }),
          );
          rows += receipt.rows;
        });
      }
      setProgress('');
      setDone({ id, rows, dryRun });
      void client.invalidateQueries({ queryKey: ['connections'] });
    } catch (error) {
      setProgress('');
      onFailure(error instanceof Error ? error.message : 'The file could not be imported.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <h2 className="break-words text-nav font-semibold text-ink">Import into Datum</h2>
      {uploadable.length > 0 && (
        <label className="text-base text-ink">
          Import into
          <select
            aria-label="Import into"
            value={target}
            disabled={busy}
            onChange={(e) => setTarget(e.target.value)}
            className="mt-2 block w-full min-w-0 rounded-control border border-rule bg-ground px-2 py-1 md:ml-2 md:mt-0 md:inline-block md:w-auto"
          >
            <option value="">A new CSV source</option>
            {uploadable.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <Control
        className="max-w-full text-left max-md:whitespace-normal md:w-max"
        disabled={busy}
        onClick={() => void upload()}
      >
        {busy ? 'Importing…' : 'Import rows'}
      </Control>
      {target && (
        <Control
          className="max-w-full text-left max-md:whitespace-normal md:w-max"
          disabled={busy}
          onClick={() => void upload(true)}
        >
          Validate rows with saved source mapping
        </Control>
      )}
      {progress && <p role="status">{progress}</p>}
      {done && (
        <p role="status">
          {done.dryRun
            ? `${done.rows} rows validated. Nothing saved.`
            : `${done.rows} rows sent. Datum imports them in the background.`}{' '}
          <Link to="/sources/$id" params={{ id: done.id }} className="text-accent-text">
            View the source →
          </Link>
        </p>
      )}
    </section>
  );
}
