import { redactDeliveryFields } from '@ocmgr/events';

/**
 * Slack includes its legacy verification token and Bettermode includes invitation
 * tokens in signed envelopes. The
 * personal-data opt-in permits inspecting community data, never credentials.
 * Keep this a read projection: replay must still use the original transport.
 * Other connectors can use `token` as an ordinary record identifier.
 */
export function credentialBearingInspectionBody(
  payload: unknown,
  rawPayload: Buffer | null,
  provider: 'Slack' | 'Bettermode',
) {
  if (rawPayload === null) return { payload: redactDeliveryFields(payload) };
  try {
    // JSON containing NUL/lone surrogates is stored as bytes instead of jsonb.
    // Redact that path too; base64 is an encoding, not a privacy boundary.
    const parsed: unknown = JSON.parse(rawPayload.toString('utf8'));
    return {
      rawPayload: Buffer.from(JSON.stringify(redactDeliveryFields(parsed))).toString('base64'),
    };
  } catch {
    // A malformed body cannot be safely classified field by field. Leave its
    // bytes available internally for replay, but withhold this inspection body.
    return { payload: `[REDACTED: malformed ${provider} payload cannot be safely displayed.]` };
  }
}
