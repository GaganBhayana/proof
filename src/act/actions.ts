import { err, ok, type Logger } from 'forge-core';
import { createGitHubRest, upsertStickyComment, type GitHubRest } from 'forge-core/github';
import { CARD_MARKER } from '../card.ts';
import { describeError, type GitHubReaderOptions } from '../collect/github.ts';
import type { Action, StepResult, TriageReport } from '../pipeline.ts';
import { createGitHubWriter, type GitHubWriter, type PullRef } from './github.ts';
import { planCheckRun, planReportLabels } from './plan.ts';

/** Options for {@link createGitHubActions}: the reader's HTTP client and token, plus these. */
export interface GitHubActionOptions extends GitHubReaderOptions {
  /**
   * Login that owns the evidence card, such as `proof[bot]` for the app or `github-actions[bot]`
   * in a workflow. Only a card comment by this login is updated, so a user who pastes the card
   * marker into a comment cannot get it edited or hide the real card.
   */
  readonly botLogin: string;
  /**
   * Create the neutral check run. Defaults to true. Turn it off where the token cannot write
   * checks, such as a workflow's `GITHUB_TOKEN` on a pull request from a fork.
   */
  readonly checkRun?: boolean;
  /** Told what happened to the card. */
  readonly log?: Logger;
}

/** Names of the actions {@link createGitHubActions} returns, in the order they run. */
export const ACTION_NAMES = ['card', 'labels', 'check-run'] as const;

/**
 * The pipeline's actions over the GitHub REST API, in order:
 * - `card` posts the evidence card as one sticky comment, or updates it in place, through
 *   forge-core's `upsertStickyComment` (an unchanged card sends nothing, so re-runs notify no one);
 * - `labels` applies the PR-014a label plan: the priority label is added first, then stale
 *   PRoof labels are removed, so a failure part way never leaves the PR without a priority;
 * - `check-run` creates the neutral check run from the PR-014a plan (unless `checkRun` is false).
 *
 * Each targets the PR in the report. Throws a `TypeError` when `botLogin` is empty (a programmer error).
 */
export function createGitHubActions(options: GitHubActionOptions): Action[] {
  const botLogin = options.botLogin?.trim();
  if (typeof botLogin !== 'string' || botLogin === '') throw new TypeError('botLogin must be the login that owns the evidence card');
  const rest = createGitHubRest({ ...options, userAgent: options.userAgent ?? 'proof' });
  const writer = createGitHubWriter(options);
  const actions: Action[] = [
    { name: 'card', run: (report) => postCard(rest, report, botLogin, options.log) },
    { name: 'labels', run: (report) => syncLabels(rest, writer, report) },
  ];
  if (options.checkRun !== false) actions.push({ name: 'check-run', run: (report) => createCheckRun(writer, report) });
  return actions;
}

function target(report: TriageReport): PullRef {
  return { owner: report.pr.owner, repo: report.pr.repo, number: report.pr.number };
}

async function postCard(rest: GitHubRest, report: TriageReport, author: string, log: Logger | undefined): Promise<StepResult<void>> {
  const posted = await upsertStickyComment(rest, target(report), CARD_MARKER, report.card, { author });
  if (!posted.ok) return err(describeError(posted.error));
  const { action, comment, removed } = posted.value;
  log?.info('evidence card', { action, commentId: comment.id, ...(removed.length > 0 ? { duplicatesRemoved: removed.length } : {}) });
  return ok(undefined);
}

async function syncLabels(rest: GitHubRest, writer: GitHubWriter, report: TriageReport): Promise<StepResult<void>> {
  const plan = planReportLabels(report);
  const pr = target(report);
  if (plan.add.length > 0) {
    const added = await rest.addLabels(pr, pr.number, plan.add);
    if (!added.ok) return err(describeError(added.error));
  }
  for (const name of plan.remove) {
    const removed = await writer.removeLabel(pr, name);
    if (!removed.ok) return err(describeError(removed.error));
  }
  return ok(undefined);
}

async function createCheckRun(writer: GitHubWriter, report: TriageReport): Promise<StepResult<void>> {
  const plan = planCheckRun(report);
  if (!plan.ok) return plan;
  const created = await writer.createCheckRun(target(report), plan.value);
  return created.ok ? ok(undefined) : err(describeError(created.error));
}
