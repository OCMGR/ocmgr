import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '../api/client.js';
import { safeVerification } from '../api/verification.js';
import { isPushSource } from '../lib/source-catalogue.js';
import { Control } from '../ui/primitives.js';

export function useSetupStatus(enabled = true, refresh = true) {
  return useQuery({
    queryKey: ['setup-status'],
    enabled,
    queryFn: async () => {
      const setup = unwrap(await api.GET('/v1/setup'));
      for (const row of setup.connections) {
        const check = row.lastVerify;
        if (check?.result)
          check.result = safeVerification(row.kind, { ...check.result, ok: check.ok });
      }
      return setup;
    },
    refetchInterval: refresh ? 15000 : false,
  });
}

export function ConnectionReadiness({
  id,
  sink = false,
  webhook = true,
  showVerifyError = true,
  authRepair,
  actions,
}: {
  id: string;
  sink?: boolean;
  webhook?: boolean;
  showVerifyError?: boolean;
  authRepair?: { action: 'reconnect' | 'replace_token'; href: string } | undefined;
  actions?:
    | {
        settings(): void;
        verify(): void;
        runs?(): void;
        import?(): void;
        /** Why the import has to begin again, when resuming it cannot succeed. */
        restart?: string | undefined;
        delivery?(): void;
        webhook?(): void;
        busy?: boolean;
      }
    | undefined;
}) {
  const state = useSetupStatus();
  const connection = state.data?.connections.find((row) => row.id === id);
  if (state.error)
    return (
      <p className="text-fine text-muted">Setup progress could not be checked. Refresh to retry.</p>
    );
  if (!connection)
    return state.isPending ? (
      <p className="text-fine text-muted">Checking setup progress…</p>
    ) : null;
  const heading =
    connection.auth.configured && connection.lastVerify?.ok
      ? 'Connection checks'
      : 'Setup progress';
  const fileUpload = connection.kind === 'slack-export';
  const push = isPushSource(connection.kind);
  const { lastImport, lastDelivery } = connection;
  const failedIntake =
    (lastImport?.kind === 'push' && lastImport.status === 'failed') ||
    (webhook && lastDelivery?.status === 'failed');
  const runLabel = (run: typeof connection.lastImport) =>
    !run
      ? 'Not tested yet'
      : run.status === 'succeeded'
        ? 'Last run succeeded'
        : run.status === 'failed'
          ? 'Last run failed'
          : run.status === 'running'
            ? 'In progress'
            : run.status === 'deferred'
              ? 'Waiting to retry'
              : run.status;
  return (
    <section aria-label={heading} className="rounded-panel border border-rule p-4">
      <h3 className="mb-3 text-section font-semibold">{heading}</h3>
      <dl className="flex flex-col gap-2 text-base">
        <div className="flex justify-between gap-3">
          <dt>Authorization</dt>
          <dd>{connection.auth.configured ? 'Configured' : 'Action needed'}</dd>
        </div>
        {/* A ZIP upload has no API to check; a CSV's check reads its files. */}
        {!fileUpload && (
          <div className="flex justify-between gap-3">
            <dt>
              {push ? 'Push settings' : connection.kind === 'csv' ? 'File check' : 'API access'}
            </dt>
            <dd>
              {!connection.lastVerify
                ? 'Not checked yet'
                : connection.lastVerify.ok
                  ? 'Check passed'
                  : 'Check failed'}
            </dd>
          </div>
        )}
        {!sink && (
          <div className="flex justify-between gap-3">
            <dt>Import</dt>
            <dd>{runLabel(lastImport)}</dd>
          </div>
        )}
        {!sink && webhook && (
          <div className="flex justify-between gap-3">
            <dt>Webhook processing</dt>
            <dd>{runLabel(lastDelivery)}</dd>
          </div>
        )}
      </dl>
      <p className="mt-3 text-fine text-muted">
        {sink
          ? 'Verify and send a test record from Destinations to check writing.'
          : push
            ? 'Verification checks the saved settings. Send a test event and look for it in the intake log to confirm delivery.'
            : 'An access check does not import data. A successful run can contain no new records; check the imported accounts and activity after sending test data.'}
      </p>
      {connection.warnings?.map((warning) => (
        <p key={warning} className="mt-2 text-fine text-ink">
          {warning}
        </p>
      ))}
      {actions?.restart && <p className="mt-2 text-fine text-ink">{actions.restart}</p>}
      {connection.missing.length > 0 && (
        <p className="mt-2 text-fine text-muted">
          {connection.missing.includes('authorization')
            ? 'Finish authorization with the provider, then verify access.'
            : 'Complete the missing setup inputs before testing.'}
        </p>
      )}
      {actions && (
        <div className="mt-3 flex flex-wrap gap-2">
          {!connection.auth.configured && (
            <Control type="button" onClick={actions.settings}>
              Review credentials
            </Control>
          )}
          {connection.auth.configured &&
            !fileUpload &&
            connection.lastVerify?.ok !== true &&
            (authRepair ? (
              <a href={authRepair.href} className="text-base text-accent-text hover:underline">
                {authRepair.action === 'reconnect' ? 'Reconnect' : 'Replace token'}
              </a>
            ) : (
              <Control type="button" disabled={actions.busy} onClick={actions.verify}>
                {push
                  ? 'Check push settings'
                  : connection.kind === 'csv'
                    ? 'Check the files'
                    : 'Check API access'}
              </Control>
            ))}
          {!sink &&
            lastImport?.kind !== 'push' &&
            lastImport?.status === 'failed' &&
            actions.runs && (
              <Control type="button" onClick={actions.runs}>
                Review failed import
              </Control>
            )}
          {!sink &&
            connection.auth.configured &&
            connection.lastVerify?.ok === true &&
            (!lastImport || lastImport.status === 'failed') &&
            actions.import && (
              <Control type="button" disabled={actions.busy} onClick={actions.import}>
                {actions.restart ? 'Restart import' : lastImport ? 'Retry import' : 'Start import'}
              </Control>
            )}
          {!sink && webhook && !lastDelivery && actions.webhook && (
            <Control type="button" disabled={actions.busy} onClick={actions.webhook}>
              Configure live delivery
            </Control>
          )}
          {!sink && failedIntake && actions.delivery && (
            <Control type="button" onClick={actions.delivery}>
              Review failed delivery
            </Control>
          )}
        </div>
      )}
      {showVerifyError && connection.lastVerify?.ok === false && (
        <p className="mt-2 text-fine text-muted">{connection.lastVerify.result?.message}</p>
      )}
      {failedIntake && (
        <p className="mt-2 text-fine text-muted">
          Inspect the intake log, correct the failure, then replay the delivery.
        </p>
      )}
    </section>
  );
}
