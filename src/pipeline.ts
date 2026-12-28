import { err, ok, type Result } from 'forge-core';
import { renderCard } from './card.ts';
import { matchIssues } from './checks/match.ts';
import { analyzeProvenance } from './checks/provenance.ts';
import { analyzeScope } from './checks/scope.ts';
import { analyzeTests } from './checks/tests.ts';
import { DEFAULT_POLICY, isExternalAuthor, parsePolicy, type Policy, type PolicyError } from './policy.ts';
import { extractContributingRules, type RuleSources } from './rules/contributing.ts';
import { evaluateRules } from './rules/evaluate.ts';
import { ciState, scoreChecks, signalChecks, type Score, type ScoreSignals } from './score.ts';
import type { Summariser, SummaryOutcome } from './summarise/summary.ts';
import type { CheckResult, IssueSnapshot, LinkedIssueRef, PrSnapshot } from './types.ts';

/**
 * Outcome of one I/O step: a value, or a plain-language error. It is forge-core's `Result`
 * with a string error, so forge-core's `ok`, `err` and helpers work on it. The error text
 * usually comes from an API response or an exception, so treat it as untrusted and escape
 * it before rendering.
 */
export type StepResult<T> = Result<T, string>;

/**
 * Gathers the inputs for one PR. Each method returns a result object for expected
 * failures (API errors, rate limits); a rejection is reported the same way.
 */
export interface Collectors {
  /** The PR snapshot, with `linkedIssues` already filled in. */
  pr(): Promise<StepResult<PrSnapshot>>;
  /** Parsed `.proof.yml` contents, or `undefined` when the file is absent. */
  policy(): Promise<StepResult<unknown>>;
  /**
   * The linked issues that could be read; may be fewer than asked, or none. Only called when
   * there is at least one link, with at most {@link MAX_ISSUES_FETCHED} refs (see {@link issuesToFetch}).
   */
  issues(refs: readonly LinkedIssueRef[]): Promise<StepResult<readonly IssueSnapshot[]>>;
  /** CONTRIBUTING.md and the PR template; either may be absent. */
  ruleSources(): Promise<StepResult<RuleSources>>;
}

/**
 * Most linked issues fetched for one PR. The refs come from the untrusted PR title and body,
 * so without a cap one PR could make the collector spend the installation's API quota.
 */
export const MAX_ISSUES_FETCHED = 5;

/** Name of a {@link Collectors} method, used to say which one failed. */
export type CollectorName = keyof Collectors;

/** What every action receives once the PR has been triaged. */
export interface TriageReport {
  readonly pr: PrSnapshot;
  readonly policy: Policy;
  readonly checks: readonly CheckResult[];
  readonly score: Score;
  /** The evidence card as GitHub Markdown, already escaped. */
  readonly card: string;
  /**
   * How the AI change summary went, when a summariser was given. Only an `ok` summary is on the
   * card, and it never changes the score. A failure's `message` is untrusted text.
   */
  readonly summary?: SummaryOutcome;
}

/** One thing to do with the report, such as posting the card or syncing labels. */
export interface Action {
  readonly name: string;
  run(report: TriageReport): Promise<StepResult<void>>;
}

/** How one action went. A failed action's `error` is untrusted text; see {@link StepResult}. */
export type ActionOutcome = { readonly name: string; readonly ok: true } | { readonly name: string; readonly ok: false; readonly error: string };

/** Outcome of {@link runPipeline}. Actions run only when the status is `done`. A collector `error` is untrusted text. */
export type PipelineResult =
  | { readonly status: 'done'; readonly report: TriageReport; readonly actions: readonly ActionOutcome[] }
  | { readonly status: 'skipped'; readonly reason: 'not-external'; readonly pr: PrSnapshot }
  | { readonly status: 'failed'; readonly stage: 'collect'; readonly collector: CollectorName; readonly error: string }
  | { readonly status: 'failed'; readonly stage: 'policy'; readonly errors: readonly PolicyError[] };

/** Optional steps for {@link runPipeline}. */
export interface PipelineOptions {
  /**
   * Asks a model for the card's informational AI summary (see `createSummariser`). Without it,
   * or with the policy's `summary` check off, no model is called.
   */
  readonly summarise?: Summariser;
}

/** The inputs {@link triagePr} needs. */
export interface TriageInputs {
  readonly pr: PrSnapshot;
  readonly issues: readonly IssueSnapshot[];
  readonly ruleSources: RuleSources;
}

/** Runs every pure check on a PR and scores it. Shared by {@link runPipeline} and the eval harness. */
export function triagePr(inputs: TriageInputs, policy: Policy = DEFAULT_POLICY): { readonly checks: CheckResult[]; readonly score: Score } {
  const { pr, issues } = inputs;
  const scope = analyzeScope(pr.files);
  const signals: ScoreSignals = {
    linkedIssues: pr.linkedIssues,
    ...(issues.length > 0 ? { issueMatch: matchIssues(issues, pr.files).score } : {}),
    tests: analyzeTests(pr.files, { linksIssue: pr.linkedIssues.length > 0 }),
    churn: scope.churn,
    docsOnly: scope.docsOnly,
    ci: ciState(pr.checks),
    rules: evaluateRules(extractContributingRules(inputs.ruleSources), pr, scope.docsOnly),
    provenance: analyzeProvenance(pr.commitMessages),
  };
  const checks = signalChecks(signals, policy);
  return { checks, score: scoreChecks(checks, policy) };
}

