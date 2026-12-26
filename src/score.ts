import type { ProvenanceReport } from './checks/provenance.ts';
import type { ChurnFlag, DocsOnlySignal } from './checks/scope.ts';
import type { TestSignals, WeakeningKind } from './checks/tests.ts';
import { BUILD_OUTPUT_ID } from './rules/build-output.ts';
import { DEFAULT_POLICY, type CheckName, type Policy, type Priority } from './policy.ts';
import type { CheckOutcome, CheckResult, Evidence, LinkedIssueRef } from './types.ts';

/** Every score starts here before points are added or removed. */
export const BASE_SCORE = 50;

/** Overall CI state of the head commit. */
export type CiState = 'passing' | 'failing' | 'pending' | 'none';

/** What the checks found, gathered for scoring. Leave a signal out when its check did not run. */
export interface ScoreSignals {
  readonly linkedIssues?: readonly LinkedIssueRef[];
  /** Best issue/diff match from 0 to 1 (`MatchReport.score`). */
  readonly issueMatch?: number;
  readonly tests?: TestSignals;
  readonly churn?: readonly ChurnFlag[];
  /** From `analyzeScope`; scored only when `docsOnly` is true. */
  readonly docsOnly?: DocsOnlySignal;
  readonly ci?: CiState;
  /** True when the repro fails on the base commit and passes on the head commit. */
  readonly reproVerified?: boolean;
  /** Runs behind `reproVerified`, from `reproSignals`. Shown on the `reproduce` check; quotes are escaped by the card. */
  readonly reproEvidence?: readonly Evidence[];
  /** Results of `evaluateRules`. Their points are replaced by `weights.ruleViolation` (`weights.buildOutput` for committed build output). */
  readonly rules?: readonly CheckResult[];
  /** Agents named in commit trailers. Informational: never scored. */
  readonly provenance?: ProvenanceReport;
}

/** One line of the score breakdown. */
export interface ScoreLine {
  /** A check id, or `rules` for the capped total of every rule result. */
  readonly id: string;
  readonly points: number;
  readonly message: string;
}

/** Outcome of {@link scoreChecks}. */
export interface Score {
  /** Whole number from 0 to 100. */
  readonly score: number;
  readonly priority: Priority;
  /** {@link BASE_SCORE} plus every line's points, before rounding and clamping. */
  readonly raw: number;
  /** In input order; the rules line sits where the first rule result was. */
  readonly breakdown: readonly ScoreLine[];
}

const FAILING: ReadonlySet<CheckOutcome['conclusion']> = new Set(['failure', 'timed_out', 'cancelled', 'action_required']);

/**
 * Sums CI outcomes into one state: any failure, time-out, cancellation or required
 * action fails; otherwise anything still running is pending; otherwise at least one
 * success passes. Neutral and skipped checks count for nothing.
 */
export function ciState(checks: readonly CheckOutcome[]): CiState {
  if (checks.some((c) => FAILING.has(c.conclusion))) return 'failing';
  if (checks.some((c) => c.conclusion === 'pending')) return 'pending';
  return checks.some((c) => c.conclusion === 'success') ? 'passing' : 'none';
}

const WEAKENING_NOTES: Readonly<Record<WeakeningKind, string>> = {
  removed: 'Assertion removed with nothing in its place',
  loosened: 'Assertion loosened to a weaker matcher',
  'expectation-changed': 'Expected value changed with no source change',
};

/** The `tests.removed-or-skipped` message: deleted or skipped tests, weakened assertions, or neither. */
function lostMessage(t: TestSignals): string {
  const lost = t.deleted.length + t.newlySkipped.length;
  const weakened = t.assertionsWeakened.length;
  const parts = [
    ...(lost > 0 ? [`Deletes or skips tests (${lost})`] : []),
    ...(weakened > 0 ? [`${lost > 0 ? 'weakens' : 'Weakens'} ${weakened} assertion(s) while changing no source`] : []),
  ];
  return parts.length > 0 ? parts.join(' and ') : 'No tests deleted or skipped';
}

