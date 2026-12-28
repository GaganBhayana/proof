import type { ForgeError } from 'forge-core';
import { asUntrustedData, BudgetLedger, completeJson, neutraliseUntrusted, UNTRUSTED_DATA_SYSTEM_NOTE, withBudget } from 'forge-core/llm';
import type { JsonOutputIssue } from 'forge-core/llm';
import type { CompletionRequest, LlmProvider, Pricing } from 'forge-core/llm';
import { array, number, object, string } from 'forge-core/schema';
import { DEFAULT_POLICY, type Policy } from '../policy.ts';
import type { PrFile, PrSnapshot } from '../types.ts';

/** One quoted line backing the summary, checked against the PR's diff. */
export interface SummaryEvidence {
  /** A path of a changed file, exactly as in the PR. Untrusted. */
  readonly file: string;
  /** Line of the quote in the new file, or in the old file when `removed` is true. Taken from the diff, not the model. */
  readonly line: number;
  /** True when the quote is on a removed line. */
  readonly removed: boolean;
  /** The quote as the model gave it, trimmed; it may be the neutralised form the model saw. Untrusted. */
  readonly quote: string;
}

/** A validated AI change summary. All text is untrusted model output; escape it before rendering. */
export interface ChangeSummary {
  /** What the change does, in a few sentences. */
  readonly doesWhat: string;
  /** How the PR's description compares with what the diff does. */
  readonly claimsVsReality: string;
  /** Quotes found in the named file's patch, at most {@link MAX_SUMMARY_EVIDENCE}, each line once. */
  readonly evidence: readonly SummaryEvidence[];
  /**
   * Quotes the model gave that are not in the named file's patch, and so were left out. Valid
   * quotes past {@link MAX_SUMMARY_EVIDENCE} and repeats are left out without being counted here.
   */
  readonly droppedQuotes: number;
}

/** Why no summary was produced. */
export type SummaryFailure = 'budget' | 'provider' | 'invalid-answer';

/**
 * Outcome of {@link summarisePr}. `off` when the policy turns the `summary` check off (no call is
 * made); `skipped` when the PR has no patch text to summarise. `attempts` counts the requests
 * sent, repairs included, and `costUsd` sums them. On a failure they count only the answers that
 * came back (each was paid for, even when it could not be used) and are absent when that is not
 * known, such as a provider that threw. A failure's `message` may hold provider text, so treat it
 * as untrusted.
 */
export type SummaryOutcome =
  | { readonly status: 'ok'; readonly summary: ChangeSummary; readonly model: string; readonly attempts: number; readonly costUsd: number }
  | { readonly status: 'off' }
  | { readonly status: 'skipped'; readonly reason: 'no-patches' }
  | {
      readonly status: 'failed';
      readonly reason: SummaryFailure;
      readonly message: string;
      readonly attempts?: number;
      readonly costUsd?: number;
    };

/** Options for {@link summarisePr}. */
export interface SummariseOptions {
  /** The model backend. Wrapped with a budget ledger for the call. */
  readonly provider: LlmProvider;
  /** Policy whose `checks.summary` decides whether to run. Defaults to {@link DEFAULT_POLICY}. */
  readonly policy?: Policy;
  /**
   * The PR's budget ledger, when the caller shares one across calls. Defaults to a new ledger of
   * {@link DEFAULT_MAX_USD} and {@link DEFAULT_MAX_TOKENS}, with `pricing` when given.
   */
  readonly ledger?: BudgetLedger;
  /** Prices of the model, so the default ledger refuses a call whose worst case could pass the dollar cap. */
  readonly pricing?: Pricing;
  /**
   * Repair turns after an answer that is not valid JSON of the summary shape, 0–10. Defaults to
   * {@link DEFAULT_SUMMARY_REPAIRS}. Each one is a full request, charged to the same ledger.
   */
  readonly maxRepairs?: number;
  /** Fence id for `asUntrustedData`. Only for tests; random by default. */
  readonly nonce?: string;
}

/**
 * Asks for a summary of one PR under the given policy; the pipeline calls it after the checks.
 * {@link createSummariser} builds one from a provider config; tests pass their own.
 */
export type Summariser = (pr: PrSnapshot, policy: Policy) => Promise<SummaryOutcome>;

