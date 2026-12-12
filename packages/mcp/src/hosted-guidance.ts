/** Retain vendor handoffs, but express OCMGR setup as actions an agent can take. */
export function hostedSetupSteps(
  kind: string,
  steps: { human_url: string; what_to_say: string }[],
  publicUrl?: string,
  connectionId?: string,
) {
  if (kind !== 'generic') return steps;
  return [
    {
      human_url: publicUrl
        ? new URL('/sources', publicUrl).href
        : 'https://ocmgr.com/docs/sources/connect',
      what_to_say: `Use ${connectionId ? `update_connection with id ${connectionId}` : 'create_connection with kind generic'} and credentials.secret containing at least 32 random characters. Call verify_connection, then prepare_connection_webhook to get the webhook URL. Give that URL to the vendor and configure HMAC-SHA256 signing with the same secret; only the vendor setup needs a person. For a vendor that cannot sign, set config.signature.algorithm to none with update_connection, then call prepare_connection_webhook again; its returned URL contains a secret and must be kept private. To push directly over this connection, use push_source_data with the connection id and payload. Never put credentials in notes or messages.`,
    },
  ];
}
