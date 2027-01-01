import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { readSlackArchive, type SlackArchive } from '../lib/slack-export.js';
import { sendSlackExportBatch } from '../lib/slack-export-send.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';

export function SlackExportUpload({
  connectionId,
  teamId,
}: {
  connectionId?: string;
  teamId?: string | undefined;
}) {
  const client = useQueryClient();
  const [name, setName] = useState('Slack export');
  const [archive, setArchive] = useState<SlackArchive>();
  const [filename, setFilename] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [completed, setCompleted] = useState(false);
  const saved = useRef(connectionId);
  const savedTeam = useRef(teamId);
  const generation = useRef(0);
  async function choose(file: File | undefined) {
    const current = ++generation.current;
    setArchive(undefined);
    setError('');
    setStatus('');
    setCompleted(false);
    setFilename(file?.name ?? '');
    if (!file) return;
    setBusy(true);
    try {
      const result = await readSlackArchive(file);
      if (current !== generation.current) return;
      if (savedTeam.current && result.teamId !== savedTeam.current)
        throw new Error('This export does not match the connected Slack workspace.');
      setArchive(result);
    } catch (e) {
      if (current === generation.current)
        setError(e instanceof Error ? e.message : 'Could not read this ZIP.');
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  async function upload() {
    if (!archive) return;
    if ((teamId ?? savedTeam.current) && archive.teamId !== (teamId ?? savedTeam.current)) {
      setError('This export does not match the connected Slack workspace.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      let id = saved.current;
      if (!id) {
        const created = unwrap(
          await api.POST('/v1/connections', {
            body: {
              kind: 'slack-export',
              name,
              config: {
                browserUpload: true,
                ...(archive.teamId ? { teamId: archive.teamId } : {}),
              },
            },
          }),
        );
        id = created.id;
        saved.current = id;
        savedTeam.current = archive.teamId;
      } else {
        // Legacy file imports can switch to browser uploads without losing their history.
        await unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id } },
            body: {
              config: {
                browserUpload: true,
                ...(archive.teamId ? { teamId: archive.teamId } : {}),
              },
            },
          }),
        );
      }
      let sent = 0;
      for await (const batch of archive.batches()) {
        setStatus(`Uploading ${++sent} of ${archive.batchCount}…`);
        await sendSlackExportBatch(batch, async (part) =>
          unwrap(
            await api.POST('/v1/connections/{id}/slack-export', {
              params: { path: { id } },
              body: part,
            }),
          ),
        );
      }
      setCompleted(true);
      setArchive(undefined);
      setStatus('Upload complete. Your history is queued for import.');
    } catch (e) {
      setError(
        `${e instanceof Error ? e.message : 'Upload failed.'} Retry this ZIP to continue safely.`,
      );
    } finally {
      setBusy(false);
      void client.invalidateQueries({ queryKey: ['connections'] });
      if (saved.current) void client.invalidateQueries({ queryKey: ['connection', saved.current] });
    }
  }
  return (
    <div className="flex flex-col gap-4 p-5">
      {!connectionId && (
        <Field label="Name">
          <TextInput
            value={name}
            disabled={busy || !!saved.current}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
      )}
      <label className="text-base">
        Slack export ZIP
        <input
          type="file"
          accept=".zip,application/zip"
          disabled={busy}
          onChange={(e) => void choose(e.target.files?.[0])}
          className="mt-2 block w-full text-base file:mr-3 file:rounded-control file:border file:border-input-rule file:bg-wash file:px-3 file:py-2 file:text-ink"
        />
      </label>
      <p className="text-base text-muted">
        Imports people and public-channel activity. Message text is sent for parsing, then discarded
        and never stored. Private conversations are not sent.
      </p>
      <p className="text-base text-muted">
        If the Slack app is already connected, end the export on the day its messages start.
        Messages that both read count twice, and you can’t remove them later.
      </p>
      {archive && (
        <div className="rounded-control bg-wash p-3 text-base">
          <p>
            {archive.people} {archive.people === 1 ? 'person' : 'people'} · {archive.channels}{' '}
            public {archive.channels === 1 ? 'channel' : 'channels'}
          </p>
          {!archive.teamId && (
            <p className="mt-2 text-muted">
              Workspace could not be identified. This import will remain separate from your Slack
              app connection.
            </p>
          )}
        </div>
      )}
      {error && <ErrorLine>{error}</ErrorLine>}
      {status && (
        <p role="status" className="text-base">
          {status}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-4">
        {!completed && (
          <Control
            variant="accent"
            disabled={busy || !archive || !name.trim()}
            onClick={() => void upload()}
          >
            {busy ? (archive ? 'Uploading…' : 'Reading ZIP…') : 'Import ZIP'}
          </Control>
        )}
        {completed && saved.current && (
          <Link
            to="/sources/$id"
            params={{ id: saved.current }}
            className="text-base text-accent-text"
          >
            View import →
          </Link>
        )}
        <a
          href="https://ocmgr.com/docs/sources/slack/#import-a-slack-export"
          target="_blank"
          rel="noreferrer"
          className="text-base text-accent-text"
        >
          Export guide ↗
        </a>
      </div>
      {completed && <p className="text-fine text-muted">{filename}</p>}
    </div>
  );
}
