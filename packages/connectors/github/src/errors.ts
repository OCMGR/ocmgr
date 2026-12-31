/** Raised for GitHub App setup, credentials and installation failures. Never carries a secret. */
export class GitHubAppError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** GitHub did not answer. */
    readonly unavailable = false,
  ) {
    super(message);
    this.name = 'GitHubAppError';
  }
}
