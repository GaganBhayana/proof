import { CHECK_NAMES, DEFAULT_POLICY, type CheckName, type Policy, type Priority } from './policy.ts';
import { BASE_SCORE, type Score } from './score.ts';
import type { ChangeSummary } from './summarise/summary.ts';
import type { CheckResult, Evidence } from './types.ts';

/** Hidden first line of every card, used to find and update the sticky comment. */
export const CARD_MARKER = '<!-- proof:card -->';
/** Most evidence entries listed under one check; the rest are counted. */
export const MAX_EVIDENCE_PER_CHECK = 5;
/** Messages and notes are cut to this many characters. */
export const MAX_TEXT_LENGTH = 300;
/** Each AI summary paragraph is cut to this many characters. */
export const MAX_SUMMARY_TEXT_LENGTH = 600;
/** Quotes and file paths are cut to this many characters. */
export const MAX_CODE_LENGTH = 120;
/** Where the scoring model is documented. */
export const SCORING_DOC_URL = 'https://github.com/GaganBhayana/proof/blob/main/docs/PLAN.md#scoring-model-v1-transparent';

/** What {@link renderCard} needs. Pass the same checks that produced `score`. */
export interface CardInput {
  readonly score: Score;
  readonly checks: readonly CheckResult[];
  /** The policy used for scoring; its weights size the tips. Defaults to {@link DEFAULT_POLICY}. */
  readonly policy?: Policy;
  /** Head commit the card describes; shown in the footer when it is a hex SHA. */
  readonly headSha?: string;
  /**
   * An AI change summary from `summarisePr`, shown as an informational section when the policy's
   * `summary` check is on. It never changes the score.
   */
  readonly summary?: ChangeSummary;
}

const BADGES: Readonly<Record<Priority, { readonly icon: string; readonly label: string; readonly summary: string }>> = {
  'review-now': { icon: '🟢', label: 'Review now', summary: 'The evidence supports reviewing this PR now.' },
  'needs-info': { icon: '🟡', label: 'Needs info', summary: 'Some evidence is missing. The tips below say what would help.' },
  'low-evidence': {
    icon: '🟠',
    label: 'Low evidence',
    summary: 'PRoof found little evidence yet that this PR is ready. This is not a judgement of the author; the tips below say what would help.',
  },
};

/**
 * Renders the sticky evidence card as GitHub Markdown: the {@link CARD_MARKER}, a priority
 * badge line, the score with its breakdown table, per-check details with evidence, notes from
 * informational checks (such as `provenance`, which never count toward the score), an optional
 * AI change summary (also informational), and "what would raise this score" tips for the contributor.
 *
 * Every message, note, file path and quote is treated as untrusted PR content and escaped
 * (see {@link escapeText} and {@link codeSpan}), so it cannot add HTML, links, images,
 * mentions, issue references, table cells or a second marker to the card.
 */
export function renderCard(input: CardInput): string {
  const { score } = input;
  const policy = input.policy ?? DEFAULT_POLICY;
  const shown = shownChecks(input.checks, score);
  const badge = BADGES[score.priority];
  const parts = [
    CARD_MARKER,
    `### ${cardHeadline(score)}`,
    badge.summary,
    breakdownTable(score),
    detailsSection(shown),
    notesSection(input.checks, policy),
    summarySection(input.summary, policy),
    tipsSection(shown, policy),
    footer(input.headSha),
  ];
  return parts.filter((part) => part !== '').join('\n\n') + '\n';
}

/** The card's one-line headline, such as `PRoof · 🟢 Review now · score 82/100`. Also used as the check run title. */
export function cardHeadline(score: Pick<Score, 'priority' | 'score'>): string {
  const badge = BADGES[score.priority];
  return `PRoof · ${badge.icon} ${badge.label} · score ${score.score}/100`;
}

/** Checks that count toward the score: those in the breakdown, plus every `rules.` result when the rules line is there. */
function shownChecks(checks: readonly CheckResult[], score: Score): CheckResult[] {
  const ids = new Set(score.breakdown.map((line) => line.id));
  return checks.filter((check) => ids.has(check.id) || (ids.has('rules') && check.id.startsWith('rules.')));
}

function breakdownTable(score: Score): string {
  const rows = [
    '| Check | Points | Why |',
    '| --- | ---: | --- |',
    `| base | ${BASE_SCORE} | Every PR starts here |`,
    ...score.breakdown.map((line) => `| ${escapeText(line.id)} | ${formatPoints(line.points)} | ${escapeText(line.message)} |`),
  ];
  const rounded = Math.round(score.raw);
  const note = rounded === score.score ? '' : `raw ${formatNumber(score.raw)}, kept within 0–100`;
  rows.push(`| **score** | **${score.score}** | ${note} |`);
  return rows.join('\n');
}

