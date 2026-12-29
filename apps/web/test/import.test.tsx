import { proposalFor } from '@ocmgr/connector-catalogue/browser';
import { CSV_UPLOAD_MAX_BATCH_BYTES } from '@ocmgr/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { csvMappings, csvMappingsFrom, importCommands, shellQuote } from '../src/csv-import.js';
import { csvUploadBatches } from '../src/lib/csv-upload.js';
import { deferredResponse, mountAt } from './render.js';

async function choose(content: string, name = 'contacts.csv') {
  const file = new File([content], name, { type: 'text/csv' });
  fireEvent.change(await screen.findByLabelText('Choose a CSV'), { target: { files: [file] } });
  await waitFor(() => expect(screen.getByText(new RegExp(`${name} ·`))).toBeInTheDocument());
  return file;
}
describe('Import column proposal', () => {
  it('keeps the import commands visible when the browser denies copying', async () => {
    const { user } = mountAt('/import');
    await choose('email,full_name\nada@example.test,Ada\n');
    await user.click(screen.getByText('Use suggested mapping'));
    const commandBlock = screen.getByText(/ocmgr connection create/, { selector: 'pre' });
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('denied'));
    await user.click(screen.getByRole('button', { name: 'Copy commands' }));
    expect(await screen.findByText('Could not copy. Select the text and copy it.')).toBeVisible();
    expect(commandBlock).toBeVisible();
  });
  it('allows a correction before explicit acceptance, and revokes acceptance on another edit', async () => {
    mountAt('/import');
    await choose('mail,Full Nme,Employer\nada@example.test,Ada,Acme\n');
    expect(screen.getByText(/Suggested mapping: commonroom-upload/)).toBeInTheDocument();
    expect(screen.getByText(/fuzzy ·/)).toBeInTheDocument();
    expect(screen.queryByText('Copy commands')).not.toBeInTheDocument();
    expect(screen.getByText('Use suggested mapping')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Map Full Nme'), { target: { value: '' } });
    // Edited, it is no longer the suggestion.
    expect(screen.queryByText('Use suggested mapping')).toBeNull();
    fireEvent.click(screen.getByText('Use this mapping'));
    expect(screen.getByText('Copy commands')).toBeInTheDocument();
    const commands = document.querySelector('pre')?.textContent;
    expect(commands).toContain('ocmgr connection create --kind csv --config');
    expect(commands).toContain('ocmgr ingest CONNECTION_ID --dry-run --json');
    expect(commands).toContain('"header":"Full Nme","field":null');
    expect(commands).not.toContain('pipeline ingest');
    fireEvent.change(screen.getByLabelText('CSV path on the machine running Datum'), {
      target: { value: '/data/new.csv' },
    });
    expect(screen.queryByText('Copy commands')).not.toBeInTheDocument();
  });
  it('parses quoted headers and BOM without splitting a comma inside a name', async () => {
    mountAt('/import');
    await choose('\ufeffEmail,"Full, Name",Company\nada@example.test,Ada,Acme\n');
    expect(screen.getByText('contacts.csv · 3 columns')).toBeInTheDocument();
    expect(screen.getByLabelText('Map Full, Name')).toHaveValue('full_name');
  });
  it('refuses acceptance without a key and can recover through manual field selection', async () => {
    mountAt('/import');
    await choose('Full Name,Reference\nAda,ada@example.test\n');
    expect(screen.getByText('Use suggested mapping')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Catalogue mapping and stream'), {
      target: { value: 'commonroom-upload/contacts' },
    });
    fireEvent.change(screen.getByLabelText('Map Reference'), { target: { value: 'email' } });
    expect(screen.getByText('Use this mapping')).toBeEnabled();
  });
  it('says which unmapped columns an activity file leaves out', async () => {
    mountAt('/import');
    await choose(
      'contact_token,activity_timestamp,activity_type,service_name,url,title,message_text\n' +
        'ct_1,2026-08-01T10:04:00.000Z,slack_message,slack,https://example.test/1,Builds,hello\n',
      'activities.csv',
    );
    fireEvent.change(screen.getByLabelText('Catalogue mapping and stream'), {
      target: { value: 'commonroom-export/activities' },
    });
    for (const header of ['title', 'message_text'])
      fireEvent.change(screen.getByLabelText(`Map ${header}`), { target: { value: '' } });
    expect(screen.getByLabelText('Map message_text')).toHaveDisplayValue('Unmapped (left out)');
    expect(screen.getByLabelText('Map title')).toHaveDisplayValue('Unmapped (kept if short)');
    expect(screen.getByText(/they could hold message text/)).toBeVisible();
  });
  it('does not accept duplicate assignments', async () => {
    mountAt('/import');
    await choose('Email,Full Name,Company\nada@example.test,Ada,Acme\n');
    fireEvent.change(screen.getByLabelText('Map Full Name'), { target: { value: 'email' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Two headers target the same column');
    expect(screen.getByText('Use this mapping')).toBeDisabled();
  });
  it('quotes generated arguments as shell literals and includes the full saved plan', () => {
    const proposal = proposalFor(csvMappings, ['mail', 'Full Name']);
    const path = "/data/O'Brien $(printf unsafe).csv";
    const commands = importCommands(path, proposal);
    expect(commands[0]).toContain("O'\\''Brien $(printf unsafe).csv");
    expect(commands[0]).toContain('"assignments":');
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
  });
});

it('ignores arbitrary non-mapping catalogue YAML and non-CSV mappings', () => {
  const csv = csvMappings[0];
  expect(csv).toBeDefined();
  expect(
    csvMappingsFrom({
      'invalid.yaml': 'mapping: [unterminated',
      'another-policy.yaml': 'version: 1\nentries: [one, two]',
      'empty.yaml': '',
      'csv.yaml': JSON.stringify(csv),
      'json.yaml': JSON.stringify({ ...csv, format: 'json' }),
    }),
  ).toEqual([csv]);
});

it('prepares an explicit add-to-segment step after CSV ingest, with shell-safe names', () => {
  const proposal = proposalFor(csvMappings, ['mail', 'Full Nme', 'Employer']);
  const commands = importCommands('contacts.csv', proposal, "O'Brien");
  expect(commands.at(-2)).toBe(
    "ocmgr segments add 'O'\\''Brien' --connection CONNECTION_ID --json",
  );
  expect(commands.at(-1)).toContain('ocmgr segments status');
  expect(commands.indexOf('ocmgr ingest CONNECTION_ID --json')).toBeLessThan(commands.length - 2);
});

// A hosted workspace imports a CSV from the browser; the file does not
// need to be copied to the server.
it('imports an accepted file from the browser into a new upload CSV source', async () => {
  const { HttpResponse, http } = await import('msw');
  const { recorded, server } = await import('./server.js');
  const uploads: unknown[] = [];
  server.use(
    http.post('/v1/connections/:id/csv-upload', async ({ request }) => {
      const body = (await request.json()) as { rows: string[][] };
      uploads.push(body);
      return HttpResponse.json(
        {
          inbound_event_id: '00000000-0000-4000-8000-000000000001',
          duplicate: false,
          rows: body.rows.length,
          accounts: body.rows.length,
        },
        { status: 202 },
      );
    }),
  );
  const content =
    'Email,Full Name,Company\nada@example.test,Ada,Acme\ncleo@example.test,Cleo,Contoso\n';
  mountAt('/import');
  await choose(content);
  expect(screen.queryByRole('combobox', { name: /segment/i })).toBeNull();
  fireEvent.click(screen.getByText('Use suggested mapping'));
  const terminal = screen.getByRole('region', { name: 'Or import at a terminal' });
  const picker = within(terminal).getByRole('combobox', {
    name: 'Add to segment after terminal import',
  });
  const segment = await within(picker).findByRole<HTMLOptionElement>('option', {
    name: 'Champions',
  });
  fireEvent.change(picker, { target: { value: segment.value } });
  expect(terminal).toHaveTextContent(
    `ocmgr segments add '${segment.value}' --connection CONNECTION_ID`,
  );
  const upload = screen.getByRole('button', { name: 'Import rows' });
  expect(terminal).not.toContainElement(upload);
  fireEvent.click(upload);
  expect(await screen.findByText(/2 rows sent/)).toBeInTheDocument();
  const created = recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections');
  expect(created?.body).toMatchObject({
    kind: 'csv',
    name: 'contacts',
    config: {
      browserUpload: true,
      columns: [{ file: 'contacts.csv', mapping: 'commonroom-upload' }],
    },
  });
  expect(recorded.some((r) => r.path.includes('/segments/') && r.method === 'POST')).toBe(false);
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toMatchObject({
    file: 'contacts.csv',
    headers: ['Email', 'Full Name', 'Company'],
    rows: [
      ['ada@example.test', 'Ada', 'Acme'],
      ['cleo@example.test', 'Cleo', 'Contoso'],
    ],
  });
  expect((uploads[0] as { batchId: string }).batchId).toMatch(/^[a-f0-9]{64}$/);
});

it.each([false, true])(
  'refreshes the source after a browser upload (still processing on arrival: %s)',
  async (pending) => {
    const { HttpResponse, http } = await import('msw');
    const { server } = await import('./server.js');
    let complete = false;
    const checks: URLSearchParams[] = [];
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              id: 'created-source',
              name: 'contacts',
              kind: 'csv',
              connector: 'csv',
              browserUpload: true,
              status: 'active',
              direction: 'source',
              health: { state: complete ? 'healthy' : 'never' },
              identityCount: complete ? 2 : 0,
            },
          ],
        }),
      ),
      http.post('/v1/connections/:id/csv-upload', () =>
        HttpResponse.json(
          {
            inbound_event_id: '00000000-0000-4000-8000-000000000001',
            duplicate: false,
            rows: 2,
            accounts: 2,
          },
          { status: 202 },
        ),
      ),
      http.get('/v1/inbound', ({ request }) => {
        checks.push(new URL(request.url).searchParams);
        complete = !pending || checks.length > 1;
        return HttpResponse.json({ events: complete ? [] : [{ status: 'received' }] });
      }),
    );
    const { user } = mountAt('/import');
    await choose('Email,Full Name\nada@example.test,Ada\ncleo@example.test,Cleo\n');
    await user.click(screen.getByText('Use suggested mapping'));
    await user.click(screen.getByRole('button', { name: 'Import rows' }));
    await user.click(await screen.findByRole('link', { name: /View the source/ }));
    const summary = await screen.findByTestId('source-summary');
    if (pending) await waitFor(() => expect(summary).toHaveTextContent('Importing…'));
    await waitFor(() => expect(summary).toHaveTextContent('2 accounts'), { timeout: 4000 });
    expect(summary).toHaveTextContent('Connected');
    expect(checks[0]?.get('connection')).toBe('created-source');
    expect(checks[0]?.get('status')).toBe('received');
    expect(checks).toHaveLength(pending ? 2 : 1);
  },
);

