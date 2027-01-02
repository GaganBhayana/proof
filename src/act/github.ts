import { err, ForgeError, ok, type Result } from 'forge-core';
import { createGitHubSender, DEFAULT_BASE_URL, repoPath, type GitHubReaderOptions } from '../collect/github.ts';
import type { RepoRef } from '../collect/map.ts';
import type { CheckRunPlan } from './plan.ts';

/**
 * The writes PRoof needs that forge-core's `GitHubRest` (as pinned) lacks: removing a label,
 * creating a check run and closing a pull request. The card, added labels and the close comment go
 * through forge-core (`upsertStickyComment`, `addLabels`, `createIssueComment`); see `actions.ts`.
 * Requests share the reader's core: headers, error mapping, retry.
 */
export interface GitHubWriter {
  /**
   * Removes one label from an issue or PR. A label that is already gone (404) is not an error.
   * A label named `.` or `..` is refused without a request (`INVALID_INPUT`): URLs treat such a
   * path segment as a dot segment, so the request would reach another endpoint.
   */
  removeLabel(pr: PullRef, name: string): Promise<Result<void, ForgeError>>;
  /** Creates a check run from a {@link CheckRunPlan} and returns its id. */
  createCheckRun(repo: RepoRef, plan: CheckRunPlan): Promise<Result<{ readonly id: number }, ForgeError>>;
  /**
   * Closes a pull request (`PATCH /pulls/{number}` with `state: closed`). Retried only after a
   * rate limit, which GitHub rejects before acting; a response that does not show the PR closed
   * is an `UPSTREAM` error.
   */
  closePullRequest(pr: PullRef): Promise<Result<void, ForgeError>>;
}

/** A pull request (or issue) in a repository. */
export interface PullRef extends RepoRef {
  readonly number: number;
}

/**
 * Creates a {@link GitHubWriter}. Removing a label is idempotent, so every retryable failure
 * is retried. Creating a check run and closing a PR are retried only after a rate limit, which
 * GitHub rejects before acting, so a timeout or 5xx never leaves two check runs on a commit and
 * a close is sent again only by a later triage that decides afresh.
 */
export function createGitHubWriter(options: GitHubReaderOptions): GitHubWriter {
  const root = new URL(options.baseUrl ?? DEFAULT_BASE_URL).href.replace(/\/+$/, '');
  const send = createGitHubSender(options);
  return {
    async removeLabel(pr, name) {
      if (isDotSegment(name)) return err(new ForgeError('INVALID_INPUT', 'a label named "." or ".." cannot be removed by name'));
      const path = repoPath(pr, 'issues', pr.number, 'labels', name);
      if (path === undefined) return err(invalidRepo());
      const sent = await send({ method: 'DELETE', url: root + path });
      return sent.ok || sent.error.code === 'NOT_FOUND' ? ok(undefined) : sent;
    },
    async createCheckRun(repo, plan) {
      const path = repoPath(repo, 'check-runs');
      if (path === undefined) return err(invalidRepo());
      const body = {
        name: plan.name,
        head_sha: plan.headSha,
        status: plan.status,
        conclusion: plan.conclusion,
        output: { title: plan.title, summary: plan.summary },
      };
      const sent = await send({ method: 'POST', url: root + path, body, shouldRetry: (error) => error.code === 'RATE_LIMITED' });
      if (!sent.ok) return sent;
      return checkRunId(sent.value.body);
    },
    async closePullRequest(pr) {
      const path = repoPath(pr, 'pulls', pr.number);
      if (path === undefined) return err(invalidRepo());
      if (!Number.isSafeInteger(pr.number) || pr.number < 1) return err(new ForgeError('INVALID_INPUT', 'the pull request number is not a positive integer'));
      const sent = await send({ method: 'PATCH', url: root + path, body: { state: 'closed' }, shouldRetry: (error) => error.code === 'RATE_LIMITED' });
      if (!sent.ok) return sent;
      return stateOf(sent.value.body) === 'closed' ? ok(undefined) : err(new ForgeError('UPSTREAM', 'PATCH pulls: the response does not show the pull request closed'));
    },
  };
}

/** True for `.` and `..`, which `encodeURIComponent` leaves alone and URL parsing then resolves. */
function isDotSegment(name: string): boolean {
  return name === '.' || name === '..';
}

function invalidRepo(): ForgeError {
  return new ForgeError('INVALID_INPUT', 'the owner or repository is not a valid GitHub name');
}

/** The `state` of a pull request response, or `undefined` when the body has none. */
function stateOf(body: string): unknown {
  try {
    return (JSON.parse(body) as { state?: unknown } | null)?.state;
  } catch {
    return undefined;
  }
}

/** The `id` of a created check run; a response without one is an `UPSTREAM` error that does not echo the body. */
function checkRunId(body: string): Result<{ readonly id: number }, ForgeError> {
  let id: unknown;
  try {
    id = (JSON.parse(body) as { id?: unknown } | null)?.id;
  } catch {
    id = undefined;
  }
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0
    ? ok({ id })
    : err(new ForgeError('UPSTREAM', 'POST check-runs: the response has no check run id'));
}
