import { err, ok } from 'forge-core';
import { MAX_ISSUES_FETCHED, type StepResult } from '../pipeline.ts';
import type { IssueSnapshot, LinkedIssueRef } from '../types.ts';
import { describeError, isMissing, repoPath, type GitHubReader } from './github.ts';
import { mapIssue, type RepoRef } from './map.ts';

/** Why a linked issue was not fetched or not kept. */
export type SkipReason = 'other-repo' | 'over-limit' | 'not-found' | 'pull-request';

/** The issues that were read, and the links that were skipped with the reason. */
export interface IssueCollection {
  readonly issues: readonly IssueSnapshot[];
  readonly skipped: readonly { readonly ref: LinkedIssueRef; readonly reason: SkipReason }[];
}

/**
 * Reads linked issues with `GET /repos/{owner}/{repo}/issues/{number}`, one at a time, in order.
 * The links come from the untrusted PR text, so:
 * - only issues in the PR's own repository are read (`other-repo`), since the token may not
 *   reach other repositories and the PR author should not steer requests elsewhere;
 * - at most {@link MAX_ISSUES_FETCHED} are read, duplicates once (`over-limit`);
 * - a missing, moved or deleted issue is skipped (`not-found`), as is a pull request, which the
 *   issues endpoint also returns (`pull-request`).
 * Any other API error or a malformed issue gives an error result.
 */
export async function collectIssues(reader: GitHubReader, repo: RepoRef, refs: readonly LinkedIssueRef[]): Promise<StepResult<IssueCollection>> {
  const base = repoPath(repo);
  if (base === undefined) return err('Invalid repository name');
  const issues: IssueSnapshot[] = [];
  const skipped: { ref: LinkedIssueRef; reason: SkipReason }[] = [];
  const seen = new Set<number>();
  for (const ref of refs) {
    const sameRepo = ref.owner.toLowerCase() === repo.owner.toLowerCase() && ref.repo.toLowerCase() === repo.repo.toLowerCase();
    if (!sameRepo) skipped.push({ ref, reason: 'other-repo' });
    else if (seen.has(ref.number)) continue;
    else if (seen.size >= MAX_ISSUES_FETCHED) skipped.push({ ref, reason: 'over-limit' });
    else {
      seen.add(ref.number);
      const read = await readIssue(reader, `${base}/issues/${ref.number}`, { ...repo, number: ref.number });
      if (!read.ok) return read;
      if (typeof read.value === 'string') skipped.push({ ref, reason: read.value });
      else issues.push(read.value);
    }
  }
  return ok({ issues, skipped });
}

async function readIssue(reader: GitHubReader, path: string, ref: RepoRef & { readonly number: number }): Promise<StepResult<IssueSnapshot | SkipReason>> {
  const read = await reader.get(path);
  if (!read.ok) return isMissing(read.error) ? ok('not-found') : err(describeError(read.error));
  const payload = read.value;
  const pullRequest = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>)['pull_request'] : undefined;
  return pullRequest === undefined || pullRequest === null ? mapIssue(payload, ref) : ok('pull-request');
}
