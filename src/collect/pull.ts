import { err, ok } from 'forge-core';
import type { StepResult } from '../pipeline.ts';
import type { PrSnapshot } from '../types.ts';
import { describeError, PER_PAGE, repoPath, type GitHubReader, type ListedPages } from './github.ts';
import { MAX_CHECKS, MAX_COMMITS, MAX_FILES, mapPullRequest, type RepoRef } from './map.ts';

/** Pages of files read: GitHub lists at most 3,000 files for a PR, 30 pages of 100. */
export const FILE_PAGES = Math.ceil(MAX_FILES / PER_PAGE);
/** Pages of commits read: GitHub lists at most 250 commits for a PR. */
export const COMMIT_PAGES = Math.ceil(MAX_COMMITS / PER_PAGE);
/** Pages of check runs read for the head commit. */
export const CHECK_RUN_PAGES = Math.ceil(MAX_CHECKS / PER_PAGE);
/** Pages of the combined commit status read for the head commit. */
export const STATUS_PAGES = 3;

/** A part of the PR that had more items than were read. */
export type TruncatedPart = 'files' | 'commits' | 'checks';

/** A PR snapshot and how complete it is. */
export interface PullCollection {
  readonly snapshot: PrSnapshot;
  /** Parts with more items on GitHub than in the snapshot, because of GitHub's or PRoof's caps. */
  readonly truncated: readonly TruncatedPart[];
  /** Where `author.isFirstTime` came from: the author's PR count, or `author_association` as a fallback. */
  readonly firstTimeFrom: 'search' | 'association';
}

/**
 * Reads a PR and builds its snapshot with {@link mapPullRequest}: the PR, its files and commits,
 * then the check runs and combined status of the head commit, and the author's PR count, one
 * request at a time. Any failed request or malformed response
 * gives an error result; only the PR count is optional (see {@link countAuthorPrs}).
 */
export async function collectPullRequest(reader: GitHubReader, repo: RepoRef, number: number): Promise<StepResult<PullCollection>> {
  const base = repoPath(repo);
  if (base === undefined) return err('Invalid repository name');
  if (!Number.isSafeInteger(number) || number < 1) return err('Invalid pull request number');
  const path = `${base}/pulls/${number}`;
  const pull = await reader.get(path);
  if (!pull.ok) return err(describeError(pull.error));
  // Map the PR alone first: it checks the shape and gives a validated head SHA and author.
  const head = mapPullRequest({ repo, number, pull: pull.value, filePages: [], commitPages: [], checkRunPages: [] });
  if (!head.ok) return head;
  const { headSha, author } = head.value;

  const files = await readList(reader, `${path}/files`, FILE_PAGES);
  if (!files.ok) return files;
  const commits = await readList(reader, `${path}/commits`, COMMIT_PAGES);
  if (!commits.ok) return commits;
  const checkRuns = await readList(reader, `${base}/commits/${headSha}/check-runs`, CHECK_RUN_PAGES);
  if (!checkRuns.ok) return checkRuns;
  const statuses = await readList(reader, `${base}/commits/${headSha}/status`, STATUS_PAGES);
  if (!statuses.ok) return statuses;
  const authorPrCount = author.isBot ? undefined : await countAuthorPrs(reader, repo, author.login, number);

  const mapped = mapPullRequest({
    repo,
    number,
    pull: pull.value,
    filePages: files.value.pages,
    commitPages: commits.value.pages,
    checkRunPages: checkRuns.value.pages,
    statusPages: statuses.value.pages,
    ...(authorPrCount === undefined ? {} : { authorPrCount }),
  });
  if (!mapped.ok) return mapped;
  const truncated: TruncatedPart[] = [];
  if (files.value.truncated || declared(pull.value, 'changed_files') > items(files.value)) truncated.push('files');
  if (commits.value.truncated || declared(pull.value, 'commits') > items(commits.value)) truncated.push('commits');
  const checkCount = items(checkRuns.value, 'check_runs') + items(statuses.value, 'statuses');
  if (checkRuns.value.truncated || statuses.value.truncated || checkCount > MAX_CHECKS) truncated.push('checks');
  return ok({ snapshot: mapped.value, truncated, firstTimeFrom: authorPrCount === undefined ? 'association' : 'search' });
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * Counts the PRs `login` has opened in the repository, in any state and including PR `number`,
 * with one `GET /search/issues` call. PRoof calls an author first-time when the count is at most 1.
 * Search can lag behind a new PR, so when it finds no PR the count is 1 (this one), and when it
 * finds one, that PR's number tells whether it is this one (1) or an earlier one (2). From two
 * found up, the count is a lower bound, which is enough to say "not first-time". Search has its
 * own low rate limit (30 requests a minute), so the call is not retried, and the count is
 * `undefined` (the caller falls back to `author_association`) when the search fails, the login
 * cannot be searched, the body is malformed, or GitHub says the results are incomplete and the
 * count is too low to be conclusive.
 */
export async function countAuthorPrs(reader: GitHubReader, repo: RepoRef, login: string, number: number): Promise<number | undefined> {
  if (!LOGIN.test(login) || repoPath(repo) === undefined) return undefined;
  const query = { q: `repo:${repo.owner}/${repo.repo} is:pr author:${login}`, per_page: 1 };
  const found = await reader.get('/search/issues', { query, maxAttempts: 1 });
  if (!found.ok || typeof found.value !== 'object' || found.value === null) return undefined;
  const { total_count: total, incomplete_results: incomplete, items } = found.value as Record<string, unknown>;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return undefined;
  if (incomplete === true && total < 2) return undefined;
  if (total === 0) return 1;
  if (total > 1) return total;
  const only: unknown = Array.isArray(items) ? items[0] : undefined;
  const onlyNumber = typeof only === 'object' && only !== null ? (only as Record<string, unknown>)['number'] : undefined;
  if (typeof onlyNumber !== 'number') return undefined;
  return onlyNumber === number ? 1 : 2;
}

async function readList(reader: GitHubReader, path: string, maxPages: number): Promise<StepResult<ListedPages>> {
  const read = await reader.list(path, maxPages);
  return read.ok ? read : err(describeError(read.error));
}

/** A count the PR payload declares (`changed_files`, `commits`), or 0 when it is missing. */
function declared(pull: unknown, field: string): number {
  const value = (pull as Record<string, unknown>)[field];
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
}

/** Items across pages that are arrays, or objects holding the array in `key`. */
function items(read: ListedPages, key?: string): number {
  return read.pages.reduce<number>((sum, page) => {
    const list = key === undefined ? page : (page as Record<string, unknown>)[key];
    return sum + (Array.isArray(list) ? list.length : 0);
  }, 0);
}
