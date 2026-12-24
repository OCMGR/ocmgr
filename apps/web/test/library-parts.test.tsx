/** The small library parts every screen shares (DESIGN.md, "Patterns"). */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { CopyButton, CopyField } from '../src/ui/Copy.js';
import { Field, TextInput } from '../src/ui/Field.js';
import { DoneLine, ErrorLine } from '../src/ui/FormMessage.js';
import { Meter } from '../src/ui/Meter.js';
import { SecretOnce } from '../src/ui/SecretOnce.js';
import { DotPill, ResultDot } from '../src/ui/StatusDot.js';
import { Switch } from '../src/ui/Switch.js';
import { Tile } from '../src/ui/Tile.js';
import { ToastHost } from '../src/ui/Toast.js';

afterEach(() => vi.restoreAllMocks());

it('switches from the words as well as the switch, and says what it is for', async () => {
  const change = vi.fn();
  const user = userEvent.setup();
  const { rerender } = render(
    <Switch
      label="Enable now"
      description="Agents can sign in at once."
      on={false}
      onChange={change}
    />,
  );
  const control = screen.getByRole('switch', { name: 'Enable now' });
  expect(control).toHaveAttribute('aria-checked', 'false');
  expect(control).toHaveAccessibleDescription('Agents can sign in at once.');
  await user.click(screen.getByText('Enable now'));
  expect(change).toHaveBeenCalledOnce();
  expect(change).toHaveBeenLastCalledWith(true);
  rerender(<Switch label="Enable now" on disabled onChange={change} />);
  await user.click(screen.getByRole('switch', { name: 'Enable now' }));
  expect(change).toHaveBeenCalledOnce();
});

it('takes its name from the page when it has no words of its own', () => {
  render(<Switch aria-label="Enabled Snowflake" on onChange={() => {}} />);
  expect(screen.getByRole('switch', { name: 'Enabled Snowflake' })).toHaveClass('bg-accent');
});

it('draws no message when there is nothing to say', () => {
  const { container } = render(
    <>
      <ErrorLine>{undefined}</ErrorLine>
      <ErrorLine>{''}</ErrorLine>
      <DoneLine>{false}</DoneLine>
    </>,
  );
  expect(container).toBeEmptyDOMElement();
});

it('reads an error out and offers another try', async () => {
  const again = vi.fn();
  render(<ErrorLine onRetry={again}>Couldn't check CRM records.</ErrorLine>);
  expect(screen.getByRole('alert')).toHaveTextContent("Couldn't check CRM records. Try again");
  await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
  expect(again).toHaveBeenCalledOnce();
});

it('copies, says so, and says what to do when the browser refuses', async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  render(
    <ToastHost>
      <CopyField label="Client ID" value="abc" />
      <CopyButton value="codes" label="Copy codes" failed="Download the codes instead." />
    </ToastHost>,
  );
  expect(screen.getByRole('textbox', { name: 'Client ID' })).toHaveValue('abc');
  await user.click(screen.getByRole('button', { name: 'Copy client ID' }));
  expect(write).toHaveBeenCalledWith('abc');
  expect(await screen.findByText('Copied.')).toBeVisible();
  write.mockRejectedValue(new Error('denied'));
  await user.click(screen.getByRole('button', { name: 'Copy codes' }));
  expect(await screen.findByText('Download the codes instead.')).toBeVisible();
});

it('shows a secret once, whole, until the person says it is saved', async () => {
  const done = vi.fn();
  render(
    <ToastHost>
      <SecretOnce title="Signing secret" value="whsec_abc" onDone={done}>
        Datum does not show it again.
      </SecretOnce>
    </ToastHost>,
  );
  const panel = screen.getByRole('region', { name: 'Signing secret' });
  expect(panel).toHaveFocus();
  expect(panel).toHaveAccessibleDescription('Datum does not show it again.');
  // Nothing around the value may read it out by itself.
  expect(
    screen.getByText('whsec_abc').closest('[role=status], [role=alert], [aria-live]'),
  ).toBeNull();
  expect(screen.getByRole('button', { name: 'Copy secret' })).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'I’ve saved it' }));
  expect(done).toHaveBeenCalledOnce();
});

it('names a text box from its field and hides dots and tiles from a screen reader', () => {
  render(
    <>
      <Field label="Workspace name" hint="Shown to your team.">
        <TextInput defaultValue="Lattice" />
      </Field>
      <ResultDot tone="healthy">Delivered</ResultDot>
      <DotPill tone="quiet">Off</DotPill>
      <Tile name="snowflake" />
    </>,
  );
  expect(screen.getByRole('textbox', { name: 'Workspace name' })).toHaveAccessibleDescription(
    'Shown to your team.',
  );
  expect(screen.getByText('S')).toHaveAttribute('aria-hidden', 'true');
  expect(screen.getByText('Delivered')).toHaveClass('text-ink');
});

it('keeps a meter inside its track, with a range and an earlier value', () => {
  const { container, rerender } = render(<Meter value={140} />);
  const bar = () => container.firstElementChild as HTMLElement;
  expect(bar()).toHaveAttribute('aria-hidden', 'true');
  expect(bar().children).toHaveLength(1);
  expect(bar().children[0]).toHaveStyle({ left: '0%', width: '100%' });
  rerender(<Meter from={20} value={50} mark={35} />);
  expect(bar().children[0]).toHaveStyle({ left: '20%', width: '30%' });
  expect(bar().children[1]).toHaveStyle({ left: '35%' });
});