/**
 * Turns signals into `CheckResult`s whose points come from the policy weights.
 * Only checks enabled in `policy.checks` produce results. A linked issue earns its
 * bonus only through a closing keyword (`fixes #12`); a bare mention is too weak.
 * The match bonus is `weights.issueMatch` scaled by the 0–1 match. A docs-only PR earns
 * `weights.docsOnly` as `scope.docs-only`; other PRs get no result for it.
 */
export function signalChecks(signals: ScoreSignals, policy: Policy = DEFAULT_POLICY): CheckResult[] {
  const w = policy.weights;
  const on = policy.checks;
  const out: CheckResult[] = [];
  const add = (id: string, passed: boolean, points: number, message: string, evidence: readonly Evidence[] = []) =>
    out.push({ id, passed, points, message, evidence });

  if (on['linked-issue'] && signals.linkedIssues) {
    const closing = signals.linkedIssues.filter((l) => l.strength === 'closing');
    const evidence = signals.linkedIssues.map((l) => ({ note: `${l.strength === 'closing' ? 'Closes' : 'Mentions'} ${l.owner}/${l.repo}#${l.number}` }));
    const message =
      closing.length > 0 ? 'Links an issue it closes' : signals.linkedIssues.length > 0 ? 'Only mentions an issue; no closing keyword' : 'No linked issue';
    add('linked-issue', closing.length > 0, closing.length > 0 ? w.linkedIssue : 0, message, evidence);
  }
  if (on.match && signals.issueMatch !== undefined) {
    const match = Number.isFinite(signals.issueMatch) ? Math.min(Math.max(signals.issueMatch, 0), 1) : 0;
    add('match', match > 0, w.issueMatch * match, `Diff matches the linked issue at ${Math.round(match * 100)}%`);
  }
  if (on.tests && signals.tests) {
    const t = signals.tests;
    const changed = [...t.added, ...t.modified];
    const changedEvidence = changed.map((f) => ({ note: `Test file ${f.change}`, file: f.path }));
    const changedMessage = changed.length > 0 ? `Adds or changes ${changed.length} test file(s)` : 'No test changes';
    add('tests.added', changed.length > 0, changed.length > 0 ? w.testsAdded : 0, changedMessage, changedEvidence);
    const lost = t.deleted.length + t.newlySkipped.length + t.assertionsWeakened.length;
    const lostEvidence = [
      ...t.deleted.map((f) => ({ note: 'Test file deleted', file: f.path })),
      ...t.newlySkipped.map((s) => ({ note: `New skip marker ${s.marker}`, file: s.file, line: s.line, quote: s.quote })),
      ...t.assertionsWeakened.map((a) => ({ note: WEAKENING_NOTES[a.kind], file: a.file, line: a.line, quote: a.quote })),
    ];
    add('tests.removed-or-skipped', lost === 0, lost > 0 ? w.testsRemovedOrSkipped : 0, lostMessage(t), lostEvidence);
  }
  if (on.ci && signals.ci !== undefined) {
    const points = signals.ci === 'passing' ? w.ciPassing : signals.ci === 'failing' ? w.ciFailing : 0;
    add('ci', signals.ci !== 'failing', points, `CI is ${signals.ci === 'none' ? 'not reported' : signals.ci}`);
  }
  if (on.scope && signals.churn) {
    const churn = signals.churn;
    const message = churn.length > 0 ? churn.map((c) => c.message).join('; ') : 'No unrelated churn';
    add('scope.churn', churn.length === 0, churn.length > 0 ? w.unrelatedChurn : 0, message, churn.flatMap((c) => c.evidence));
  }
  // Only a docs-only PR gets a result: a code change is not short of anything here, so there is no tip to give.
  if (on.scope && signals.docsOnly?.docsOnly === true) {
    add('scope.docs-only', true, w.docsOnly, signals.docsOnly.message, signals.docsOnly.evidence);
  }
  if (on.reproduce && signals.reproVerified !== undefined) {
    const verified = signals.reproVerified;
    add('reproduce', verified, verified ? w.reproVerified : 0, verified ? 'Repro fails before the change and passes after' : 'Repro not verified', signals.reproEvidence);
  }
  if (on.rules && signals.rules) {
    for (const rule of signals.rules) out.push({ ...rule, points: rule.passed ? 0 : rule.id === BUILD_OUTPUT_ID ? w.buildOutput : w.ruleViolation });
  }
  if (on.provenance && signals.provenance) {
    const check = provenanceCheck(signals.provenance);
    if (check !== undefined) out.push(check);
  }
  return out;
}

