/** Raised for GitHub App setup, credentials and installation failures. Never carries a secret. */
export class GitHubAppError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GitHubAppError';
  }
}
