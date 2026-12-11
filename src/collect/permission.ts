import { err, ok } from 'forge-core';
import type { StepResult } from '../pipeline.ts';
import { describeError, isMissing, repoPath, type GitHubReader } from './github.ts';
import type { RepoRef } from './map.ts';

/** A GitHub user login: letters, digits and hyphens, at most 39 characters. Bots (`name[bot]`) do not match. */
const LOGIN = /^[A-Za-z0-9-]{1,39}$/;

/**
 * Reads a user's permission on a repository with
 * `GET /repos/{owner}/{repo}/collaborators/{login}/permission` and returns its `permission`
 * field (`admin`, `write`, `read` or `none`; GitHub reports `maintain` and custom roles by
 * their base permission there), ready for `canRecheck`. A user GitHub does not know (404) has
 * `none`. A login that is not a valid user name, any other API error or a malformed response
 * gives an error result. The request is made once, not retried, since a recheck can simply be asked again.
 */
export async function readPermission(reader: GitHubReader, repo: RepoRef, login: string): Promise<StepResult<string>> {
  if (typeof login !== 'string' || !LOGIN.test(login)) return err('Invalid user login');
  const path = repoPath(repo, 'collaborators', login, 'permission');
  if (path === undefined) return err('Invalid repository name');
  const read = await reader.get(path, { maxAttempts: 1 });
  if (!read.ok) return isMissing(read.error) ? ok('none') : err(describeError(read.error));
  const body = read.value;
  const permission = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['permission'] : undefined;
  if (typeof permission !== 'string') return err('Malformed permission response: permission');
  return ok(permission);
}