/**
 * The informational `provenance` result: which known coding agents the commit trailers name,
 * worth 0 points. `undefined` when none is named, since no trailer says nothing about who wrote a PR.
 * The text holds only agent names from the fixed list and counts, never commit text.
 */
export function provenanceCheck(report: ProvenanceReport): CheckResult | undefined {
  if (report.agents.length === 0) return undefined;
  const total = report.commitsChecked;
  const names = report.agents.map((a) => a.agent).join(', ');
  return {
    id: 'provenance',
    passed: true,
    points: 0,
    informational: true,
    message: `Commit trailers name ${report.agents.length === 1 ? 'a coding agent' : 'coding agents'}: ${names}. Shown for context; it does not change the score.`,
    evidence: report.agents.map((a) => ({ note: `${a.agent} named in ${a.commits} of ${total} commit${total === 1 ? '' : 's'}` })),
  };
}

/** Maps a 0–100 score to a priority using the policy thresholds. */
export function priorityFor(score: number, thresholds: Policy['thresholds'] = DEFAULT_POLICY.thresholds): Priority {
  if (score >= thresholds['review-now']) return 'review-now';
  return score >= thresholds['needs-info'] ? 'needs-info' : 'low-evidence';
}

const CHECK_PREFIX: Readonly<Record<string, CheckName>> = {
  'linked-issue': 'linked-issue',
  match: 'match',
  scope: 'scope',
  tests: 'tests',
  rules: 'rules',
  ci: 'ci',
  reproduce: 'reproduce',
  provenance: 'provenance',
};

/**
 * Combines check results into a score of {@link BASE_SCORE} plus their points,
 * rounded and clamped to 0–100, and a priority. Results of checks disabled in the
 * policy are left out. Results with ids under `rules.` are summed into one `rules`
 * line, floored at `weights.rulesTotalMin` so many broken rules cannot sink a PR alone.
 * Informational results (such as `provenance`) are left out entirely, whatever their points.
 * Throws a `RangeError` for a result with non-finite points (a bug in a check).
 */
export function scoreChecks(checks: readonly CheckResult[], policy: Policy = DEFAULT_POLICY): Score {
  const breakdown: ScoreLine[] = [];
  let rulesIndex = -1;
  let rulesPoints = 0;
  let broken = 0;
  for (const check of checks) {
    if (check.informational === true) continue;
    if (!Number.isFinite(check.points)) throw new RangeError(`check ${check.id} has non-finite points: ${check.points}`);
    const prefix = check.id.split('.')[0] ?? '';
    // hasOwn, so an id such as `constructor` is an unknown id, not an Object.prototype key.
    const name = Object.hasOwn(CHECK_PREFIX, prefix) ? CHECK_PREFIX[prefix] : undefined;
    if (name !== undefined && !policy.checks[name]) continue;
    if (name === 'rules') {
      if (rulesIndex < 0) rulesIndex = breakdown.push({ id: 'rules', points: 0, message: '' }) - 1;
      rulesPoints += check.points;
      if (!check.passed) broken++;
      continue;
    }
    breakdown.push({ id: check.id, points: check.points, message: check.message });
  }
  if (rulesIndex >= 0) {
    const points = Math.max(rulesPoints, policy.weights.rulesTotalMin);
    const capped = points !== rulesPoints ? ` (capped at ${points})` : '';
    breakdown[rulesIndex] = { id: 'rules', points, message: broken === 0 ? 'Follows the project rules' : `Breaks ${broken} project rule(s)${capped}` };
  }
  const raw = breakdown.reduce((sum, line) => sum + line.points, BASE_SCORE);
  const score = Math.min(100, Math.max(0, Math.round(raw)));
  return { score, priority: priorityFor(score, policy.thresholds), raw, breakdown };
}