it('saves and uploads the same complete header across a quoted multiline UTF-8 boundary', async () => {
  const { HttpResponse, http } = await import('msw');
  const { recorded, server } = await import('./server.js');
  let uploaded: string[] | undefined;
  server.use(
    http.post('/v1/connections/:id/csv-upload', async ({ request }) => {
      const batch = (await request.json()) as { headers: string[]; rows: string[][] };
      uploaded = batch.headers;
      return HttpResponse.json({ rows: batch.rows.length }, { status: 202 });
    }),
  );
  const headers = ['Email', 'Full Name', 'Company'];
  const prefix = `${headers.join(',')},`;
  // First chunk ends partway through a three-byte character inside a quoted
  // field. Blank lines are valid before CSV headers and do not consume columns.
  const leading = `\ufeff${'\n'.repeat(65_536 - new TextEncoder().encode(prefix).length - 5)}`;
  const quoted = '名,"billing"\nregion';
  const content = `${leading}${prefix}"名,""billing""\nregion",Last\nada@example.test,Ada,Acme,west,yes`;
  const complete = [...headers, quoted, 'Last'];
  mountAt('/import');
  await choose(content);
  fireEvent.click(screen.getByRole('button', { name: 'Use suggested mapping' }));
  fireEvent.click(screen.getByRole('button', { name: 'Import rows' }));
  expect(await screen.findByText(/1 row sent/)).toBeInTheDocument();
  expect(uploaded).toEqual(complete);
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/connections')?.body,
  ).toMatchObject({
    config: { columns: [{ assignments: complete.map((header) => ({ header })) }] },
  });
});

