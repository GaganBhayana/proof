import type { Evidence, IssueSnapshot, PrFile } from '../types.ts';
import { patchLines } from './tests.ts';

/** How a term was found in the issue, which sets its weight. */
export type TermKind = 'path' | 'identifier' | 'word';

/** One informative term from the issue, with where the diff touches it (if anywhere). */
export interface MatchTerm {
  /** The term as compared: a normalised path, or a lowercase identifier or word. */
  readonly term: string;
  readonly kind: TermKind;
  /** Kind weight times dampened issue frequency. */
  readonly weight: number;
  /** First changed file that touches the term; absent when it is unmatched. */
  readonly file?: string;
}

/** How well the diff relates to one issue. */
export interface IssueMatch {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  /** Matched weight over total weight of the issue's top terms, from 0 to 1. */
  readonly score: number;
  readonly matched: readonly MatchTerm[];
  readonly unmatched: readonly MatchTerm[];
  readonly evidence: readonly Evidence[];
}

/** Result of {@link matchIssues}: the best issue's score and every issue's match. */
export interface MatchReport {
  /** Highest issue score, or 0 when there are no issues. */
  readonly score: number;
  readonly best?: IssueMatch;
  /** One entry per issue, in input order. */
  readonly issues: readonly IssueMatch[];
}

/** Limits for {@link matchIssue}. */
export interface MatchOptions {
  /** How many of the issue's heaviest terms decide the score. */
  readonly maxTerms?: number;
}

/** Defaults for {@link MatchOptions}. */
export const DEFAULT_MATCH_OPTIONS: Required<MatchOptions> = { maxTerms: 10 };

/**
 * Kind weights stand in for inverse document frequency: a file path or an
 * identifier names one place in the code, while prose words are common.
 */
const KIND_WEIGHT: Readonly<Record<TermKind, number>> = { path: 3, identifier: 2, word: 1 };

/** Text beyond these sizes is ignored, so hostile input stays cheap. */
const MAX_ISSUE_CHARS = 20_000;
const MAX_PATCH_CHARS = 200_000;
const MAX_TERM_LENGTH = 100;

const SOURCE_EXTENSIONS =
  'ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|scala|rb|php|c|h|cc|cpp|hpp|cs|swift|m|mm|sh|bash|ps1|lua|dart|ex|exs|erl|clj|vue|svelte|css|scss|sass|less|html|json|jsonc|ya?ml|toml|ini|cfg|conf|xml|gradle|proto|sql|md|mdx|rst|txt|lock';
/**
 * Runs of characters a path can contain. Each character is visited once, so this
 * stays linear on hostile input; {@link asPathToken} then decides if a run is a path.
 */
const PATH_RUN = /[\w./-]+/g;
const SOURCE_FILE = new RegExp(String.raw`^[\w-][\w.-]*\.(?:${SOURCE_EXTENSIONS})$`, 'i');
/** Runs longer than this are never paths, which also bounds the per-run checks. */
const MAX_PATH_RUN = 300;
const GITHUB_FILE_URL = /https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:blob|tree)\/[^/\s]+\/([^\s#?)>\]]+)/gi;
const URL = /\b(?:https?|ftp):\/\/\S+/gi;
const INLINE_CODE = /`([^`\n]{1,200})`/g;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const CODE_LIKE = /[a-z][A-Z]|[A-Za-z]_[A-Za-z]|[A-Za-z]\d|\$/;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/** Common English and code words that say nothing about where a change belongs. */
const STOPWORDS = new Set(
  (
    'the and for are but not you all any can had her was one our out has him his how its may new now old see two way who ' +
    'did get got let say she too use with that this have from they will would there their what about which when make like ' +
    'time just know take into year your some could them than then look only come over also back after work first well even ' +
    'want because these give most should does doing done been being were here where while each other such very more many ' +
    'much same still both those must might shall again ever never always often seem seems thing things something anything ' +
    'nothing everything please thanks thank hello issue issues bug bugs problem fix fixed fixes broken crash crashes error ' +
    'errors fail fails failed failing work works working expected expect actual behavior behaviour steps reproduce version ' +
    'happen happens happened instead using used without within able unable also really maybe already currently trying try ' +
    'add adds added run runs running ran made makes cannot throw throws thrown need needs needed seen get gets set sets ' +
    'const let var function return returns true false null undefined none nil void def class self import export default ' +
    'public private static int string number boolean async await new else elif then end for while break continue'
  ).split(' '),
);

/**
 * Scores how well a PR's diff relates to one linked issue, without a model.
 * Paths, identifiers and words from the issue title and body are weighted, the
 * heaviest `maxTerms` are kept, and the score is the share of their weight that
 * the diff touches: a changed file path, or an identifier or word on a changed
 * line or in a changed path. The PR's own title and body are not used, since an
 * author can copy the issue text into them.
 */
export function matchIssue(issue: IssueSnapshot, files: readonly PrFile[], options: MatchOptions = {}): IssueMatch {
  const maxTerms = options.maxTerms ?? DEFAULT_MATCH_OPTIONS.maxTerms;
  if (!Number.isSafeInteger(maxTerms) || maxTerms < 1) {
    throw new RangeError(`maxTerms must be a positive integer, got ${maxTerms}`);
  }
  const terms = issueTerms(`${issue.title}\n${issue.body}`).slice(0, maxTerms);
  const diff = indexDiff(files);
  const matched: MatchTerm[] = [];
  const unmatched: MatchTerm[] = [];
  const evidence: Evidence[] = [];
  for (const term of terms) {
    const file = findInDiff(term, diff);
    if (file === undefined) {
      unmatched.push(term);
    } else {
      matched.push({ ...term, file });
      evidence.push({ note: `The diff touches the issue's ${term.kind} "${term.term}".`, file, quote: term.term });
    }
  }
  const total = sum(terms);
  const score = total === 0 ? 0 : round(sum(matched) / total);
  return {
    owner: issue.owner,
    repo: issue.repo,
    number: issue.number,
    score,
    matched,
    unmatched,
    evidence,
  };
}

