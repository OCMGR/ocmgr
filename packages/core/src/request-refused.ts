/**
 * A refusal whose message OCMGR wrote and any caller may read.
 *
 * Remote surfaces (REST, hosted MCP) show an unclassified error only as a
 * generic INTERNAL, because an arbitrary `Error` may carry a driver's SQL and
 * parameters or a provider's response. A refusal that tells the caller what to
 * change — a missing filter, an unset operator setting, a race worth retrying —
 * is thrown as this instead, so it keeps its words everywhere.
 */
export class RequestRefusedError extends Error {
  constructor(
    readonly code: 'USAGE' | 'CONFIG' | 'CONFLICT' | 'NOT_FOUND' | 'FORBIDDEN',
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'RequestRefusedError';
  }
}
