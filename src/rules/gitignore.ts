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
 * Parses `.gitignore` text by Git's rules: blank lines and `#` comments are skipped, trailing spaces
 * are dropped unless escaped, `!` negates, a trailing `/` matches directories only, and a pattern
 * with a `/` before its end is anchored to the root, otherwise it matches at any depth. Lines over
 * {@link MAX_PATTERN_LENGTH} and character classes such as `[[:alpha:]]` are skipped, so a pattern
 * PRoof cannot read ignores nothing. At most {@link MAX_IGNORE_PATTERNS} patterns are kept.
 */
export function parseGitignore(text: string): IgnorePattern[] {
  const patterns: IgnorePattern[] = [];
  const lines = text.split(/\r?\n/);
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

/** Drops trailing spaces unless the last one is escaped with a backslash. */
function trimTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) {
    if (line[end - 2] === '\\') break;
    end--;
  }
  return line.slice(0, end);
}

/**
 * The pattern that makes Git ignore `path` (a file, relative to the root), or `undefined` when it
 * is not ignored. As in Git, the last matching pattern wins, and a file under an ignored directory
 * stays ignored. PRoof fails closed on top of that: a file that any `!` pattern names, or whose
 * directory one names, counts as not ignored, since the project then means to keep some of it.
 */
export function ignoredBy(patterns: readonly IgnorePattern[], path: string): IgnorePattern | undefined {
  const segments = path.split('/').filter((s) => s !== '');
  if (segments.length === 0 || segments.length > MAX_PATH_SEGMENTS) return undefined;
  const prefixes = segments.map((_, i) => ({ segments: segments.slice(0, i + 1), isDir: i < segments.length - 1 }));
  if (patterns.some((p) => p.negated && prefixes.some((pre) => matches(p, pre.segments, pre.isDir)))) return undefined;
  for (const prefix of prefixes) {
    const last = lastMatch(patterns, prefix.segments, prefix.isDir);
    if (last !== undefined && !last.negated) return last;
  }
  return undefined;
}

function lastMatch(patterns: readonly IgnorePattern[], segments: readonly string[], isDir: boolean): IgnorePattern | undefined {
  for (let i = patterns.length - 1; i >= 0; i--) {
    const pattern = patterns[i];
    if (pattern !== undefined && matches(pattern, segments, isDir)) return pattern;
  }
  return undefined;
}

function matches(pattern: IgnorePattern, segments: readonly string[], isDir: boolean): boolean {
  if (pattern.dirOnly && !isDir) return false;
  return matchSegments(pattern.segments, segments);
}

/**
 * Matches pattern segments against path segments. A `**` segment matches zero or more segments,
 * except at the end, where it matches one or more (`dir/**` is everything inside `dir`).
 * Memoised, so the cost is at most patterns × path segments.
 */
function matchSegments(pattern: readonly string[], path: readonly string[]): boolean {
  const memo = new Map<number, boolean>();
  const go = (p: number, s: number): boolean => {
    const key = p * (path.length + 1) + s;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (p === pattern.length) result = s === path.length;
    else if (pattern[p] === '**') {
      result = p === pattern.length - 1 ? s < path.length : go(p + 1, s) || (s < path.length && go(p, s + 1));
    } else result = s < path.length && matchSegment(pattern[p] ?? '', path[s] ?? '') && go(p + 1, s + 1);
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

type Token = { readonly kind: 'char'; readonly ch: string } | { readonly kind: 'any' } | { readonly kind: 'star' } | { readonly kind: 'class'; readonly test: (ch: string) => boolean };

/**
 * Matches one path segment against one glob segment (`*`, `?`, `[a-z]`, `[!a-z]`, `\x`).
 * Uses the classic single-backtrack wildcard walk, so it runs in O(pattern × name) time.
 */
export function matchSegment(glob: string, name: string): boolean {
  const tokens = tokenize(glob);
  const chars = Array.from(name);
  let t = 0;
  let c = 0;
  let starT = -1;
  let starC = 0;
  while (c < chars.length) {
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
      if (parsed === undefined) tokens.push({ kind: 'char', ch });
      else {
        tokens.push({ kind: 'class', test: parsed.test });
        i = parsed.end;
      }
    } else tokens.push({ kind: 'char', ch });
  }
  return tokens;
}

/** Parses `[...]` starting at `start`; `undefined` when it never closes, so `[` is literal. */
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
