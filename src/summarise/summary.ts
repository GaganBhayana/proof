import { asUntrustedData, BudgetLedger, extractJson, UNTRUSTED_DATA_SYSTEM_NOTE, withBudget } from 'forge-core/llm';
import type { CompletionRequest, LlmProvider, Pricing } from 'forge-core/llm';
import { array, number, object, parse, string } from 'forge-core/schema';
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
  /** The quote as the model gave it, trimmed. Untrusted. */
  readonly quote: string;
}

/** A validated AI change summary. All text is untrusted model output; escape it before rendering. */
export interface ChangeSummary {
  /** What the change does, in a few sentences. */
  readonly doesWhat: string;
  /** How the PR's description compares with what the diff does. */
  readonly claimsVsReality: string;
  /** Quotes found in the named file's patch. */
  readonly evidence: readonly SummaryEvidence[];
  /** Quotes the model gave that are not in the named file's patch, and so were left out. */
  readonly droppedQuotes: number;
}

/** Why no summary was produced. */
export type SummaryFailure = 'budget' | 'provider' | 'invalid-answer';

/**
 * Outcome of {@link summarisePr}. `off` when the policy turns the `summary` check off (no call is
 * made); `skipped` when the PR has no patch text to summarise. A failure's `message` may hold
 * provider text, so treat it as untrusted.
 */
export type SummaryOutcome =
  | { readonly status: 'ok'; readonly summary: ChangeSummary; readonly model: string; readonly costUsd: number }
  | { readonly status: 'off' }
  | { readonly status: 'skipped'; readonly reason: 'no-patches' }
  | { readonly status: 'failed'; readonly reason: SummaryFailure; readonly message: string };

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
  /** Fence id for `asUntrustedData`. Only for tests; random by default. */
  readonly nonce?: string;
}

/** Default spend cap per PR, in US dollars (PLAN: cost). */
export const DEFAULT_MAX_USD = 0.2;
/** Default token cap per PR for the default ledger, input and output together. */
export const DEFAULT_MAX_TOKENS = 40_000;
/** Output tokens asked for. */
export const SUMMARY_MAX_OUTPUT_TOKENS = 1_024;
/** Characters of the PR title and body put in the prompt. */
export const MAX_TITLE_CHARS = 300;
export const MAX_BODY_CHARS = 6_000;
/** Characters of one file's patch, and of all patches together, put in the prompt. */
export const MAX_PATCH_CHARS = 6_000;
export const MAX_PATCHES_CHARS = 24_000;
/** Most files whose patches go into the prompt; later ones are named only. */
export const MAX_PROMPT_FILES = 30;
/** Limits on the answer. */
export const MAX_SUMMARY_CHARS = 600;
export const MAX_QUOTE_CHARS = 300;
export const MAX_SUMMARY_EVIDENCE = 8;
/** Quotes shorter than this many non-space characters are too vague to check, so they are dropped. */
export const MIN_QUOTE_CHARS = 4;

const ANSWER = object({
  doesWhat: string({ min: 1, max: MAX_SUMMARY_CHARS }),
  claimsVsReality: string({ min: 1, max: MAX_SUMMARY_CHARS }),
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
 * is read with `extractJson` and checked against a schema; evidence is kept only when its quote is
 * on a line of the named file's patch, and its line number is taken from the diff. Expected failures
 * (budget, provider error, an answer that is not valid) come back as a `failed` outcome.
 */
export async function summarisePr(pr: PrSnapshot, options: SummariseOptions): Promise<SummaryOutcome> {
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
    completion = await provider.complete(request);
  } catch (error) {
    return { status: 'failed', reason: 'provider', message: error instanceof Error ? error.message : String(error) };
  }
  if (!completion.ok) {
    const reason: SummaryFailure = completion.error.code === 'BUDGET_EXCEEDED' ? 'budget' : 'provider';
    return { status: 'failed', reason, message: completion.error.message };
  }

  const json = extractJson(completion.value.text);
  if (!json.ok) return { status: 'failed', reason: 'invalid-answer', message: `the answer is not JSON: ${json.error.message}` };
  const answer = parse(ANSWER, json.value);
  if (!answer.ok) {
    const first = answer.error[0];
    const where = first && first.path !== '' ? ` at ${first.path}` : '';
    return { status: 'failed', reason: 'invalid-answer', message: `the answer does not match the summary shape${where}: ${first?.message ?? 'invalid'}` };
  }

  const kept: SummaryEvidence[] = [];
  let dropped = 0;
  for (const item of answer.value.evidence) {
    const found = kept.length < MAX_SUMMARY_EVIDENCE ? locateQuote(pr.files, item.file, item.quote) : undefined;
    if (found) kept.push(found);
    else dropped += 1;
  }
  const summary: ChangeSummary = {
    doesWhat: answer.value.doesWhat.trim(),
    claimsVsReality: answer.value.claimsVsReality.trim(),
    evidence: kept,
    droppedQuotes: dropped,
  };
  return { status: 'ok', summary, model: completion.value.model, costUsd: completion.value.costUsd };
}

/**
 * The completion request for a PR: fixed instructions in the system prompt, and the title, body
 * and each patch as separately fenced untrusted data in one user message. Files past
 * {@link MAX_PROMPT_FILES} or the patch budget are listed by path inside a fenced block.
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
    if (patch === '' || budget <= 0 || fenced >= MAX_PROMPT_FILES) {
      unlisted.push(file.path);
      continue;
    }
    const text = cut(patch, Math.min(MAX_PATCH_CHARS, budget));
    budget -= text.length;
    fenced += 1;
    parts.push(fence('patch', `file: ${file.path}\n${text}`));
  }
  if (unlisted.length > 0) parts.push(fence('files-without-patch', unlisted.slice(0, 200).join('\n')));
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
 * Surrounding whitespace is ignored; a quote spanning lines never matches.
 */
export function locateQuote(files: readonly PrFile[], file: string, quote: string): SummaryEvidence | undefined {
  const wanted = quote.trim();
  if (wanted.includes('\n') || wanted.replace(/\s/g, '').length < MIN_QUOTE_CHARS) return undefined;
  const changed = files.find((candidate) => candidate.path === file);
  if (!changed || changed.patch === undefined) return undefined;
  const lines = diffLines(changed.patch);
  // Prefer an added line, then context, then removed, so the line number points at the new code when it can.
  for (const kind of ['added', 'context', 'removed'] as const) {
    const hit = lines.find((line) => line.kind === kind && line.text.includes(wanted));
    if (hit) return { file: changed.path, line: kind === 'removed' ? hit.oldLine : hit.newLine, removed: kind === 'removed', quote: wanted };
  }
  return undefined;
}

/** Cuts text to `max` UTF-16 units without leaving half a surrogate pair, marking the cut. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return `${text.slice(0, end)}\n[cut by PRoof]`;
}