it('reads the full unquoted header before offering a plan', async () => {
  // A truncated plain header is itself syntactically valid CSV.
  const head = 'Email,';
  const leading = '\n'.repeat(65_536 - head.length - 3);
  mountAt('/import');
  await choose(`${leading}${head}Company,Last\nada@example.test,Acme,yes`);
  expect(screen.getByLabelText('Map Company')).toBeInTheDocument();
  expect(screen.getByLabelText('Map Last')).toBeInTheDocument();
});

it.each([
  { header: `Email,${'x'.repeat(1001)}`, message: /1,000 characters/ },
  { header: Array.from({ length: 513 }, (_, i) => `field${i}`).join(','), message: /512 columns/ },
  { header: 'Email,Company,Email', message: /Repeated header names/ },
  { header: 'Email,"unfinished', message: /Quote Not Closed/i },
])(
  'refuses invalid headers before a source can be created or edited ($message)',
  async ({ header, message }) => {
    const { recorded } = await import('./server.js');
    mountAt('/import');
    fireEvent.change(await screen.findByLabelText('Choose a CSV'), {
      target: { files: [new File([`${header}\n`], 'contacts.csv')] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByRole('button', { name: 'Use suggested mapping' })).toBeNull();
    expect(
      recorded.some(
        (r) => ['POST', 'PATCH'].includes(r.method) && r.path.startsWith('/v1/connections'),
      ),
    ).toBe(false);
  },
);

const csvSource = {
  id: 'csv-existing',
  name: 'Saved CSV',
  kind: 'csv',
  connector: 'csv',
  browserUpload: true,
};

it('keeps browser mapping and target independent of the terminal path', async () => {
  const { HttpResponse, http } = await import('msw');
  const { server } = await import('./server.js');
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [csvSource] })));
  const { user } = mountAt('/import');
  await choose('Email,Full Name\nada@example.test,Ada\n');
  const path = screen.getByLabelText('CSV path on the machine running Datum');
  await user.clear(path);
  const accept = screen.getByRole('button', { name: 'Use suggested mapping' });
  await user.click(accept);
  expect(screen.queryByText('Copy commands')).toBeNull();
  const picker = await screen.findByLabelText('Import into');
  await user.selectOptions(picker, csvSource.id);
  fireEvent.change(path, { target: { value: '/tmp/contacts.csv' } });
  expect(screen.getByLabelText('Import into')).toHaveValue(csvSource.id);
  await user.click(accept);
  expect(screen.getByText(/ocmgr connection create/, { selector: 'pre' })).toHaveTextContent(
    '/tmp/contacts.csv',
  );
  expect(screen.getByLabelText('Import into')).toHaveValue(csvSource.id);
});