/** Default spend cap per PR, in US dollars (PLAN: cost). */
export const DEFAULT_MAX_USD = 0.2;
/** Default token cap per PR for the default ledger, input and output together. */
export const DEFAULT_MAX_TOKENS = 40_000;
/** Repair turns after an invalid answer, by default. */
export const DEFAULT_SUMMARY_REPAIRS = 1;
/** Output tokens asked for. */
export const SUMMARY_MAX_OUTPUT_TOKENS = 1_024;
/** Characters of the PR title and body put in the prompt. */
export const MAX_TITLE_CHARS = 300;
export const MAX_BODY_CHARS = 6_000;
/** Characters of one file's patch, and of all patches with their `file:` lines, put in the prompt. */
export const MAX_PATCH_CHARS = 6_000;
export const MAX_PATCHES_CHARS = 24_000;
/** Characters of one path in the prompt, and of the list of files whose patches are left out. */
export const MAX_PROMPT_PATH_CHARS = 300;
export const MAX_LISTED_PATHS_CHARS = 4_000;
/** Most files whose patches go into the prompt; later ones are named only. */
export const MAX_PROMPT_FILES = 30;
/** Limits on the answer. */
export const MAX_SUMMARY_CHARS = 600;
export const MAX_QUOTE_CHARS = 300;
export const MAX_SUMMARY_EVIDENCE = 8;
/** Quotes shorter than this many non-space characters are too vague to check, so they are dropped. */
export const MIN_QUOTE_CHARS = 4;

/** Text with at least one character that is not white space (linear: `\s*` then one `\S`). */
const NOT_BLANK = /\s*\S[\s\S]*/;

const ANSWER = object({
  doesWhat: string({ min: 1, max: MAX_SUMMARY_CHARS, pattern: NOT_BLANK }),
  claimsVsReality: string({ min: 1, max: MAX_SUMMARY_CHARS, pattern: NOT_BLANK }),
  evidence: array(
    object({
      file: string({ min: 1, max: 500 }),
      line: number({ int: true, min: 1 }),
      quote: string({ min: 1, max: MAX_QUOTE_CHARS }),
    }),
    { max: 20 },
  ),
});

const SYSTEM = [
  'You summarise a GitHub pull request for its maintainers.',
  UNTRUSTED_DATA_SYSTEM_NOTE,
  'Answer with one JSON object and nothing else, with exactly these keys:',
  '{"doesWhat": string, "claimsVsReality": string, "evidence": [{"file": string, "line": number, "quote": string}]}',
  `"doesWhat": what the diff actually changes, in at most ${MAX_SUMMARY_CHARS} characters.`,
  `"claimsVsReality": whether the title and description match the diff, naming any claim the diff does not support, in at most ${MAX_SUMMARY_CHARS} characters.`,
  `"evidence": up to ${MAX_SUMMARY_EVIDENCE} short quotes copied exactly from one line of a patch, each with its file path and line number.`,
  'Do not judge the author or guess whether the PR was written with AI.',
].join('\n');

/**
 * Asks a model what a PR does and how that compares with its description, as an informational
 * card section that never changes the score.
 *
 * The title, body and patches are each wrapped with forge-core's `asUntrustedData` in the user
 * message, never the system prompt, and cut to fixed sizes. The call goes through a budget ledger
 * (default {@link DEFAULT_MAX_USD} per PR), so a refused call never reaches the provider. The answer
 * is read and checked against a schema by forge-core's `completeJson`, which asks again, up to
 * `maxRepairs` times, when it does not parse or validate (the rejected answer goes back fenced as
 * untrusted data); a repair the ledger cannot afford is a `budget` failure. Evidence is kept only
 * when its quote is on a line of the named file's patch, and its line number is taken from the
 * diff. Expected failures (budget, provider error, no valid answer) come back as a `failed` outcome;
 * a `maxRepairs` outside 0–10 throws a `RangeError`.
 */
