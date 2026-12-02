import { matchIssues } from '../src/checks/match.ts';
import { analyzeScope } from '../src/checks/scope.ts';
import { analyzeTests } from '../src/checks/tests.ts';
import { extractLinkedIssues } from '../src/extract/links.ts';
import { DEFAULT_POLICY, isExternalAuthor, PRIORITIES, type Policy, type Priority } from '../src/policy.ts';
import { extractContributingRules, type RuleSources, type SourceDoc } from '../src/rules/contributing.ts';
import { evaluateRules } from '../src/rules/evaluate.ts';
import { ciState, scoreChecks, signalChecks, type ScoreSignals } from '../src/score.ts';
import type { IssueSnapshot, PrSnapshot } from '../src/types.ts';

/** One labelled PR in `eval/dataset.jsonl`. */
export interface EvalCase {
  /** Unique, kebab-case. */
  readonly id: string;
  /** Why the case is labelled the way it is. */
  readonly note: string;
  /** The priority a maintainer would want for this PR. */
  readonly expected: Priority;
  /** The PR. `linkedIssues` may be left out; it is then extracted from the title and body, as the collector will. */
  readonly pr: Omit<PrSnapshot, 'linkedIssues'> & { readonly linkedIssues?: PrSnapshot['linkedIssues'] };
  /** Issues the PR links to, used for the issue/diff match. */
  readonly issues: readonly IssueSnapshot[];
  readonly contributing?: SourceDoc;
  readonly prTemplate?: SourceDoc;
}

/** What PRoof decided for one case. */
export interface Prediction {
  readonly id: string;
  readonly expected: Priority;
  readonly predicted: Priority;
  readonly score: number;
  readonly firstTime: boolean;
}

/** Precision and recall for one priority. `undefined` when the denominator is 0. */
export interface ClassMetrics {
  readonly priority: Priority;
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly precision: number | undefined;
  readonly recall: number | undefined;
}

/** Summary of a run. */
export interface Metrics {
  readonly total: number;
  readonly correct: number;
  readonly accuracy: number;
  readonly perClass: readonly ClassMetrics[];
  /** `confusion[expected][predicted]` counts. */
  readonly confusion: Readonly<Record<Priority, Readonly<Record<Priority, number>>>>;
  /** First-time contributors' PRs that PRoof ranked worse than a maintainer would. */
  readonly firstTime: { readonly total: number; readonly falsePositives: number; readonly rate: number; readonly ids: readonly string[] };
}

/** Outcome of {@link parseDataset}. */
export type DatasetResult = { readonly ok: true; readonly cases: readonly EvalCase[] } | { readonly ok: false; readonly errors: readonly string[] };

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDoc(value: unknown): boolean {
  return isRecord(value) && typeof value['path'] === 'string' && typeof value['text'] === 'string';
}

/** Structural checks on one parsed line. Returns problems, or an empty list. */
function caseProblems(value: unknown): string[] {
  if (!isRecord(value)) return ['not a JSON object'];
  const problems: string[] = [];
  if (typeof value['id'] !== 'string' || !ID.test(value['id'])) problems.push('id must be kebab-case');
  if (typeof value['note'] !== 'string' || value['note'].trim() === '') problems.push('note is required');
  if (!PRIORITIES.includes(value['expected'] as Priority)) problems.push(`expected must be one of ${PRIORITIES.join(', ')}`);
  const pr = value['pr'];
  if (!isRecord(pr)) {
    problems.push('pr must be an object');
  } else {
    for (const key of ['owner', 'repo', 'title', 'body', 'baseSha', 'headSha']) if (typeof pr[key] !== 'string') problems.push(`pr.${key} must be a string`);
    if (!Number.isSafeInteger(pr['number'])) problems.push('pr.number must be an integer');
    for (const key of ['files', 'labels', 'checks', 'commitMessages']) if (!Array.isArray(pr[key])) problems.push(`pr.${key} must be an array`);
    if ('linkedIssues' in pr && !Array.isArray(pr['linkedIssues'])) problems.push('pr.linkedIssues must be an array when present');
    const author = pr['author'];
    if (!isRecord(author) || typeof author['login'] !== 'string' || typeof author['isFirstTime'] !== 'boolean' || typeof author['isBot'] !== 'boolean') {
      problems.push('pr.author needs login, association, isFirstTime and isBot');
    } else if (!isExternalAuthor(author as unknown as PrSnapshot['author'])) {
      problems.push('pr.author is not an external author, so PRoof would not triage this PR');
    }
  }
  if (!Array.isArray(value['issues'])) problems.push('issues must be an array');
  for (const key of ['contributing', 'prTemplate']) if (key in value && !isDoc(value[key])) problems.push(`${key} needs path and text`);
  return problems;
}

/**
 * Parses JSON Lines into eval cases. Blank lines are skipped. Every problem is reported
 * with its 1-based line number, and duplicate ids are errors.
 */
export function parseDataset(text: string): DatasetResult {
  const cases: EvalCase[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === '') return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      errors.push(`line ${index + 1}: invalid JSON`);
      return;
    }
    const problems = caseProblems(value);
    if (problems.length > 0) {
      errors.push(...problems.map((p) => `line ${index + 1}: ${p}`));
      return;
    }
    const c = value as EvalCase;
    if (seen.has(c.id)) {
      errors.push(`line ${index + 1}: duplicate id ${c.id}`);
      return;
    }
    seen.add(c.id);
    cases.push(c);
  });
  if (errors.length === 0 && cases.length === 0) errors.push('dataset is empty');
  return errors.length > 0 ? { ok: false, errors } : { ok: true, cases };
}