it('requires a new choice when the selected source stops accepting browser uploads', async () => {
  const { HttpResponse, http } = await import('msw');
  const { server, recorded } = await import('./server.js');
  let connections = [csvSource];
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections })));
  const { user, queryClient } = mountAt('/import');
  await choose('Email,Full Name\nada@example.test,Ada\n');
  await user.click(screen.getByRole('button', { name: 'Use suggested mapping' }));
  const picker = await screen.findByLabelText('Import into');
  await user.selectOptions(picker, csvSource.id);
  connections = [{ ...csvSource, browserUpload: false }];
  await act(() => queryClient.refetchQueries({ queryKey: ['connections'] }));
  const upload = screen.getByRole('button', { name: 'Import rows' });
  await waitFor(() => expect(upload).toBeDisabled());
  expect(picker).toHaveDisplayValue(/Source unavailable/);
  expect(
    screen.getByRole('button', { name: 'Validate rows with saved source mapping' }),
  ).toBeDisabled();
  await user.click(upload);
  expect(recorded.some((r) => r.path.startsWith('/v1/connections') && r.method !== 'GET')).toBe(
    false,
  );
  await user.selectOptions(picker, '');
  expect(upload).toBeEnabled();
});

it('rechecks the selected CSV source after reading the file and before writing its plan', async () => {
  const { HttpResponse, http } = await import('msw');
  const { server, recorded } = await import('./server.js');
  let connections = [csvSource];
  server.use(http.get('/v1/connections', () => HttpResponse.json({ connections })));
  const { user, queryClient } = mountAt('/import');
  const file = await choose('Email,Full Name\nada@example.test,Ada\n');
  await user.click(screen.getByText('Use suggested mapping'));
  await user.selectOptions(await screen.findByLabelText('Import into'), csvSource.id);
  const gate = deferredResponse();
  const read = file.arrayBuffer.bind(file);
  vi.spyOn(file, 'arrayBuffer').mockImplementationOnce(async () => {
    await gate.promise;
    return read();
  });
  await user.click(screen.getByRole('button', { name: 'Import rows' }));
  expect(file.arrayBuffer).toHaveBeenCalled();
  connections = [];
  await act(() => queryClient.refetchQueries({ queryKey: ['connections'] }));
  gate.resolve();
  expect(await screen.findByText(/selected CSV source is no longer available/)).toBeVisible();
  expect(recorded.some((r) => r.path.startsWith('/v1/connections') && r.method !== 'GET')).toBe(
    false,
  );
});

