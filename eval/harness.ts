import { extractLinkedIssues } from '../src/extract/links.ts';
import { triagePr } from '../src/pipeline.ts';
import { DEFAULT_POLICY, isExternalAuthor, PRIORITIES, type Policy, type Priority } from '../src/policy.ts';
import type { RuleSources, SourceDoc } from '../src/rules/contributing.ts';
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
  /** The root `.gitignore` at the base commit. */
  readonly gitignore?: SourceDoc;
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

const FILE_STATUSES: readonly string[] = ['added', 'modified', 'removed', 'renamed', 'copied', 'changed', 'unchanged'];
const CONCLUSIONS: readonly string[] = ['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'pending'];

const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

/** Checks every entry of the array at `where`, if it is an array. `check` returns problems for one entry. */
function entryProblems(list: unknown, where: string, check: (entry: Record<string, unknown>) => string[]): string[] {
  if (!Array.isArray(list)) return [`${where} must be an array`];
  return list.flatMap((entry, i) => (isRecord(entry) ? check(entry) : ['must be an object']).map((p) => `${where}[${i}] ${p}`));
}

function stringListProblems(list: unknown, where: string): string[] {
  if (!Array.isArray(list)) return [`${where} must be an array`];
  return list.flatMap((entry, i) => (typeof entry === 'string' ? [] : [`${where}[${i}] must be a string`]));
}

function fileProblems(f: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (typeof f['path'] !== 'string' || f['path'] === '') problems.push('path must be a non-empty string');
  if (!FILE_STATUSES.includes(f['status'] as string)) problems.push(`status must be one of ${FILE_STATUSES.join(', ')}`);
  for (const key of ['additions', 'deletions']) if (!isCount(f[key])) problems.push(`${key} must be an integer >= 0`);
  for (const key of ['patch', 'previousPath']) if (key in f && typeof f[key] !== 'string') problems.push(`${key} must be a string when present`);
  return problems;
}

function checkProblems(c: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (typeof c['name'] !== 'string') problems.push('name must be a string');
  if (!CONCLUSIONS.includes(c['conclusion'] as string)) problems.push(`conclusion must be one of ${CONCLUSIONS.join(', ')}`);
  return problems;
}

function linkProblems(l: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const key of ['owner', 'repo']) if (typeof l[key] !== 'string') problems.push(`${key} must be a string`);
  if (!Number.isSafeInteger(l['number'])) problems.push('number must be an integer');
  if (l['strength'] !== 'closing' && l['strength'] !== 'mention') problems.push('strength must be closing or mention');
  return problems;
}

function issueProblems(issue: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const key of ['owner', 'repo', 'title', 'body']) if (typeof issue[key] !== 'string') problems.push(`${key} must be a string`);
  if (!Number.isSafeInteger(issue['number'])) problems.push('number must be an integer');
  if (issue['state'] !== 'open' && issue['state'] !== 'closed') problems.push('state must be open or closed');
  problems.push(...stringListProblems(issue['labels'], 'labels'));
  return problems;
}

function authorProblems(author: unknown): string[] {
  if (!isRecord(author)) return ['pr.author must be an object'];
  const problems: string[] = [];
  for (const key of ['login', 'association']) if (typeof author[key] !== 'string') problems.push(`pr.author.${key} must be a string`);
  for (const key of ['isFirstTime', 'isBot']) if (typeof author[key] !== 'boolean') problems.push(`pr.author.${key} must be a boolean`);
  if (problems.length === 0 && !isExternalAuthor(author as unknown as PrSnapshot['author'])) {
    problems.push('pr.author is not an external author, so PRoof would not triage this PR');
  }
  return problems;
}

function prProblems(pr: unknown): string[] {
  if (!isRecord(pr)) return ['pr must be an object'];
  const problems: string[] = [];
  for (const key of ['owner', 'repo', 'title', 'body', 'baseSha', 'headSha']) if (typeof pr[key] !== 'string') problems.push(`pr.${key} must be a string`);
  if (!Number.isSafeInteger(pr['number'])) problems.push('pr.number must be an integer');
  problems.push(...authorProblems(pr['author']));
  problems.push(...entryProblems(pr['files'], 'pr.files', fileProblems));
  problems.push(...entryProblems(pr['checks'], 'pr.checks', checkProblems));
  problems.push(...stringListProblems(pr['labels'], 'pr.labels'));
  problems.push(...stringListProblems(pr['commitMessages'], 'pr.commitMessages'));
  if ('linkedIssues' in pr) problems.push(...entryProblems(pr['linkedIssues'], 'pr.linkedIssues', linkProblems));
  return problems;
}

/**
 * Structural checks on one parsed line, down to each file, check, linked issue and
 * issue entry, so a hand-written case fails here with a line number rather than
 * inside a check. Returns problems, or an empty list.
 */
