import { useState } from 'react';
import type { Confirmation } from './confirmation.js';

export function useConfirmation({ confirmation }: { confirmation: Confirmation }) {
  const undo = confirmation.kind === 'undo';
  const [reason, setReason] = useState(
    undo ? 'Not the same person.' : 'This account belongs to somebody else.',
  );
  const [neverAgain, setNeverAgain] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  return { undo, reason, setReason, neverAgain, setNeverAgain, failure, setFailure };
}