it('keeps a delayed validation failure with its original file', async () => {
  const { HttpResponse, http } = await import('msw');
  const { server } = await import('./server.js');
  const gate = deferredResponse(),
    sent = deferredResponse();
  let started = false;
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [csvSource] })),
    http.post('/v1/connections/:id/csv-upload', async () => {
      started = true;
      await gate.promise;
      return HttpResponse.json(
        { error: { code: 'USAGE', message: 'Old file failed' } },
        { status: 400 },
      );
    }),
  );
  const onResponse = ({ request }: { request: Request }) => {
    if (request.url.endsWith('/csv-upload')) sent.resolve();
  };
  server.events.on('response:mocked', onResponse);
  try {
    const { user } = mountAt('/import');
    await choose('Email,Full Name\nada@example.test,Ada\n');
    await user.click(screen.getByText('Use suggested mapping'));
    await user.selectOptions(await screen.findByLabelText('Import into'), csvSource.id);
    await user.click(
      screen.getByRole('button', { name: 'Validate rows with saved source mapping' }),
    );
    await waitFor(() => expect(started).toBe(true));
    await choose('Email,Full Name\nlee@example.test,Lee\n', 'other.csv');
    await user.click(screen.getByText('Use suggested mapping'));
    await act(async () => {
      gate.resolve();
      await sent.promise;
    });
    expect(screen.queryByText('Old file failed')).toBeNull();
    expect(screen.getByRole('button', { name: 'Import rows' })).toBeEnabled();
  } finally {
    gate.resolve();
    server.events.removeListener('response:mocked', onResponse);
  }
});

it('names the file when an import stops after its columns were edited', async () => {
  const { HttpResponse, http } = await import('msw');
  const { server } = await import('./server.js');
  const gate = deferredResponse();
  let started = false;
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [csvSource] })),
    http.patch('/v1/connections/:id', () => HttpResponse.json({ id: csvSource.id })),
    http.post('/v1/connections/:id/csv-upload', async () => {
      started = true;
      await gate.promise;
      return HttpResponse.json(
        { error: { code: 'USAGE', message: 'Batch refused' } },
        { status: 400 },
      );
    }),
  );
  const { user } = mountAt('/import');
  await choose('Email,Full Name\nada@example.test,Ada\n');
  await user.click(screen.getByText('Use suggested mapping'));
  await user.selectOptions(await screen.findByLabelText('Import into'), csvSource.id);
  await user.click(screen.getByRole('button', { name: 'Import rows' }));
  await waitFor(() => expect(started).toBe(true));
  await user.selectOptions(screen.getByLabelText('Map Full Name'), '');
  expect(screen.queryByLabelText('Import into')).toBeNull();
  gate.resolve();
  expect(await screen.findByText('contacts.csv was not fully imported')).toBeVisible();
  expect(screen.getByText('Batch refused')).toBeVisible();
});

