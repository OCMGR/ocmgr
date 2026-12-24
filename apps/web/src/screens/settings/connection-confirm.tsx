import { Confirm } from '../../ui/Confirm.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { message } from './shared.js';

const paths = {
  agent:
    'M7 7h10a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3ZM12 7V3H9M9 12v2m6-2v2M2 12v3m20-3v3',
  provisioning: 'M4 8a8 8 0 0 1 13-3l3 3M20 3v5h-5M20 16a8 8 0 0 1-13 3l-3-3M4 21v-5h5',
  provider: 'M12 2c-3 2-5 3-8 3v6c0 6 4 9 8 11 4-2 8-5 8-11V5c-3 0-5-1-8-3Z M8.5 12l2.5 2.5 4.5-5',
  client: 'M8 3h8v6H8zM2 15h8v6H2zm12 0h8v6h-8zM12 9v3m-6 3v-3h12v3',
};

export function connectionSubject(kind: keyof typeof paths, label: string, detail: string) {
  return {
    label,
    detail,
    icon: (
      <svg
        aria-hidden="true"
        width="18"
        height="18"
        className="shrink-0"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={paths[kind]} />
      </svg>
    ),
  };
}

export function AgentAccessConfirm({
  kind,
  name,
  identifier,
  action,
  error,
  ...controls
}: {
  kind: 'provider' | 'client';
  name: string;
  identifier: string;
  action: 'Disable' | 'Remove';
  error: unknown;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const label = kind === 'provider' ? 'Trusted provider' : 'Gateway client';
  return (
    <Confirm
      title={`${action} ${name}?`}
      action={`${action} ${kind}`}
      subject={action === 'Disable' ? connectionSubject(kind, label, identifier) : undefined}
      {...controls}
    >
      {action === 'Disable' ? (
        <>
          Connected agents lose access on their next request.
          <br />
          Re-enabling this {kind} won’t restore their tokens.
        </>
      ) : (
        <>
          Agents signed in through {name} lose access on their next request.
          <br />
          Adding it again won’t restore their tokens.
        </>
      )}
      <ErrorLine as="span" className="mt-2 block">
        {error != null && message(error)}
      </ErrorLine>
    </Confirm>
  );
}
