/** Raised for GitHub App setup, credentials and installation failures. Never carries a secret. */
export class GitHubAppError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubAppError';
  }
}