function caseProblems(value: unknown): string[] {
  if (!isRecord(value)) return ['not a JSON object'];
  const problems: string[] = [];
  if (typeof value['id'] !== 'string' || !ID.test(value['id'])) problems.push('id must be kebab-case');
  if (typeof value['note'] !== 'string' || value['note'].trim() === '') problems.push('note is required');
  if (!PRIORITIES.includes(value['expected'] as Priority)) problems.push(`expected must be one of ${PRIORITIES.join(', ')}`);
  problems.push(...prProblems(value['pr']));
  problems.push(...entryProblems(value['issues'], 'issues', issueProblems));
  for (const key of ['contributing', 'prTemplate', 'gitignore']) if (key in value && !isDoc(value[key])) problems.push(`${key} needs path and text`);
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

/** Runs every M0 check on a case and scores it, through the same `triagePr` the pipeline uses. */
export function triage(c: EvalCase, policy: Policy = DEFAULT_POLICY): { readonly score: number; readonly priority: Priority } {
  const linkedIssues = c.pr.linkedIssues ?? extractLinkedIssues(c.pr, c.pr);
  const ruleSources: RuleSources = {
    ...(c.contributing ? { contributing: c.contributing } : {}),
    ...(c.prTemplate ? { prTemplate: c.prTemplate } : {}),
    ...(c.gitignore ? { gitignore: c.gitignore } : {}),
  };
  const { score, priority } = triagePr({ pr: { ...c.pr, linkedIssues }, issues: c.issues, ruleSources }, policy).score;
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

/** Limits a run must beat to pass the launch bar. Rates are fractions between 0 and 1. */
export interface LaunchLimits {
  /** First-time contributors' false-positive rate must stay strictly under this. */
  readonly maxFirstTimeFalsePositiveRate: number;
  /** `review-now` precision must be strictly above this. */
  readonly minReviewNowPrecision: number;
}

/** The launch targets from `docs/PLAN.md`: both must hold before PRoof is announced. */
export const LAUNCH_BAR: LaunchLimits = Object.freeze({
  maxFirstTimeFalsePositiveRate: 0.02,
  minReviewNowPrecision: 0.8,
});

/** One launch-bar criterion. `actual` is `undefined` when there is nothing to measure, which fails. */
export interface LaunchCriterion {
  readonly name: string;
  readonly target: string;
  readonly actual: number | undefined;
  readonly passed: boolean;
}

/** Outcome of {@link launchBar}. */
export interface LaunchBarResult {
  readonly criteria: readonly LaunchCriterion[];
  readonly passed: boolean;
}

/** Formats a fraction as a percentage without float noise: 0.07 → `7%`, 0.125 → `12.5%`. */
const limitPct = (fraction: number): string => `${Number((fraction * 100).toFixed(2))}%`;

/**
 * Checks the metrics against `limits` ({@link LAUNCH_BAR} by default). A run with no
 * first-time contributors or nothing predicted `review-now` fails that criterion, since it
 * shows nothing about it.
 */
export function launchBar(metrics: Metrics, limits: LaunchLimits = LAUNCH_BAR): LaunchBarResult {
  const fpRate = metrics.firstTime.total === 0 ? undefined : metrics.firstTime.rate;
  const precision = metrics.perClass.find((c) => c.priority === 'review-now')?.precision;
  const criteria: LaunchCriterion[] = [
    {
      name: 'False positives on first-time contributors',
      target: `< ${limitPct(limits.maxFirstTimeFalsePositiveRate)}`,
      actual: fpRate,
      passed: fpRate !== undefined && fpRate < limits.maxFirstTimeFalsePositiveRate,
    },
    {
      name: '`review-now` precision',
      target: `> ${limitPct(limits.minReviewNowPrecision)}`,
      actual: precision,
      passed: precision !== undefined && precision > limits.minReviewNowPrecision,
    },
  ];
  return { criteria, passed: criteria.every((c) => c.passed) };
}

const pct = (value: number | undefined): string => (value === undefined ? '–' : `${(value * 100).toFixed(1)}%`);

/** Renders the launch-bar section: one row per criterion and an overall verdict. */
export function renderLaunchBar(bar: LaunchBarResult): string[] {
  return [
    '### Launch bar',
    '',
    '| Criterion | Target | Actual | Result |',
    '| --- | --- | --- | --- |',
    ...bar.criteria.map((c) => `| ${c.name} | ${c.target} | ${pct(c.actual)} | ${c.passed ? 'pass' : 'FAIL'} |`),
    '',
    `Launch bar: **${bar.passed ? 'pass' : 'FAIL'}**`,
  ];
}

/** Renders the metrics, the launch bar and every mismatch as Markdown tables. */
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
    '',
    ...renderLaunchBar(launchBar(metrics)),
  ];
  const misses = predictions.filter((p) => p.predicted !== p.expected);
  if (misses.length > 0) {
    lines.push('', '| Mismatch | Expected | Predicted | Score | First-time |', '| --- | --- | --- | --- | --- |');
    for (const p of misses) lines.push(`| ${p.id} | ${p.expected} | ${p.predicted} | ${p.score} | ${p.firstTime ? 'yes' : 'no'} |`);
  }
  return `${lines.join('\n')}\n`;
}