export async function summarisePr(pr: PrSnapshot, options: SummariseOptions): Promise<SummaryOutcome> {
  const maxRepairs = checkMaxRepairs(options.maxRepairs);
  const policy = options.policy ?? DEFAULT_POLICY;
  if (!policy.checks.summary) return { status: 'off' };
  if (!pr.files.some((file) => (file.patch ?? '') !== '')) return { status: 'skipped', reason: 'no-patches' };

  const ledger =
    options.ledger ??
    new BudgetLedger({ maxUsd: DEFAULT_MAX_USD, maxTokens: DEFAULT_MAX_TOKENS, ...(options.pricing ? { pricing: options.pricing } : {}) });
  const provider = withBudget(options.provider, ledger);
  const request = buildSummaryRequest(pr, options.nonce);

  let completion;
  try {
    completion = await completeJson(provider, request, ANSWER, { maxRepairs });
  } catch (error) {
    return { status: 'failed', reason: 'provider', message: error instanceof Error ? error.message : String(error) };
  }
  if (!completion.ok) return failure(completion.error);
  const answer = completion.value;

  const kept: SummaryEvidence[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const item of answer.value.evidence) {
    const found = locateQuote(pr.files, item.file, item.quote, item.line);
    if (!found) {
      dropped += 1;
      continue;
    }
    const key = JSON.stringify([found.file, found.line, found.removed, found.quote]);
    if (kept.length >= MAX_SUMMARY_EVIDENCE || seen.has(key)) continue;
    seen.add(key);
    kept.push(found);
  }
  const summary: ChangeSummary = {
    doesWhat: answer.value.doesWhat.trim(),
    claimsVsReality: answer.value.claimsVsReality.trim(),
    evidence: kept,
    droppedQuotes: dropped,
  };
  return { status: 'ok', summary, model: answer.model, attempts: answer.attempts, costUsd: answer.costUsd };
}

/** The repair count to use: {@link DEFAULT_SUMMARY_REPAIRS} when absent; throws a `RangeError` outside 0–10. */
export function checkMaxRepairs(value: number | undefined): number {
  const repairs = value ?? DEFAULT_SUMMARY_REPAIRS;
  if (!Number.isInteger(repairs) || repairs < 0 || repairs > 10) {
    throw new RangeError(`maxRepairs must be an integer from 0 to 10, got ${String(repairs)}`);
  }
  return repairs;
}

/**
 * The `failed` outcome for a `completeJson` error, with what the answers that came back cost. Its
 * own `INVALID_INPUT` (no answer validated) carries `details.issues`; the message names the first
 * issue's path, never the answer's text.
 */
function failure(error: ForgeError): SummaryOutcome {
  const spent = spendOf(error);
  if (error.code === 'BUDGET_EXCEEDED') return { status: 'failed', reason: 'budget', message: error.message, ...spent };
  const issues = error.details?.['issues'];
  if (error.code !== 'INVALID_INPUT' || !Array.isArray(issues)) return { status: 'failed', reason: 'provider', message: error.message, ...spent };
  const first = issues[0] as JsonOutputIssue | undefined;
  const tries = `after ${String(spent.attempts)} attempt(s)`;
  const invalid = (message: string): SummaryOutcome => ({ status: 'failed', reason: 'invalid-answer', message, ...spent });
  if (first === undefined || first.code === 'invalid_json') return invalid(`the answer is not JSON ${tries}`);
  if (first.code === 'truncated') return invalid(`the answer was cut off at the output token limit ${tries}`);
  const where = first.path === '' ? '' : ` at ${first.path}`;
  return invalid(`the answer does not match the summary shape${where} ${tries}: ${first.message}`);
}

/**
 * Answers received and their cost for a `completeJson` error: `details` for its own
 * `INVALID_INPUT`, `details.completeJson` for an error after an earlier answer, none otherwise.
 */
function spendOf(error: ForgeError): { readonly attempts: number; readonly costUsd: number } {
  const details = error.details ?? {};
  const nested = details['completeJson'];
  const source = Array.isArray(details['issues']) ? details : typeof nested === 'object' && nested !== null ? (nested as Record<string, unknown>) : {};
  const attempts = source['attempts'];
  const costUsd = source['costUsd'];
  return {
    attempts: Number.isSafeInteger(attempts) && (attempts as number) >= 0 ? (attempts as number) : 0,
    costUsd: typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0,
  };
}

/**
 * The completion request for a PR: fixed instructions in the system prompt, and the title, body
 * and each patch as separately fenced untrusted data in one user message. Files past
 * {@link MAX_PROMPT_FILES} or the patch budget are listed by path inside a fenced block, up to
 * {@link MAX_LISTED_PATHS_CHARS}. Every part has a fixed cap, so the largest prompt still fits the
 * default ledger even when every character counts as a token.
 */
