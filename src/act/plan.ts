import { CARD_MARKER, cardHeadline } from '../card.ts';
import type { StepResult, TriageReport } from '../pipeline.ts';
import { DEFAULT_POLICY, PRIORITIES, type Policy, type Priority } from '../policy.ts';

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
