import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { CircleRestartPrompt } from '../src/screens/CircleRestartPrompt.js';

it('explains the restart and starts it from the beginning', async () => {
  const onRestart = vi.fn(async () => ({ status: 'enqueued' }) as never);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CircleRestartPrompt onRestart={onRestart} importing={false} />
    </QueryClientProvider>,
  );
  expect(screen.getByRole('status')).toHaveTextContent('Restart the import');
  await userEvent.setup().click(screen.getByRole('button', { name: 'Restart import' }));
  expect(await screen.findByText('Import queued with the saved settings.')).toBeVisible();
  expect(onRestart).toHaveBeenCalledOnce();
});

it('waits for an import that is already running', () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CircleRestartPrompt onRestart={vi.fn()} importing />
    </QueryClientProvider>,
  );
  expect(screen.getByRole('button', { name: 'Restart import' })).toBeDisabled();
});