function detailsSection(checks: readonly CheckResult[]): string {
  if (checks.length === 0) return '';
  const items = checks.map((check) => {
    const head = `- ${check.passed ? '✅' : '❌'} **${escapeText(check.id)}** (${formatPoints(check.points)}): ${escapeText(check.message)}`;
    const shown = check.evidence.slice(0, MAX_EVIDENCE_PER_CHECK).map((e) => `  - ${evidenceLine(e)}`);
    const hidden = check.evidence.length - shown.length;
    if (hidden > 0) shown.push(`  - and ${hidden} more`);
    return [head, ...shown].join('\n');
  });
  return ['<details>', `<summary>Check details (${checks.length})</summary>`, '', ...items, '', '</details>'].join('\n');
}

/**
 * Informational checks the policy has on, each with its evidence. They sit outside the score,
 * so they carry no points, pass/fail mark or tip.
 */
function notesSection(checks: readonly CheckResult[], policy: Policy): string {
  const notes = checks.filter((check) => check.informational === true && enabled(check.id, policy));
  if (notes.length === 0) return '';
  const items = notes.map((check) => {
    const shown = check.evidence.slice(0, MAX_EVIDENCE_PER_CHECK).map((e) => `  - ${evidenceLine(e)}`);
    const hidden = check.evidence.length - shown.length;
    if (hidden > 0) shown.push(`  - and ${hidden} more`);
    return [`- ℹ️ **${escapeText(check.id)}**: ${escapeText(check.message)}`, ...shown].join('\n');
  });
  return ['#### Notes', '', ...items].join('\n');
}

/**
 * The AI change summary, when given and the policy's `summary` check is on. Model output is
 * untrusted like PR text, so every part is escaped; evidence keeps the line found in the diff.
 */
function summarySection(summary: ChangeSummary | undefined, policy: Policy): string {
  if (summary === undefined || !policy.checks.summary) return '';
  const lines = [
    '#### AI summary (informational)',
    '',
    `- **What it does:** ${escapeText(summary.doesWhat, MAX_SUMMARY_TEXT_LENGTH)}`,
    `- **Description vs. diff:** ${escapeText(summary.claimsVsReality, MAX_SUMMARY_TEXT_LENGTH)}`,
  ];
  const shown = summary.evidence.slice(0, MAX_EVIDENCE_PER_CHECK);
  for (const e of shown) {
    lines.push(`  - ${e.removed ? 'removed from' : 'in'} ${codeSpan(e.file)} line ${e.line}: ${codeSpan(e.quote)}`);
  }
  const hidden = summary.evidence.length - shown.length;
  if (hidden > 0) lines.push(`  - and ${hidden} more`);
  if (summary.droppedQuotes > 0) {
    const n = summary.droppedQuotes;
    lines.push(`  - ${n} ${n === 1 ? 'quote was' : 'quotes were'} left out: not found in the diff`);
  }
  lines.push('', '<sub>Written by a model from the PR text and diff. It can be wrong and never changes the score.</sub>');
  return lines.join('\n');
}

/** False when the check's id prefix names a check the policy turns off. */
function enabled(id: string, policy: Policy): boolean {
  const prefix = id.split('.')[0] ?? '';
  return !(CHECK_NAMES as readonly string[]).includes(prefix) || policy.checks[prefix as CheckName];
}

function evidenceLine(evidence: Evidence): string {
  let line = escapeText(evidence.note);
  if (evidence.file !== undefined) line += ` in ${codeSpan(evidence.file)}`;
  if (evidence.line !== undefined && Number.isSafeInteger(evidence.line) && evidence.line > 0) line += ` line ${evidence.line}`;
  if (evidence.quote !== undefined) line += `: ${codeSpan(evidence.quote)}`;
  return line;
}

interface Tip {
  readonly text: string;
  readonly gain?: number;
}

function tipsSection(checks: readonly CheckResult[], policy: Policy): string {
  // With no issue linked, the match bonus can't be earned yet; the linked-issue tip comes first.
  const noIssue = checks.some((check) => check.id === 'linked-issue' && check.evidence.length === 0);
  const tips = checks
    .filter((check) => !(noIssue && check.id === 'match'))
    .flatMap((check) => tipFor(check, policy) ?? [])
    // A tip worth 0 points (its weight is 0 in the policy) asks for something that can't change the score.
    .filter((tip) => tip.gain === undefined || tip.gain > 0);
  // Stable sort: biggest known gain first, rule tips (no gain) last in check order.
  tips.sort((a, b) => (b.gain ?? 0) - (a.gain ?? 0));
  const lines = tips.map((tip) => `- ${tip.text}${tip.gain !== undefined && tip.gain > 0 ? ` (up to +${formatNumber(tip.gain)})` : ''}`);
  const body = lines.length > 0 ? lines.join('\n') : 'Nothing to add: this PR has the evidence PRoof looks for.';
  return `#### What would raise this score\n\n${body}`;
}

