/** One usable pattern line of a `.gitignore` file. */
export interface IgnorePattern {
  /** 1-based line number in the file. */
  readonly line: number;
  /** The line as written, without trailing spaces; untrusted, so cut before quoting. */
  readonly text: string;
  /** `!pattern`: re-includes what an earlier pattern ignored. */
  readonly negated: boolean;
  /** `pattern/`: matches directories only. */
  readonly dirOnly: boolean;
  /** Path segments to match; `**` stands for any number of directories. */
  readonly segments: readonly string[];
}

/** Most pattern lines read from one file; later lines are left out. */
export const MAX_IGNORE_PATTERNS = 1_000;
/** Longer pattern lines are skipped (they match nothing), which keeps matching cheap on hostile input. */
export const MAX_PATTERN_LENGTH = 300;
/** Paths with more segments are never reported as ignored. */
const MAX_PATH_SEGMENTS = 64;

/**
 * Parses `.gitignore` text by Git's rules: a leading byte order mark, blank lines and `#` comments
 * are skipped, trailing spaces (not tabs) are dropped unless escaped, `!` negates, a trailing `/`
 * matches directories only, and a pattern with a `/` before its end is anchored to the root,
 * otherwise it matches at any depth. A `[` that never closes makes its pattern match nothing. Lines over
 * {@link MAX_PATTERN_LENGTH} and character classes such as `[[:alpha:]]` are skipped, so a pattern
 * PRoof cannot read ignores nothing. At most {@link MAX_IGNORE_PATTERNS} patterns are kept.
 */
export function parseGitignore(text: string): IgnorePattern[] {
  const patterns: IgnorePattern[] = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let index = 0; index < lines.length && patterns.length < MAX_IGNORE_PATTERNS; index++) {
    const pattern = parseLine(lines[index] ?? '', index + 1);
    if (pattern !== undefined) patterns.push(pattern);
  }
  return patterns;
}

function parseLine(raw: string, line: number): IgnorePattern | undefined {
  if (raw.length > MAX_PATTERN_LENGTH || raw.startsWith('#')) return undefined;
  let text = trimTrailingSpaces(raw);
  if (text === '') return undefined;
  const negated = text.startsWith('!');
  let body = negated ? text.slice(1) : text;
  const dirOnly = body.endsWith('/') && !body.endsWith('\\/');
  if (dirOnly) body = body.replace(/\/+$/, '');
  if (body === '' || /\[[^\]]*\[:/.test(body)) return undefined;
  const anchored = body.includes('/');
  const segments = body.replace(/^\/+/, '').split('/').filter((s) => s !== '');
  if (segments.length === 0) return undefined;
  text = text.slice(0, MAX_PATTERN_LENGTH);
  return { line, text, negated, dirOnly, segments: anchored ? segments : ['**', ...segments] };
}

/** Drops trailing spaces (not tabs, as in Git) unless the last one is escaped with a backslash. */
function trimTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    if (line[end - 2] === '\\') break;
    end--;
  }
  return line.slice(0, end);
}

/**
 * Most glob steps one {@link MatchBudget} allows; past it, paths count as not ignored, so a hostile
 * ignore file or path stays cheap (about a second at worst).
 */
export const MAX_MATCH_STEPS = 2_000_000;

/** A pattern segment ready to match: `undefined` stands for `**`. */
type Compiled = readonly (readonly Token[] | undefined)[];

const compiled = new WeakMap<IgnorePattern, Compiled>();

/** The pattern's segments as tokens, built once per pattern. */
function compile(pattern: IgnorePattern): Compiled {
  let result = compiled.get(pattern);
  if (result === undefined) {
    result = pattern.segments.map((s) => (s === '**' ? undefined : tokenize(s)));
    compiled.set(pattern, result);
  }
  return result;
}

/** Counts glob steps; share one across the {@link ignoredBy} calls for a PR to bound them together. */
export interface MatchBudget {
  steps: number;
}

/**
 * The pattern that makes Git ignore `path` (a file, relative to the root), or `undefined` when it
 * is not ignored. As in Git, the last matching pattern wins, and a file under an ignored directory
 * stays ignored. PRoof fails closed on top of that: a file that any `!` pattern names, or whose
 * directory one names, counts as not ignored, since the project then means to keep some of it.
 * Once `budget` has spent {@link MAX_MATCH_STEPS} glob steps, every path counts as not ignored.
 *
 * Each pattern is matched once against the whole path, which tells at the same time which of the
 * path's directories (and the file itself) it matches, so the work is patterns × path segments.
 */
export function ignoredBy(patterns: readonly IgnorePattern[], path: string, budget: MatchBudget = { steps: 0 }): IgnorePattern | undefined {
  const segments = path.split('/').filter((s) => s !== '');
  if (segments.length === 0 || segments.length > MAX_PATH_SEGMENTS || budget.steps > MAX_MATCH_STEPS) return undefined;
  // hits[i][k]: pattern i matches the first k + 1 segments (a directory, or the file when k is the last).
  const hits: boolean[][] = [];
  for (const pattern of patterns) {
    const matched = prefixMatches(compile(pattern), segments, budget);
    if (matched === undefined) return undefined;
    if (pattern.dirOnly) matched[segments.length - 1] = false;
    if (pattern.negated && matched.includes(true)) return undefined;
    hits.push(matched);
  }
  for (let k = 0; k < segments.length; k++) {
    for (let i = patterns.length - 1; i >= 0; i--) {
      if (hits[i]?.[k] === true) return patterns[i];
    }
  }
  return undefined;
}

