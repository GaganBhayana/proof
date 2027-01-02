import { err, ok } from 'forge-core';
import { CARD_MARKER, cardHeadline, SCORING_DOC_URL } from '../card.ts';
import type { StepResult, TriageReport } from '../pipeline.ts';
import { DEFAULT_POLICY, isExternalAuthor, PRIORITIES, type Policy, type Priority } from '../policy.ts';
import { ciState } from '../score.ts';

/** Name of the check run PRoof creates on the head commit. */
export const CHECK_RUN_NAME = 'PRoof';

/**
 * GitHub's limit on a check run's `output.summary`. The docs say 65,535 characters, but it
 * has been seen enforced in bytes, so PRoof counts UTF-8 bytes, which fits either reading.
 */
export const MAX_CHECK_SUMMARY_BYTES = 65_535;

/** Label changes that leave a PR with exactly one PRoof priority label. Names are as GitHub stores them. */
export interface LabelPlan {
  readonly add: readonly string[];
  readonly remove: readonly string[];
}

/** The body of a "create a check run" request, without the repository. */
export interface CheckRunPlan {
  readonly name: string;
  readonly headSha: string;
  readonly status: 'completed';
  /** Always `neutral`: PRoof informs reviewers and never blocks a merge. */
  readonly conclusion: 'neutral';
  readonly title: string;
  /** The evidence card without its hidden marker, cut on a line boundary to fit GitHub's limit in UTF-8 bytes. */
  readonly summary: string;
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const CUT_NOTE = '\n\n_The card was cut to fit the check run; the PR comment has all of it._\n';
const CLOSE_DETAILS = '\n\n</details>';

/**
 * Works out which labels to add and remove so the PR carries only the label for `priority`.
 *
 * A label is stale when it names another priority, either in the policy's `labels` or in
 * the default `proof: …` names (so renaming labels in `.proof.yml` cleans up the old ones).
 * Names compare without case, as GitHub's do; removals keep the PR's own spelling, since
 * the API removes a label by name. Labels PRoof does not own are never touched.
 */
export function planLabels(current: readonly string[], priority: Priority, labels: Policy['labels'] = DEFAULT_POLICY.labels): LabelPlan {
  const wanted = labels[priority];
  const owned = new Set<string>();
  for (const p of PRIORITIES) owned.add(labels[p].toLowerCase()).add(DEFAULT_POLICY.labels[p].toLowerCase());
  owned.delete(wanted.toLowerCase());

  const seen = new Set<string>();
  const remove: string[] = [];
  for (const name of current) {
    const key = name.toLowerCase();
    if (owned.has(key) && !seen.has(key)) remove.push(name);
    seen.add(key);
  }
  return { add: seen.has(wanted.toLowerCase()) ? [] : [wanted], remove };
}

/** {@link planLabels} for a triaged PR, using its current labels, priority and policy. */
export function planReportLabels(report: Pick<TriageReport, 'pr' | 'score' | 'policy'>): LabelPlan {
  return planLabels(report.pr.labels, report.score.priority, report.policy.labels);
}

/**
 * Builds the neutral check run for a triaged PR: its title is the card headline and its
 * summary the card. Fails when the head SHA is not a 40 or 64 digit hex string, since the
 * check run would land on the wrong commit or be rejected.
 */
export function planCheckRun(report: Pick<TriageReport, 'pr' | 'score' | 'card'>): StepResult<CheckRunPlan> {
  const headSha = report.pr.headSha;
  if (!SHA.test(headSha)) return err('the PR head SHA is not a full commit SHA');
  return ok({
    name: CHECK_RUN_NAME,
    headSha: headSha.toLowerCase(),
    status: 'completed',
    conclusion: 'neutral',
    title: cardHeadline(report.score),
    summary: fitSummary(withoutMarker(report.card)),
  });
}

function withoutMarker(card: string): string {
  return card.startsWith(CARD_MARKER) ? card.slice(CARD_MARKER.length).replace(/^\n+/, '') : card;
}

/**
 * Drops whole lines from the end until the text and a note fit in {@link MAX_CHECK_SUMMARY_BYTES}
 * UTF-8 bytes; never splits a line or a character. A `<details>` block left open by the cut is
 * closed first, so the note is not hidden inside it. The card writes `<details>` and
 * `</details>` on lines of their own, and its untrusted text is HTML-escaped, so counting
 * those lines is enough.
 */
function fitSummary(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_CHECK_SUMMARY_BYTES) return text;
  const noteBytes = Buffer.byteLength(CUT_NOTE, 'utf8');
  const closeBytes = Buffer.byteLength(CLOSE_DETAILS, 'utf8');
  const lines = text.split('\n');
  let bytes = -1; // no joining newline before the first line
  let open = 0;
  let keep = 0;
  let keepOpen = 0;
  for (const [i, line] of lines.entries()) {
    bytes += 1 + Buffer.byteLength(line, 'utf8');
    if (line === '<details>') open++;
    else if (line === '</details>' && open > 0) open--;
    if (bytes + open * closeBytes + noteBytes > MAX_CHECK_SUMMARY_BYTES) {
      if (bytes > MAX_CHECK_SUMMARY_BYTES) break;
      continue;
    }
    keep = i + 1;
    keepOpen = open;
  }
  const kept = lines.slice(0, keep).join('\n').trimEnd();
  return kept === '' ? CUT_NOTE.trimStart() : kept + CLOSE_DETAILS.repeat(keepOpen) + CUT_NOTE;
}

