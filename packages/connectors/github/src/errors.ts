/** Raised for GitHub App setup, credentials and installation failures. Never carries a secret. */
export class GitHubAppError extends Error {
  /** GitHub limits our requests, and says for how long. */
  declare readonly retryAfterSeconds?: number;
  constructor(
    message: string,
    readonly status?: number,
    /** GitHub did not answer. */
    readonly unavailable = false,
    options?: ErrorOptions & { retryAfterSeconds?: number },
  ) {
    super(message, options);
    if (options?.retryAfterSeconds !== undefined)
      this.retryAfterSeconds = options.retryAfterSeconds;
    this.name = 'GitHubAppError';
  }
}