/**
 * Collects a PR's inputs, triages it, renders the card and runs each action in order.
 * - A failed collector stops the run with a `collect` failure naming it; no action runs.
 * - An invalid `.proof.yml` stops the run with its errors rather than falling back to
 *   defaults, so a typo never silently changes labels or thresholds; no action runs.
 * - PRs by authors the policy does not count as external are skipped.
 * - Issues are fetched only when the PR links one and `match` is on, at most {@link MAX_ISSUES_FETCHED}
 *   of them (closing links first); rule sources only when `rules` is on.
 * - With a summariser and the `summary` check on, the AI summary is asked for once the checks
 *   have run. It is informational: a failed or refused summary (or a summariser that throws)
 *   leaves the section out of the card and is recorded in the report; it never stops the run.
 * - Actions run one at a time, each after the previous one settles. A failed action is recorded
 *   in `actions` and the remaining actions still run.
 */
export async function runPipeline(collectors: Collectors, actions: readonly Action[], options: PipelineOptions = {}): Promise<PipelineResult> {
  const [pr, rawPolicy] = await Promise.all([collect('pr', () => collectors.pr()), collect('policy', () => collectors.policy())]);
  if (!pr.ok) return pr.failure;
  if (!rawPolicy.ok) return rawPolicy.failure;
  const parsed = parsePolicy(rawPolicy.value);
  if (!parsed.ok) return { status: 'failed', stage: 'policy', errors: parsed.errors };
  const policy = parsed.policy;
  if (!isExternalAuthor(pr.value.author, policy.external)) return { status: 'skipped', reason: 'not-external', pr: pr.value };

  const wantIssues = policy.checks.match && pr.value.linkedIssues.length > 0;
  const [issues, ruleSources] = await Promise.all([
    wantIssues ? collect('issues', () => collectors.issues(issuesToFetch(pr.value.linkedIssues))) : notCalled<readonly IssueSnapshot[]>([]),
    policy.checks.rules ? collect('ruleSources', () => collectors.ruleSources()) : notCalled<RuleSources>({}),
  ]);
  if (!issues.ok) return issues.failure;
  if (!ruleSources.ok) return ruleSources.failure;

  const { checks, score } = triagePr({ pr: pr.value, issues: issues.value, ruleSources: ruleSources.value }, policy);
  const summary = await summarise(options.summarise, pr.value, policy);
  const card = renderCard({ score, checks, policy, headSha: pr.value.headSha, ...(summary?.status === 'ok' ? { summary: summary.summary } : {}) });
  const report: TriageReport = { pr: pr.value, policy, checks, score, card, ...(summary === undefined ? {} : { summary }) };
  const outcomes: ActionOutcome[] = [];
  for (const action of actions) outcomes.push(await runAction(action, report));
  return { status: 'done', report, actions: outcomes };
}

/**
 * Picks which linked issues to fetch: closing links first (the issues the PR says it fixes),
 * then mentions, each in order of appearance, at most {@link MAX_ISSUES_FETCHED}.
 */
export function issuesToFetch(refs: readonly LinkedIssueRef[]): LinkedIssueRef[] {
  const closing = refs.filter((ref) => ref.strength === 'closing');
  const mentions = refs.filter((ref) => ref.strength !== 'closing');
  return [...closing, ...mentions].slice(0, MAX_ISSUES_FETCHED);
}

/** Runs the summariser when there is one and the policy wants a summary; a rejection is a `provider` failure. */
async function summarise(summariser: Summariser | undefined, pr: PrSnapshot, policy: Policy): Promise<SummaryOutcome | undefined> {
  if (summariser === undefined) return undefined;
  if (!policy.checks.summary) return { status: 'off' };
  try {
    return await summariser(pr, policy);
  } catch (error) {
    return { status: 'failed', reason: 'provider', message: error instanceof Error ? error.message : String(error) };
  }
}

type Collected<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: PipelineResult };

/** Stands in for a collector that is not called. */
const notCalled = async <T>(value: T): Promise<Collected<T>> => ok(value);

/** Calls one collector, turning an error result or a rejection into a failure that names it. */
async function collect<T>(name: CollectorName, call: () => Promise<StepResult<T>>): Promise<Collected<T>> {
  const step = await settle(call);
  return step.ok ? step : { ok: false, failure: { status: 'failed', stage: 'collect', collector: name, error: step.error } };
}

async function runAction(action: Action, report: TriageReport): Promise<ActionOutcome> {
  const step = await settle(() => action.run(report));
  return step.ok ? { name: action.name, ok: true } : { name: action.name, ok: false, error: step.error };
}

/** Awaits a step, turning a rejection into an error result. */
async function settle<T>(step: () => Promise<StepResult<T>>): Promise<StepResult<T>> {
  try {
    return await step();
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
}
