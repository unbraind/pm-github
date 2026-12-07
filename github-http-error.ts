import { createPmCliExpectedError, isPmCliExpectedError, type PmCliExpectedError } from "@unbrained/pm-cli/sdk";

/** Build a host-recognized refusal without copying the URL origin, query, headers or response body. */
export function githubHttpRefusal(status: number, method: string, pathname: string, token: string | undefined): PmCliExpectedError {
  const code = `github_api_http_${status}`;
  const required = status === 403 && !token
    ? "Verify repository access. If unauthenticated, set GITHUB_TOKEN/GH_TOKEN or run `gh auth login` to raise the rate limit and reach private repos."
    : "Check the GitHub endpoint, request parameters and token permissions before retrying.";
  // The minimum supported SDK predates the typed details field.
  const context = { code, required, details: { status, method, path: pathname } };
  return createPmCliExpectedError(`GitHub API returned HTTP ${status} for ${method} ${pathname} (${code}). ${required}`, { exitCode: 1, context });
}

/** Recognize a provider HTTP refusal across SDK copies. */
export function isGithubHttpRefusal(error: unknown): error is PmCliExpectedError {
  return isPmCliExpectedError(error) && /^github_api_http_\d{3}$/.test(String(error.code));
}