/** A tip for a check that cost points or missed a bonus, or `undefined` when there is nothing to suggest. */
function tipFor(check: CheckResult, policy: Policy): Tip | undefined {
  const w = policy.weights;
  const lost = check.points < 0 ? -check.points : 0;
  if (check.id.startsWith('rules.')) {
    return check.passed ? undefined : { text: `Follow the project rule: ${escapeText(check.message)}` };
  }
  switch (check.id) {
    case 'linked-issue':
      return check.passed ? undefined : { text: 'Link the issue this PR fixes with a closing keyword in the description, for example `Fixes #123`.', gain: w.linkedIssue };
    case 'match': {
      const missing = w.issueMatch - check.points;
      if (missing < w.issueMatch / 2) return undefined;
      return { text: 'Explain in the description how the change addresses the linked issue, naming the files or functions it touches.', gain: missing };
    }
    case 'tests.added':
      return check.passed ? undefined : { text: 'Add or update a test that covers the change.', gain: w.testsAdded };
    case 'tests.removed-or-skipped':
      return check.passed ? undefined : { text: 'Restore the deleted or skipped tests, or explain in the description why they must go.', gain: lost };
    case 'ci':
      return check.passed ? undefined : { text: 'Fix the failing CI checks.', gain: lost + w.ciPassing };
    case 'scope.churn':
      return check.passed ? undefined : { text: 'Move unrelated changes (lockfiles, formatting, generated files) out of this PR, or split a very large PR.', gain: lost };
    case 'reproduce':
      return check.passed ? undefined : { text: 'Add a failing test or repro command to the issue so the fix can be verified before and after.', gain: w.reproVerified };
    default:
      return check.passed ? undefined : { text: `Address: ${escapeText(check.message)}`, ...(lost > 0 ? { gain: lost } : {}) };
  }
}

function footer(headSha: string | undefined): string {
  const sha = headSha !== undefined && /^[0-9a-f]{7,64}$/i.test(headSha) ? `Checked commit \`${headSha.slice(0, 7).toLowerCase()}\`. ` : '';
  return `<sub>${sha}PRoof scores evidence, not authors. [How the score works](${SCORING_DOC_URL})</sub>`;
}

function formatPoints(points: number): string {
  const text = formatNumber(points);
  return text !== '0' && !text.startsWith('−') ? `+${text}` : text;
}

/** Rounds to one decimal place and writes negatives with a real minus sign. */
function formatNumber(n: number): string {
  const rounded = Math.round(Math.abs(n) * 10) / 10;
  return rounded === 0 ? '0' : `${n < 0 ? '−' : ''}${rounded}`;
}

/** C0 and C1 controls, DEL, and Unicode line and paragraph separators. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
/** Bidi marks, embeddings, overrides and isolates, which can make text display reversed (Trojan Source). */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** Markdown punctuation that is backslash-escaped. `$` is GitHub's math delimiter. */
const MARKDOWN_PUNCTUATION = /[\\`*_[\]()!|~$]/g;
const ZWSP = '&#8203;';

/** Removes bidi controls, collapses control characters and whitespace runs to one space, trims, and cuts to `max` characters. */
function flatten(text: string, max: number): string {
  const flat = text.replace(BIDI, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
}

/**
 * Makes untrusted text safe to place inline in the card, including in a table cell.
 * Bidi controls are removed and newlines become spaces; HTML is entity-escaped; Markdown
 * punctuation is backslash-escaped; a zero-width space follows `@` and `#` and splits `GH-`
 * so mentions and issue references stay plain text, and breaks `://` and `www.` so bare URLs
 * are not auto-linked. Cut to {@link MAX_TEXT_LENGTH}.
 */
export function escapeText(text: string, max: number = MAX_TEXT_LENGTH): string {
  return flatten(text, max)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(MARKDOWN_PUNCTUATION, '\\$&')
    .replace(/[@#]/g, `$&${ZWSP}`)
    .replace(/\bGH-(?=\d)/gi, (m) => `${m.slice(0, 2)}${ZWSP}-`)
    .replace(/:\/\//g, `:${ZWSP}//`)
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`);
}

/**
 * Wraps untrusted text in an inline code span whose fence is longer than any backtick run
 * inside, so it cannot close early. Code spans show HTML, links and mentions as literal text.
 * A zero-width space is put inside `<!--` so a quote can never contain {@link CARD_MARKER}.
 * Not for table cells (a pipe would split the cell). Cut to {@link MAX_CODE_LENGTH}.
 */
export function codeSpan(text: string, max: number = MAX_CODE_LENGTH): string {
  const flat = flatten(text, max).replace(/<!--/g, '<!\u200b--');
  if (flat === '') return '(empty)';
  const longest = Math.max(0, ...Array.from(flat.matchAll(/`+/g), (m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${flat}${pad}${fence}`;
}