/** Hidden first line of the comment PRoof posts when it closes a PR; it marks the comment as PRoof's. */
export const CLOSE_MARKER = '<!-- proof:auto-close -->';

/**
 * Why {@link planAutoClose} leaves a PR open:
 * - `off`: `autoClose.enabled` is false; `not-confirmed`: `enabled` without `confirm`
 *   (`parsePolicy` rejects that, but a hand-built policy could carry it);
 * - `priority`: the PR is not `low-evidence`; `not-external`: the policy does not count its author as external;
 * - `truncated`: the PR was read only in part; `ci-pending`: the `ci` check is on and CI is still
 *   running, so its points are not in the score;
 * - `history-truncated`: the PR's event history was read only in part;
 * - `reopened`: someone reopened the PR after it was closed once, so a person has decided;
 * - `closed`: the PR is already closed;
 * - `no-card`: this triage's evidence card is not on the PR (the card action failed), so the close
 *   comment would point to a card that is missing or out of date.
 */
export type AutoCloseSkip =
  | 'off'
  | 'not-confirmed'
  | 'priority'
  | 'not-external'
  | 'truncated'
  | 'ci-pending'
  | 'history-truncated'
  | 'reopened'
  | 'closed'
  | 'no-card';

/** What the auto-close action read from GitHub before deciding. */
export interface CloseHistory {
  /** Whether every page of the PR's issue events was read. */
  readonly complete: boolean;
  /** Whether the events hold a `reopened` event, by anyone. */
  readonly reopened: boolean;
  /** Whether the PR is closed now: its last `closed` or `reopened` event is `closed`. */
  readonly closed: boolean;
  /** Whether a close comment by PRoof (first line {@link CLOSE_MARKER}) is already on the PR. */
  readonly commented: boolean;
  /** Whether PRoof's evidence card on the PR is this triage's card, as the card action left it. */
  readonly carded: boolean;
}

/** The auto-close decision. `comment` is absent when PRoof's close comment is already on the PR. */
export type AutoClosePlan = { readonly close: false; readonly reason: AutoCloseSkip } | { readonly close: true; readonly comment?: string };

/** The parts of a report auto-close reads. */
export type AutoCloseReport = Pick<TriageReport, 'pr' | 'policy' | 'score'>;

/**
 * The reasons to leave a PR open that need nothing but the report, or `undefined` when only the
 * PR's history (see {@link planAutoClose}) can still stop the close. The auto-close action calls
 * this first, so a repository with auto-close off makes no extra request.
 */
export function autoCloseSkip(report: AutoCloseReport): AutoCloseSkip | undefined {
  const { autoClose, external } = report.policy;
  if (autoClose.enabled !== true) return 'off';
  if (autoClose.confirm !== true) return 'not-confirmed';
  if (report.score.priority !== 'low-evidence') return 'priority';
  if (!isExternalAuthor(report.pr.author, external)) return 'not-external';
  if ((report.pr.truncated ?? []).length > 0) return 'truncated';
  if (report.policy.checks.ci && ciState(report.pr.checks) === 'pending') return 'ci-pending';
  return undefined;
}

/**
 * Decides whether to close a triaged PR (PLAN requirement 11). It closes only when
 * {@link autoCloseSkip} finds no reason not to, the event history was read in full, nobody has
 * reopened the PR, it is still open and this triage's card is on it. The close comment is planned
 * only when PRoof's is not already on the PR, so a retried close never posts it twice.
 */
export function planAutoClose(report: AutoCloseReport, history: CloseHistory): AutoClosePlan {
  const skip = autoCloseSkip(report);
  if (skip !== undefined) return { close: false, reason: skip };
  if (!history.complete) return { close: false, reason: 'history-truncated' };
  if (history.reopened) return { close: false, reason: 'reopened' };
  if (history.closed) return { close: false, reason: 'closed' };
  if (!history.carded) return { close: false, reason: 'no-card' };
  return history.commented ? { close: true } : { close: true, comment: closeComment(report) };
}

/**
 * The comment posted before PRoof closes a PR. It is built only from PRoof's own numbers and
 * fixed text, never from the PR's title, body, files or the author's login, so untrusted text
 * cannot reach it.
 */
export function closeComment(report: Pick<TriageReport, 'policy' | 'score'>): string {
  const floor = report.policy.thresholds['needs-info'];
  return [
    CLOSE_MARKER,
    '**PRoof closed this pull request automatically.**',
    '',
    `Its evidence score is ${whole(report.score.score)}/100, below ${whole(floor)}, and this repository has turned on auto-close for`,
    'pull requests with little evidence. This is not a judgement of you or your idea: the evidence card on this',
    'pull request lists what would help, such as a linked issue, tests or passing CI.',
    '',
    'A maintainer can reopen it, and PRoof will not close it again. If you think this was a mistake, reply here.',
    '',
    `_How the score works: ${SCORING_DOC_URL}_`,
  ].join('\n');
}

/** A score or threshold as a plain integer, so no other text can come through. */
function whole(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value)) : '0';
}