/**
 * For each `k`, whether `pattern` matches the first `k + 1` path segments, found in one pass over
 * the path. A `**` segment matches zero or more segments, except at the end, where it matches one or
 * more (`dir/**` is everything inside `dir`). `undefined` when the budget runs out.
 */
function prefixMatches(pattern: Compiled, path: readonly string[], budget: MatchBudget): boolean[] | undefined {
  const end = pattern.length;
  const result = new Array<boolean>(path.length).fill(false);
  let states = new Uint8Array(end + 1);
  states[0] = 1;
  closure(pattern, states);
  for (let s = 0; s < path.length; s++) {
    const next = new Uint8Array(end + 1);
    let any = false;
    for (let p = 0; p < end; p++) {
      if (states[p] === 0) continue;
      const tokens = pattern[p];
      if (++budget.steps > MAX_MATCH_STEPS) return undefined;
      if (tokens === undefined) {
        next[p] = 1;
        if (p === end - 1) next[end] = 1;
        any = true;
      } else if (matchTokens(tokens, path[s] ?? '', budget)) {
        next[p + 1] = 1;
        any = true;
      }
      if (budget.steps > MAX_MATCH_STEPS) return undefined;
    }
    if (!any) break;
    closure(pattern, next);
    result[s] = next[end] === 1;
    states = next;
  }
  return result;
}

/** Adds, in place, the states a non-final `**` reaches by matching zero segments. */
function closure(pattern: Compiled, states: Uint8Array): void {
  for (let p = 0; p < pattern.length - 1; p++) {
    if (states[p] === 1 && pattern[p] === undefined) states[p + 1] = 1;
  }
}

type Token = { readonly kind: 'char'; readonly ch: string } | { readonly kind: 'any' } | { readonly kind: 'star' } | { readonly kind: 'class'; readonly test: (ch: string) => boolean } | { readonly kind: 'never' };

/**
 * Matches one path segment against one glob segment (`*`, `?`, `[a-z]`, `[!a-z]`, `\x`).
 * Uses the classic single-backtrack wildcard walk, so it runs in O(pattern × name) time.
 */
export function matchSegment(glob: string, name: string): boolean {
  return matchTokens(tokenize(glob), name, { steps: Number.NEGATIVE_INFINITY });
}

function matchTokens(tokens: readonly Token[], name: string, budget: MatchBudget): boolean {
  if (tokens.some((t) => t.kind === 'never')) return false;
  const chars = Array.from(name);
  let t = 0;
  let c = 0;
  let starT = -1;
  let starC = 0;
  while (c < chars.length) {
    if (++budget.steps > MAX_MATCH_STEPS) return false;
    const token = tokens[t];
    const ch = chars[c] ?? '';
    if (token !== undefined && token.kind === 'star') {
      starT = t++;
      starC = c;
    } else if (token !== undefined && accepts(token, ch)) {
      t++;
      c++;
    } else if (starT >= 0) {
      t = starT + 1;
      c = ++starC;
    } else return false;
  }
  while (tokens[t]?.kind === 'star') t++;
  return t === tokens.length;
}

function accepts(token: Token, ch: string): boolean {
  if (token.kind === 'char') return token.ch === ch;
  if (token.kind === 'any') return true;
  return token.kind === 'class' && token.test(ch);
}

/** Splits a glob segment into tokens; a `[` that never closes makes the glob match nothing, as in Git. */
function tokenize(glob: string): Token[] {
  const chars = Array.from(glob);
  const tokens: Token[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? '';
    if (ch === '\\' && i + 1 < chars.length) tokens.push({ kind: 'char', ch: chars[++i] ?? '' });
    else if (ch === '*') {
      if (tokens[tokens.length - 1]?.kind !== 'star') tokens.push({ kind: 'star' });
    } else if (ch === '?') tokens.push({ kind: 'any' });
    else if (ch === '[') {
      const parsed = parseClass(chars, i);
      if (parsed === undefined) return [{ kind: 'never' }];
      tokens.push({ kind: 'class', test: parsed.test });
      i = parsed.end;
    } else tokens.push({ kind: 'char', ch });
  }
  return tokens;
}

/** Parses `[...]` starting at `start`; `undefined` when it never closes. */
function parseClass(chars: readonly string[], start: number): { test: (ch: string) => boolean; end: number } | undefined {
  let i = start + 1;
  const negated = chars[i] === '!' || chars[i] === '^';
  if (negated) i++;
  const ranges: [string, string][] = [];
  let first = true;
  for (; i < chars.length; i++) {
    let ch = chars[i] ?? '';
    if (ch === ']' && !first) {
      const test = (c: string) => ranges.some(([lo, hi]) => c >= lo && c <= hi) !== negated;
      return { test, end: i };
    }
    first = false;
    if (ch === '\\' && i + 1 < chars.length) ch = chars[++i] ?? '';
    if (chars[i + 1] === '-' && chars[i + 2] !== undefined && chars[i + 2] !== ']') {
      ranges.push([ch, chars[i + 2] ?? '']);
      i += 2;
    } else ranges.push([ch, ch]);
  }
  return undefined;
}