/** Runs every M0 check on a case and scores it, as the app will once wired up. */
export function triage(c: EvalCase, policy: Policy = DEFAULT_POLICY): { readonly score: number; readonly priority: Priority } {
  const linkedIssues = c.pr.linkedIssues ?? extractLinkedIssues(c.pr, c.pr);
  const pr: PrSnapshot = { ...c.pr, linkedIssues };
  const sources: RuleSources = {
    ...(c.contributing ? { contributing: c.contributing } : {}),
    ...(c.prTemplate ? { prTemplate: c.prTemplate } : {}),
  };
  const signals: ScoreSignals = {
    linkedIssues,
    ...(c.issues.length > 0 ? { issueMatch: matchIssues(c.issues, pr.files).score } : {}),
    tests: analyzeTests(pr.files),
    churn: analyzeScope(pr.files).churn,
    ci: ciState(pr.checks),
    rules: evaluateRules(extractContributingRules(sources), pr),
  };
  const { score, priority } = scoreChecks(signalChecks(signals, policy), policy);
  return { score, priority };
}

/** Triage every case. */
export function predict(cases: readonly EvalCase[], policy: Policy = DEFAULT_POLICY): Prediction[] {
  return cases.map((c) => {
    const { score, priority } = triage(c, policy);
    return { id: c.id, expected: c.expected, predicted: priority, score, firstTime: c.pr.author.isFirstTime };
  });
}

const rank = (p: Priority): number => PRIORITIES.indexOf(p);
const ratio = (num: number, den: number): number | undefined => (den === 0 ? undefined : num / den);

/**
 * Accuracy, per-priority precision and recall, the confusion matrix, and false positives on
 * first-time contributors: their PRs that PRoof put in a lower priority than expected
 * (for example `needs-info` for a PR that deserved `review-now`). Ranking a newcomer too low
 * is the costly mistake, so a too-high ranking does not count here.
 */
export function evaluate(predictions: readonly Prediction[]): Metrics {
  const confusion = Object.fromEntries(PRIORITIES.map((e) => [e, Object.fromEntries(PRIORITIES.map((p) => [p, 0]))])) as Record<Priority, Record<Priority, number>>;
  for (const p of predictions) confusion[p.expected][p.predicted] += 1;
  const perClass = PRIORITIES.map((priority): ClassMetrics => {
    const tp = confusion[priority][priority];
    const predictedAs = PRIORITIES.reduce((sum, e) => sum + confusion[e][priority], 0);
    const actual = PRIORITIES.reduce((sum, p) => sum + confusion[priority][p], 0);
    return {
      priority,
      truePositives: tp,
      falsePositives: predictedAs - tp,
      falseNegatives: actual - tp,
      precision: ratio(tp, predictedAs),
      recall: ratio(tp, actual),
    };
  });
  const correct = predictions.filter((p) => p.predicted === p.expected).length;
  const firstTimers = predictions.filter((p) => p.firstTime);
  const hurt = firstTimers.filter((p) => rank(p.predicted) > rank(p.expected));
  return {
    total: predictions.length,
    correct,
    accuracy: ratio(correct, predictions.length) ?? 0,
    perClass,
    confusion,
    firstTime: { total: firstTimers.length, falsePositives: hurt.length, rate: ratio(hurt.length, firstTimers.length) ?? 0, ids: hurt.map((p) => p.id) },
  };
}

const pct = (value: number | undefined): string => (value === undefined ? '–' : `${(value * 100).toFixed(1)}%`);

/** Renders the metrics and every mismatch as Markdown tables. */
export function renderReport(metrics: Metrics, predictions: readonly Prediction[]): string {
  const lines = [
    '## PRoof eval',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Cases | ${metrics.total} |`,
    `| Accuracy | ${pct(metrics.accuracy)} (${metrics.correct}/${metrics.total}) |`,
    `| False positives on first-time contributors | ${pct(metrics.firstTime.rate)} (${metrics.firstTime.falsePositives}/${metrics.firstTime.total}) |`,
    '',
    '| Priority | Precision | Recall | TP | FP | FN |',
    '| --- | --- | --- | --- | --- | --- |',
    ...metrics.perClass.map((c) => `| ${c.priority} | ${pct(c.precision)} | ${pct(c.recall)} | ${c.truePositives} | ${c.falsePositives} | ${c.falseNegatives} |`),
    '',
    `| Expected ↓ / predicted → | ${PRIORITIES.join(' | ')} |`,
    `| --- | ${PRIORITIES.map(() => '---').join(' | ')} |`,
    ...PRIORITIES.map((e) => `| ${e} | ${PRIORITIES.map((p) => metrics.confusion[e][p]).join(' | ')} |`),
  ];
  const misses = predictions.filter((p) => p.predicted !== p.expected);
  if (misses.length > 0) {
    lines.push('', '| Mismatch | Expected | Predicted | Score | First-time |', '| --- | --- | --- | --- | --- |');
    for (const p of misses) lines.push(`| ${p.id} | ${p.expected} | ${p.predicted} | ${p.score} | ${p.firstTime ? 'yes' : 'no'} |`);
  }
  return `${lines.join('\n')}\n`;
}
