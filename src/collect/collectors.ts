import { ok, type Logger } from 'forge-core';
import type { Collectors, StepResult } from '../pipeline.ts';
import type { LinkedIssueRef } from '../types.ts';
import type { GitHubReader } from './github.ts';
import { collectIssues } from './issues.ts';
import type { RepoRef } from './map.ts';
import { collectPullRequest, type PullCollection } from './pull.ts';
import { collectRuleSources } from './sources.ts';

/** Options for {@link createGitHubCollectors}. */
export interface GitHubCollectorOptions {
  readonly reader: GitHubReader;
  /** The repository the event came from. */
  readonly repo: RepoRef;
  readonly number: number;
  /**
   * Reads `.proof.yml`. Reading the file from the repository is a later task (PR-013b); until
   * then the default reports no policy file, so the default policy applies.
   */
  readonly policy?: () => Promise<StepResult<unknown>>;
  /** Told about truncated parts, the first-time fallback and skipped issue links. */
  readonly log?: Logger;
}

/**
 * The pipeline's {@link Collectors} over the GitHub REST API. The PR is read once and shared:
 * the rule sources are read at its base commit.
 */
export function createGitHubCollectors(options: GitHubCollectorOptions): Collectors {
  const { reader, repo, number, log } = options;
  let pull: Promise<StepResult<PullCollection>> | undefined;
  const readPull = () =>
    (pull ??= collectPullRequest(reader, repo, number).then((read) => {
      if (read.ok && log !== undefined) report(read.value, log);
      return read;
    }));
  return {
    async pr() {
      const read = await readPull();
      return read.ok ? ok(read.value.snapshot) : read;
    },
    policy: options.policy ?? (async () => ok(undefined)),
    async issues(refs: readonly LinkedIssueRef[]) {
      const read = await collectIssues(reader, repo, refs);
      if (!read.ok) return read;
      for (const { ref, reason } of read.value.skipped) log?.info('linked issue skipped', { number: ref.number, reason });
      return ok(read.value.issues);
    },
    async ruleSources() {
      const read = await readPull();
      return read.ok ? collectRuleSources(reader, repo, read.value.snapshot.baseSha) : read;
    },
  };
}

function report(read: PullCollection, log: Logger): void {
  if (read.truncated.length > 0) log.warn('pull request read in part', { truncated: read.truncated });
  if (read.firstTimeFrom === 'association') log.info('first-time status from author_association');
}