it('validates uploaded rows against an existing source without changing its mapping', async () => {
  const { HttpResponse, http } = await import('msw');
  const { recorded, server } = await import('./server.js');
  const uploads: unknown[] = [];
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [csvSource, { ...csvSource, id: 'second', name: 'Another CSV' }],
      }),
    ),
    http.post('/v1/connections/:id/csv-upload', async ({ request }) => {
      uploads.push(await request.json());
      return HttpResponse.json(
        { dryRun: true, rows: 1, accounts: 1, duplicate: false },
        { status: 202 },
      );
    }),
  );
  mountAt('/import');
  await choose('Email,Full Name\nada@example.test,Ada\n');
  fireEvent.click(screen.getByText('Use suggested mapping'));
  fireEvent.change(await screen.findByLabelText('Import into'), {
    target: { value: 'csv-existing' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Validate rows with saved source mapping' }));
  expect(await screen.findByText(/1 row validated. Nothing saved./)).toBeInTheDocument();
  expect(uploads).toEqual([expect.objectContaining({ dry_run: true })]);
  fireEvent.change(screen.getByLabelText('Import into'), { target: { value: 'second' } });
  expect(screen.queryByText(/validated. Nothing saved/)).toBeNull();
  expect(screen.queryByRole('link', { name: /View the source/ })).toBeNull();
  expect(
    recorded.filter(
      (r) =>
        ['POST', 'PATCH'].includes(r.method) &&
        /^\/v1\/connections(?:\/csv-existing)?$/.test(r.path),
    ),
  ).toEqual([]);
});

it('retries a failed batch against the source created by the first attempt', async () => {
  const { HttpResponse, http } = await import('msw');
  const { recorded, server } = await import('./server.js');
  let uploads = 0;
  server.use(
    http.post('/v1/connections/:id/csv-upload', () => {
      uploads++;
      if (uploads === 1)
        return HttpResponse.json(
          { error: { code: 'CONNECTOR', message: 'Try again' } },
          { status: 503 },
        );
      return HttpResponse.json({ rows: 1 }, { status: 202 });
    }),
    http.patch('/v1/connections/created-source', () => HttpResponse.json({ id: 'created-source' })),
  );
  mountAt('/import');
  await choose('Email,Full Name\nada@example.test,Ada\n');
  fireEvent.click(screen.getByText('Use suggested mapping'));
  fireEvent.click(await screen.findByRole('button', { name: 'Import rows' }));
  expect(await screen.findByText('Try again')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Import rows' }));
  expect(await screen.findByText(/1 row sent/)).toBeInTheDocument();
  expect(recorded.filter((r) => r.method === 'POST' && r.path === '/v1/connections')).toHaveLength(
    1,
  );
});

it('checks every data row before saving the source or uploading the first batch', async () => {
  const { HttpResponse, http } = await import('msw');
  const { recorded, server } = await import('./server.js');
  const uploads: number[] = [];
  server.use(
    http.post('/v1/connections/:id/csv-upload', async ({ request }) => {
      const { rows } = (await request.json()) as { rows: string[][] };
      uploads.push(rows.length);
      return rows.some((row) => row.some((cell) => cell.length > 100_000))
        ? HttpResponse.json({ error: { code: 'USAGE', message: 'Invalid batch' } }, { status: 400 })
        : HttpResponse.json({ rows: rows.length }, { status: 202 });
    }),
  );
  mountAt('/import');
  await choose(
    `Email,Full Name\n${'ada@example.test,Ada\n'.repeat(1000)}last@example.test,${'x'.repeat(100_001)}\n`,
  );
  fireEvent.click(screen.getByText('Use suggested mapping'));
  fireEvent.click(await screen.findByRole('button', { name: 'Import rows' }));
  const alert = await screen.findByRole('alert');
  expect(uploads).toEqual([]);
  expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/connections')).toBe(false);
  expect(alert).toHaveTextContent(/data row 1001.*100,000 characters/i);
});

it('rejects a single row that cannot fit even after splitting an upload', async () => {
  // Each field fits and the raw row is under 512 KiB. Escaping the backslashes
  // in JSON takes it over 768 KiB, even as a batch of one.
  const line = Array(4).fill('\\'.repeat(100_000)).join(',');
  const file = new File([`Email,A,B,C\n${line}\n`], 'people.csv');
  await expect(csvUploadBatches(file)).rejects.toThrow(/data row 1.*768 KiB/);
});

it('checks file names and column limits and allows a cell exactly at the limit', async () => {
  const file = new File([`Email,Name\na@b.test,${'x'.repeat(100_000)}\n`], 'people.csv');
  await expect(csvUploadBatches(file, 'bad/name.csv')).rejects.toThrow(/file name/);
  expect((await csvUploadBatches(file))[0]?.rows[0]?.[1]).toHaveLength(100_000);
  const wide = new File([`Email\na@b.test${','.repeat(512)}\n`], 'people.csv');
  await expect(csvUploadBatches(wide)).rejects.toThrow(/512 columns/);
});

it('accepts an exact-size CSV request and rejects one more byte before upload', async () => {
  const fields = Array<string>(7).fill('x'.repeat(100_000));
  const make = (last: string) =>
    csvUploadBatches(new File(['a,b,c,d,e,f,g,h\n', fields.join(','), ',', last, '\n'], 'r.csv'));
  const bytes = (batch: unknown) => new TextEncoder().encode(JSON.stringify(batch)).length;
  const size = async (last: string) => {
    const [batch] = await make(last);
    return bytes({ id: '0'.repeat(36), ...batch, dry_run: false });
  };
  const padding = 'x'.repeat(CSV_UPLOAD_MAX_BATCH_BYTES - (await size('')));
  expect(await size(padding)).toBe(CSV_UPLOAD_MAX_BATCH_BYTES);
  await expect(make(`${padding}x`)).rejects.toThrow(/768 KiB/);
});
