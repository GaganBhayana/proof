import { err, ok, type Logger } from 'forge-core';
import { createGitHubRest, isSticky, upsertStickyComment, type GitHubRest } from 'forge-core/github';
import { CARD_MARKER } from '../card.ts';
import { createGitHubReader, describeError, repoPath, type GitHubReader, type GitHubReaderOptions } from '../collect/github.ts';
import type { Action, StepResult, TriageReport } from '../pipeline.ts';
import { createGitHubWriter, type GitHubWriter, type PullRef } from './github.ts';
import { autoCloseSkip, CLOSE_MARKER, planAutoClose, planCheckRun, planReportLabels, type CloseHistory } from './plan.ts';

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
  /** Told what happened to the card and whether a PR was auto-closed. */
  readonly log?: Logger;
}

/** Names of the actions {@link createGitHubActions} returns, in the order they run. */
export const ACTION_NAMES = ['card', 'labels', 'check-run', 'auto-close'] as const;

/**
 * Pages of a PR's issue events read before an auto-close, 100 events each. A history longer than
 * this is incomplete, and an incomplete history never closes.
 */
export const EVENT_PAGES = 3;

/**
 * The pipeline's actions over the GitHub REST API, in order:
 * - `card` posts the evidence card as one sticky comment, or updates it in place, through
 *   forge-core's `upsertStickyComment` (an unchanged card sends nothing, so re-runs notify no one);
 * - `labels` applies the PR-014a label plan: the priority label is added first, then stale
 *   PRoof labels are removed, so a failure part way never leaves the PR without a priority;
 * - `check-run` creates the neutral check run from the PR-014a plan (unless `checkRun` is false);
 * - `auto-close` closes a `low-evidence` PR by an external author with a short comment, only when
 *   the policy sets `autoClose.enabled` and `autoClose.confirm` (see `planAutoClose`) and this
 *   run's card is on the PR (so a failed `card` action never leads to a close). With
 *   auto-close off it sends no request. Otherwise it reads the PR's issue events and comments
 *   first; it posts the comment (once, by {@link CLOSE_MARKER}) and closes only when the comment
 *   is on the PR, so a PR is never closed without its explanation.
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
  const reader = createGitHubReader(options);
  actions.push({ name: 'auto-close', run: (report) => autoClose({ rest, reader, writer, botLogin, log: options.log }, report) });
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

interface CloseDeps {
  readonly rest: GitHubRest;
  readonly reader: GitHubReader;
  readonly writer: GitHubWriter;
  readonly botLogin: string;
  readonly log: Logger | undefined;
}

async function autoClose(deps: CloseDeps, report: TriageReport): Promise<StepResult<void>> {
  const skip = autoCloseSkip(report);
  if (skip === 'off') return ok(undefined);
  if (skip !== undefined) return skipped(deps.log, report, skip);
  const pr = target(report);
  const history = await readCloseHistory(deps, report);
  if (!history.ok) return history;
  const plan = planAutoClose(report, history.value);
  if (!plan.close) return skipped(deps.log, report, plan.reason);
  if (plan.comment !== undefined) {
    const posted = await deps.rest.createIssueComment(pr, pr.number, plan.comment);
    if (!posted.ok) return err(describeError(posted.error));
  }
  const closed = await deps.writer.closePullRequest(pr);
  if (!closed.ok) return err(describeError(closed.error));
  deps.log?.info('auto-close', { number: pr.number, action: 'closed', commented: plan.comment !== undefined });
  return ok(undefined);
}

function skipped(log: Logger | undefined, report: TriageReport, reason: string): StepResult<void> {
  log?.info('auto-close', { number: report.pr.number, action: 'skipped', reason });
  return ok(undefined);
}

/**
 * Reads the PR's issue events (up to {@link EVENT_PAGES} pages) and its comments into a {@link CloseHistory}.
 * The card counts only when its body is this report's card, as `upsertStickyComment` wrote it, so a
 * failed card action earlier in the run (a stale card or none) never leads to a close.
 */
async function readCloseHistory(deps: CloseDeps, report: TriageReport): Promise<StepResult<CloseHistory>> {
  const pr = target(report);
  const path = repoPath(pr, 'issues', pr.number, 'events');
  if (path === undefined) return err('INVALID_INPUT: the owner or repository is not a valid GitHub name');
  const listed = await deps.reader.list(path, EVENT_PAGES);
  if (!listed.ok) return err(describeError(listed.error));
  const events = eventNames(listed.value.pages);
  if (events === undefined) return err('UPSTREAM: the issue events response is not a list of events');
  const comments = await deps.rest.listIssueComments(pr, pr.number);
  if (!comments.ok) return err(describeError(comments.error));
  const last = events.filter((e) => e === 'closed' || e === 'reopened').at(-1);
  return ok({
    complete: !listed.value.truncated,
    reopened: events.includes('reopened'),
    closed: last === 'closed',
    commented: comments.value.some((c) => isSticky(c, CLOSE_MARKER, deps.botLogin)),
    carded: comments.value.some((c) => isSticky(c, CARD_MARKER, deps.botLogin) && sameText(c.body ?? '', cardBody(report.card))),
  });
}

/** The `event` name of every issue event, oldest first, or `undefined` when a page is not a list of events. */
function eventNames(pages: readonly unknown[]): string[] | undefined {
  const names: string[] = [];
  for (const page of pages) {
    if (!Array.isArray(page)) return undefined;
    for (const item of page) {
      const name = typeof item === 'object' && item !== null ? (item as Record<string, unknown>)['event'] : undefined;
      if (typeof name !== 'string') return undefined;
      names.push(name);
    }
  }
  return names;
}

/** The card's body as `upsertStickyComment` sends it: with {@link CARD_MARKER} as its first line. */
function cardBody(card: string): string {
  return card.split('\n', 1)[0]?.trimEnd() === CARD_MARKER ? card : `${CARD_MARKER}\n${card}`;
}

/** Equal texts, ignoring CRLF versus LF as `upsertStickyComment` does. */
function sameText(a: string, b: string): boolean {
  return a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');
}