/** Matches every linked issue and reports the best one. A PR fixing one of two issues still scores well. */
export function matchIssues(
  issues: readonly IssueSnapshot[],
  files: readonly PrFile[],
  options: MatchOptions = {},
): MatchReport {
  const matches = issues.map((issue) => matchIssue(issue, files, options));
  let best: IssueMatch | undefined;
  for (const match of matches) if (best === undefined || match.score > best.score) best = match;
  return best === undefined ? { score: 0, issues: matches } : { score: best.score, best, issues: matches };
}

interface WeightedTerm {
  readonly term: string;
  readonly kind: TermKind;
  count: number;
  readonly order: number;
}

/** Extracts weighted terms from issue text, heaviest first; ties keep first-seen order. */
export function issueTerms(text: string): MatchTerm[] {
  const found = new Map<string, WeightedTerm>();
  const add = (term: string, kind: TermKind): void => {
    if (term.length < 3 || term.length > MAX_TERM_LENGTH) return;
    const key = `${kind}:${term}`;
    const existing = found.get(key);
    if (existing) existing.count++;
    else found.set(key, { term, kind, count: 1, order: found.size });
  };

  let rest = text.slice(0, MAX_ISSUE_CHARS).replace(HTML_COMMENT, ' ');
  rest = rest.replace(GITHUB_FILE_URL, (_url, path: string) => ` ${path} `).replace(URL, ' ');
  rest = rest.replace(PATH_RUN, (run) => {
    const path = asPathToken(run);
    if (path === undefined) return run;
    const normal = normalizePath(path);
    if (looksLikePath(normal)) add(normal, 'path');
    return ' ';
  });
  rest = rest.replace(INLINE_CODE, (_code, inner: string) => {
    for (const token of inner.match(IDENTIFIER) ?? []) if (!isStopword(token)) add(token.toLowerCase(), 'identifier');
    return ' ';
  });
  for (const token of rest.match(IDENTIFIER) ?? []) {
    if (CODE_LIKE.test(token)) add(token.toLowerCase(), 'identifier');
    else if (!isStopword(token) && !/\d/.test(token)) add(stem(token.toLowerCase()), 'word');
  }

  return [...found.values()]
    .map((t) => ({ term: t.term, kind: t.kind, weight: round(KIND_WEIGHT[t.kind] * (1 + Math.log(t.count))), order: t.order }))
    .sort((a, b) => b.weight - a.weight || a.order - b.order)
    .map(({ term, kind, weight }) => ({ term, kind, weight }));
}

/** What the diff touches, each mapped to the first file that touches it. */
interface DiffIndex {
  readonly paths: readonly string[];
  /** Path-like tokens written on changed lines, such as a config file name in a test. */
  readonly linePaths: ReadonlyMap<string, string>;
  /** Whole identifiers and path segments, lowercase. */
  readonly tokens: ReadonlyMap<string, string>;
  /** Identifier parts split at case and underscores, lowercase and stemmed. */
  readonly words: ReadonlyMap<string, string>;
}

