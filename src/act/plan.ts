import { CARD_MARKER, cardHeadline } from '../card.ts';
import type { StepResult, TriageReport } from '../pipeline.ts';
import { DEFAULT_POLICY, PRIORITIES, type Policy, type Priority } from '../policy.ts';

/** Name of the check run PRoof creates on the head commit. */
export const CHECK_RUN_NAME = 'PRoof';

/** GitHub's limit on a check run's `output.summary`, in characters. */
export const MAX_CHECK_SUMMARY_LENGTH = 65_535;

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
  /** The evidence card without its hidden marker, cut on a line boundary to fit GitHub's limit. */
  readonly summary: string;
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const CUT_NOTE = '\n\n_The card was cut to fit the check run; the PR comment has all of it._\n';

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
  if (!SHA.test(headSha)) return { ok: false, error: 'the PR head SHA is not a full commit SHA' };
  return {
    ok: true,
    value: {
      name: CHECK_RUN_NAME,
      headSha: headSha.toLowerCase(),
      status: 'completed',
      conclusion: 'neutral',
      title: cardHeadline(report.score),
      summary: fitSummary(withoutMarker(report.card)),
    },
  };
}

function withoutMarker(card: string): string {
  return card.startsWith(CARD_MARKER) ? card.slice(CARD_MARKER.length).replace(/^\n+/, '') : card;
}

/** Drops whole lines from the end until the text and a note fit; never splits a line or a surrogate pair. */
function fitSummary(text: string): string {
  if (text.length <= MAX_CHECK_SUMMARY_LENGTH) return text;
  const room = MAX_CHECK_SUMMARY_LENGTH - CUT_NOTE.length;
  const end = text.lastIndexOf('\n', room);
  const kept = end > 0 ? text.slice(0, end).trimEnd() : '';
  return kept === '' ? CUT_NOTE.trimStart() : kept + CUT_NOTE;
}