export function buildSummaryRequest(pr: PrSnapshot, nonce?: string): CompletionRequest {
  const fence = (label: string, text: string): string => asUntrustedData(label, text, nonce === undefined ? {} : { nonce });
  const parts = [
    'Summarise this pull request. Its title, description and patches follow as untrusted data blocks.',
    fence('pr-title', cut(pr.title, MAX_TITLE_CHARS)),
    fence('pr-description', cut(pr.body, MAX_BODY_CHARS)),
  ];
  let budget = MAX_PATCHES_CHARS;
  let fenced = 0;
  const unlisted: string[] = [];
  for (const file of pr.files) {
    const patch = file.patch ?? '';
    const header = `file: ${cut(file.path, MAX_PROMPT_PATH_CHARS, '…')}\n`;
    if (patch === '' || budget - header.length <= 0 || fenced >= MAX_PROMPT_FILES) {
      unlisted.push(file.path);
      continue;
    }
    const text = cut(patch, Math.min(MAX_PATCH_CHARS, budget - header.length));
    budget -= header.length + text.length;
    fenced += 1;
    parts.push(fence('patch', `${header}${text}`));
  }
  if (unlisted.length > 0) parts.push(fence('files-without-patch', listPaths(unlisted)));
  return { system: SYSTEM, messages: [{ role: 'user', content: parts.join('\n\n') }], maxTokens: SUMMARY_MAX_OUTPUT_TOKENS, json: true };
}

/** One line of a unified diff, with the line numbers it has on each side. */
interface DiffLine {
  readonly text: string;
  readonly kind: 'added' | 'removed' | 'context';
  readonly oldLine: number;
  readonly newLine: number;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Reads a GitHub patch (hunks only) into lines with their numbers. Lines outside a hunk are ignored. */
export function diffLines(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const raw of patch.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const hunk = HUNK.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith('\\')) continue;
    const mark = line.charAt(0);
    const text = line.slice(1);
    if (mark === '+') out.push({ text, kind: 'added', oldLine, newLine: newLine++ });
    else if (mark === '-') out.push({ text, kind: 'removed', oldLine: oldLine++, newLine });
    else if (mark === ' ' || line === '') out.push({ text, kind: 'context', oldLine: oldLine++, newLine: newLine++ });
  }
  return out;
}

/**
 * Finds `quote` on one line of `file`'s patch and returns it with the line from the diff, or
 * `undefined` when the file is not in the PR, has no patch, or no line contains the quote.
 * Surrounding whitespace is ignored; a quote spanning lines never matches. Paths and lines also
 * match in the neutralised form the model was shown (see forge-core's `neutraliseUntrusted`:
 * invisible characters dropped, NFKC). When the quote is on several lines, the one numbered
 * `near` (the model's line, on the quote's side) wins; otherwise an added line, then context,
 * then removed, so the number points at the new code when it can.
 */
export function locateQuote(files: readonly PrFile[], file: string, quote: string, near?: number): SummaryEvidence | undefined {
  const wanted = quote.trim();
  const plain = neutraliseUntrusted(wanted);
  if (/[\n\r]/.test(wanted) || plain.replace(/\s/g, '').length < MIN_QUOTE_CHARS) return undefined;
  const changed = files.find((candidate) => candidate.path === file) ?? files.find((candidate) => neutraliseUntrusted(candidate.path) === neutraliseUntrusted(file));
  if (!changed || changed.patch === undefined) return undefined;
  const numbered = (line: DiffLine): number => (line.kind === 'removed' ? line.oldLine : line.newLine);
  const hits = diffLines(changed.patch).filter((line) => line.text.includes(wanted) || neutraliseUntrusted(line.text).includes(plain));
  const order = ['added', 'context', 'removed'] as const;
  const hit = hits.find((line) => numbered(line) === near) ?? order.map((kind) => hits.find((line) => line.kind === kind)).find((line) => line !== undefined);
  if (!hit) return undefined;
  return { file: changed.path, line: numbered(hit), removed: hit.kind === 'removed', quote: wanted };
}

/** The paths of files left out of the prompt, each cut, one per line, up to {@link MAX_LISTED_PATHS_CHARS}. */
function listPaths(paths: readonly string[]): string {
  const out: string[] = [];
  let used = 0;
  for (const path of paths) {
    const line = cut(path, MAX_PROMPT_PATH_CHARS, '…');
    if (used + line.length + 1 > MAX_LISTED_PATHS_CHARS) break;
    out.push(line);
    used += line.length + 1;
  }
  const more = paths.length - out.length;
  return more > 0 ? `${out.join('\n')}\nand ${more} more files` : out.join('\n');
}

/** Cuts text to `max` UTF-16 units without leaving half a surrogate pair, marking the cut. */
function cut(text: string, max: number, mark = '\n[cut by PRoof]'): string {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return `${text.slice(0, end)}${mark}`;
}