function indexDiff(files: readonly PrFile[]): DiffIndex {
  const paths: string[] = [];
  const tokens = new Map<string, string>();
  const words = new Map<string, string>();
  const linePaths = new Map<string, string>();
  const addToken = (token: string, file: string): void => {
    const lower = token.toLowerCase();
    if (lower.length > MAX_TERM_LENGTH) return;
    if (!tokens.has(lower)) tokens.set(lower, file);
    // `retry_limit` in the code is also found as `retrylimit`, so `retryLimit` in the issue matches it.
    const squashed = squash(lower);
    if (squashed !== lower && !tokens.has(squashed)) tokens.set(squashed, file);
    for (const part of splitIdentifier(token)) if (!words.has(part)) words.set(part, file);
  };
  let budget = MAX_PATCH_CHARS;
  for (const file of files) {
    for (const path of file.previousPath === undefined ? [file.path] : [file.path, file.previousPath]) {
      paths.push(normalizePath(path));
      for (const segment of path.split('/')) for (const token of segment.match(IDENTIFIER) ?? []) addToken(token, file.path);
    }
    if (file.patch === undefined || budget <= 0) continue;
    const patch = file.patch.slice(0, budget);
    budget -= patch.length;
    for (const line of patchLines(patch)) {
      for (const token of line.text.match(IDENTIFIER) ?? []) addToken(token, file.path);
      for (const run of line.text.match(PATH_RUN) ?? []) {
        const path = asPathToken(run);
        if (path === undefined) continue;
        const normal = normalizePath(path).toLowerCase();
        if (!linePaths.has(normal)) linePaths.set(normal, file.path);
      }
    }
  }
  return { paths, linePaths, tokens, words };
}

function findInDiff(term: MatchTerm, diff: DiffIndex): string | undefined {
  if (term.kind === 'path') {
    const touched = diff.paths.find((path) => samePath(path, term.term));
    if (touched !== undefined) return touched;
    for (const [path, file] of diff.linePaths) if (samePath(path, term.term)) return file;
    return undefined;
  }
  if (term.kind === 'word') return diff.words.get(term.term);
  const exact = diff.tokens.get(term.term) ?? diff.tokens.get(squash(term.term));
  if (exact !== undefined) return exact;
  // `load_config` in the issue still matches `loadConfig` in the code: every part must be there.
  const parts = splitIdentifier(term.term);
  if (parts.length < 2) return undefined;
  const files = parts.map((part) => diff.words.get(part));
  return files.every((file) => file !== undefined) ? files[0] : undefined;
}

/** True when one path is the other or ends with it at a `/` boundary, so `config.ts` matches `src/config.ts`. */
function samePath(a: string, b: string): boolean {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la === lb || la.endsWith(`/${lb}`) || lb.endsWith(`/${la}`);
}

/**
 * The path inside a {@link PATH_RUN} match, or `undefined` when the run is not
 * path-shaped: it needs `a/b` segments or a known source file extension.
 * Leading and trailing slashes and trailing dots are dropped first.
 */
function asPathToken(run: string): string | undefined {
  if (run.length > MAX_PATH_RUN) return undefined;
  const path = run.replace(/^\/+/, '').replace(/[/.]+$/, '');
  if (path.includes('/')) return path.split('/').every((segment) => segment !== '') ? path : undefined;
  return SOURCE_FILE.test(path) ? path : undefined;
}

/** Drops underscores, so snake_case and camelCase spellings of a name compare equal once lowercased. */
function squash(identifier: string): string {
  return identifier.replace(/_/g, '');
}

/** A file name with an extension, or a slash path whose segments are not prose like `and/or`. */
function looksLikePath(path: string): boolean {
  if (/\.[A-Za-z]\w*$/.test(path)) return true;
  const segments = path.split('/');
  return segments.length > 1 && segments.every((s) => s.length >= 2 && !isStopword(s));
}

/** Drops `./`, leading slashes, trailing punctuation and `:12` or `#L12` line suffixes. */
function normalizePath(path: string): string {
  return path
    .replace(/(?::\d+)+$|#L\d+(?:-L\d+)?$/i, '')
    .replace(/^(?:\.{1,2}\/)+|^\/+/, '')
    .replace(/[.,;:]+$/, '');
}

/** `loadConfigFile` → `load`, `config`, `file`; `max_retry_count` → `max`, `retry`, `count`. */
function splitIdentifier(token: string): string[] {
  return token
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_$\d]+/)
    .filter((part) => part.length >= 3)
    .map((part) => stem(part.toLowerCase()));
}

/** Very light stemming so `configs` matches `config` and `entries` matches `entry`. */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

function isStopword(token: string): boolean {
  return STOPWORDS.has(token.toLowerCase());
}

function sum(terms: readonly MatchTerm[]): number {
  return terms.reduce((total, t) => total + t.weight, 0);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
