import { render, screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { checkRows, factRows, VerifyFacts } from '../src/screens/SourceFacts.js';
import { mountAt } from './render.js';
import { server } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

it.each([false, true])(
  'shows optional Circle chat collection=%s as a neutral fact',
  async (enabled) => {
    const connection = {
      ...SOURCE_FIXTURES[0],
      kind: 'circle',
      connector: 'circle',
      name: 'Circle',
      lastVerify: {
        ok: true,
        message: 'Circle chat room binding verified.',
        checkedAt: new Date().toISOString(),
        details: { chatIngestionEnabled: enabled, communityMatches: true },
      },
    };
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [connection] })));
    const { user } = mountAt('/sources/c1');
    expect(await screen.findByRole('heading', { name: 'Circle', level: 1 })).toBeVisible();
    expect(screen.queryByText(/capabilit.*missing/)).toBeNull();
    expect(screen.queryByText('Chat ingestion enabled')).toBeNull();
    await user.click(
      within(screen.getByRole('navigation', { name: 'Source sections' })).getByRole('link', {
        name: 'Settings',
      }),
    );
    const label = await screen.findByText('Chat collection');
    expect(label.parentElement).toHaveTextContent(enabled ? 'On' : 'Off');
  },
);

it('keeps actual and unknown access failures visible alongside disabled collection', () => {
  const details = {
    chatIngestionEnabled: false,
    adminApi: false,
    roomMatches: false,
    newPermission: false,
  };
  expect(checkRows(details, { kind: 'circle', paired: false })).toEqual([
    { key: 'adminApi', label: 'Use the admin API', ok: false },
    { key: 'roomMatches', label: 'Room matches', ok: false },
    { key: 'newPermission', label: 'New permission', ok: false },
  ]);
  expect(factRows(details)).toEqual([
    { key: 'chatIngestionEnabled', label: 'Chat collection', value: 'Off' },
  ]);
  render(<VerifyFacts result={{ ok: false, message: 'Room mismatch', details }} />);
  expect(screen.getByText('Needs attention')).toBeVisible();
  expect(screen.getByText('Chat collection').parentElement?.querySelector('span')).toHaveClass(
    'bg-faint',
  );
  expect(screen.getByText('roomMatches').parentElement?.querySelector('span')).toHaveClass(
    'bg-danger',
  );
});

it.each([
  ['verified', 'Verified'],
  ['unsupported', 'Unsupported: Circle left out the room’s community or space'],
  ['mismatch', 'Refused: the room is not in the selected space'],
])('shows a Circle chat check that is %s as a label, not as its JSON', (status, label) => {
  const details = {
    chatAccess: { spaceId: '11', roomUuid: 'room', status, roomMatches: true },
  };
  expect(factRows(details)).toEqual([{ key: 'chatAccess', label: 'Chat access', value: label }]);
  render(<VerifyFacts result={{ ok: true, message: 'Checked', details }} />);
  expect(screen.getByText('Chat access')).toBeVisible();
  expect(screen.getByText(label)).toBeVisible();
  expect(screen.queryByText(/roomUuid/)).toBeNull();
});

it('presents configuration choices consistently without suppressing required access checks', () => {
  const details = {
    keyed: false,
    trustEmails: false,
    chatIngestionEnabled: true,
    webhookConfigured: false,
  };
  expect(checkRows(details, { kind: 'circle', paired: false })).toEqual([
    { key: 'webhookConfigured', label: 'Receive signed webhooks', ok: false },
  ]);
  expect(factRows(details)).toEqual([
    { key: 'keyed', label: 'Application key', value: 'Optional — public API quota' },
    { key: 'trustEmails', label: 'Email trust', value: 'Unverified by default' },
    { key: 'chatIngestionEnabled', label: 'Chat collection', value: 'On' },
  ]);
});

it.each([true, false])(
  'shows Verint dates consistently when an offset is needed=%s',
  (timestampsNeedOffset) => {
    const details = { timestampsNeedOffset };
    const label = 'Read the dates on threads and replies';
    expect
      .soft(checkRows(details, { kind: 'verint', paired: false }))
      .toEqual([{ key: 'timestampsNeedOffset', label, ok: !timestampsNeedOffset }]);
    render(<VerifyFacts result={{ ok: true, message: 'Checked', details }} />);
    const row = screen.getByText(label).parentElement;
    expect(row).toHaveTextContent(timestampsNeedOffset ? 'no' : 'yes');
    expect(row?.querySelector('span')).toHaveClass(
      timestampsNeedOffset ? 'bg-danger' : 'bg-healthy',
    );
  },
);

it.each([
  [true, 'OK'],
  [false, 'Needs attention'],
])('keeps the status on one line beside a long message when ok=%s', (ok, label) => {
  render(<VerifyFacts result={{ ok, message: 'A long message. '.repeat(20), details: {} }} />);
  // jsdom has no layout: these classes stop the message from squeezing the status.
  expect(screen.getByText(label)).toHaveClass('shrink-0', 'whitespace-nowrap');
});

it('shows none for an empty permission list', () => {
  render(
    <VerifyFacts result={{ ok: true, message: 'Checked', details: { missingPermissions: [] } }} />,
  );
  expect(screen.getByText('missingPermissions').parentElement).toHaveTextContent('none');
});
