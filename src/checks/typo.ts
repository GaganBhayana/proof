/**
 * Lexical detection of typo fixes in comments, docstrings and string literals.
 *
 * This is a line scanner, not a parser. A hunk does not say whether its first line starts in code
 * or inside a multi-line string or block comment, so each hunk is read from code and, unless the
 * start is known (line 1, or a Python docstring opened right after a `def`/`class` line), again
 * from inside each multi-line delimiter and block comment. The changed words must be comment or
 * string text under every reading that is lexically possible. In TypeScript a reading is ruled
 * out when it would put two plain words side by side in code, which TypeScript never allows (see
 * {@link adjacentWordsInCode}); that is what lets a one-line template literal deep in a file be
 * read. Anything the scanner cannot read with confidence fails closed: an unknown language, an
 * unclosed comment or string, a JavaScript `/` that may be division or a regular expression
 * literal, a quote inside an interpolation, a tool directive (`//go:build`, `eslint-disable`,
 * `# type: ignore`, `'use client'`) or a Python doctest.
 */

/** How one language family writes comments and string literals, as far as a line scan needs. */
interface Syntax {
  readonly lineComments: readonly string[];
  readonly blockComment?: readonly [string, string];
  /** Quotes whose strings must close on the same line. */
  readonly quotes: readonly string[];
  /** Delimiters of strings that may span lines; the same text opens and closes them. Longest first. */
  readonly multiline: readonly string[];
  /** Whether a backslash escapes the next character inside `multiline` strings (not in Go raw strings). */
  readonly multilineEscapes: boolean;
  /** JavaScript family: a `/` may start a regular expression literal. */
  readonly regex: boolean;
  /** TypeScript: no JSX, so two plain words side by side are never code (see {@link adjacentWordsInCode}). */
  readonly noAdjacentWords?: boolean;
  /** Python: `>>>` lines are doctests, which are tests. */
  readonly doctests?: boolean;
}

const C_LIKE: Syntax = { lineComments: ['//'], blockComment: ['/*', '*/'], quotes: ['"', "'"], multiline: [], multilineEscapes: true, regex: false };
const JS: Syntax = { ...C_LIKE, multiline: ['`'], regex: true };
// `.tsx`, `.jsx` and `.js` may hold JSX, whose text puts words side by side; `.ts`, `.mts` and `.cts` cannot.
const TS: Syntax = { ...JS, noAdjacentWords: true };
const GO: Syntax = { ...C_LIKE, multiline: ['`'], multilineEscapes: false };
const TEXT_BLOCKS: Syntax = { ...C_LIKE, multiline: ['"""'] };
const PYTHON: Syntax = { lineComments: ['#'], quotes: ['"', "'"], multiline: ['"""', "'''"], multilineEscapes: true, regex: false, doctests: true };

/** Languages the scanner reads, by lower-case file extension. Any other file fails closed. */
const SYNTAX_BY_EXTENSION: ReadonlyMap<string, Syntax> = new Map([
  ...['js', 'jsx', 'mjs', 'cjs', 'tsx'].map((ext) => [ext, JS] as const),
  ...['ts', 'mts', 'cts'].map((ext) => [ext, TS] as const),
  ['go', GO],
  ...['java', 'kt', 'kts', 'cs'].map((ext) => [ext, TEXT_BLOCKS] as const),
  ...['c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx'].map((ext) => [ext, C_LIKE] as const),
  ...['py', 'pyi', 'pyw'].map((ext) => [ext, PYTHON] as const),
]);

/** Most edits (insert, delete, substitute or swap two neighbours) allowed in one changed word. */
export const MAX_WORD_EDITS = 2;
/** Most words that may change on one line. */
export const MAX_WORDS_PER_LINE = 3;
/** Longest word compared; longer words fail closed. */
const MAX_WORD_LENGTH = 64;

/** Where a character sits. Delimiters count as code. */
const CODE = 0;
const COMMENT = 1;
const STRING = 2;
/** The body of a JavaScript regular expression literal: text a test may match, never prose. */
const REGEX = 3;
/** Interpolated code, or text the scanner cannot place: treated as code, but never read as code either. */
const OPAQUE = 4;

type Mode =
  | { readonly kind: 'code' }
  | { readonly kind: 'block' }
  | { readonly kind: 'string'; readonly close: string; readonly multiline: boolean; readonly escapes: boolean };

const IN_CODE: Mode = { kind: 'code' };

/** Why a line could not be scanned: an unclosed one-line string, or something the scanner cannot read. */
type ScanFailure = 'unclosed' | 'unreadable';

interface ScannedLine {
  /** One of {@link CODE}, {@link COMMENT}, {@link STRING}, {@link REGEX} or {@link OPAQUE} per UTF-16 unit. */
  readonly mask: Uint8Array;
  readonly before: Mode;
  readonly after: Mode;
}

/** One side (old or new) of a hunk, with context lines. */
interface HunkSide {
  readonly start: number;
  readonly lines: string[];
}

/** A run of removed lines and the added lines that replace them, as indexes into each side. */
interface ChangeBlock {
  readonly old: number[];
  readonly new: number[];
}

interface Hunk {
  readonly old: HunkSide;
  readonly new: HunkSide;
  readonly blocks: ChangeBlock[];
}

/** One word a typo fix replaced, exactly as written on each side, with where it sits. */
export interface WordFix {
  readonly from: string;
  readonly to: string;
  /** The text it sits in: comment text (also any prose document), a string literal or a regular expression body. */
  readonly in: 'comment' | 'string' | 'regex';
  /** The nearest word before it in the same comment, string or regex body (new side); absent when it comes first. */
  readonly previous?: string;
  /** The nearest word after it in the same comment, string or regex body (new side); absent when it comes last. */
  readonly next?: string;
}

/**
 * Outcome of {@link typoOnlyEdit}, {@link proseTypoEdit} and {@link matchingTestEdit}: the new-side
 * line numbers of the fixed lines and the words replaced (in order, repeats kept), or why the patch
 * does not qualify.
 */
export type TypoEditResult =
  | { readonly ok: true; readonly lines: readonly number[]; readonly words: readonly WordFix[] }
  | { readonly ok: false; readonly reason: string };

/**
 * Which text a changed word may sit in: comments always; strings only when they read as prose
 * with `prose`; regular expression bodies only with `regex`.
 */
interface Allow {
  readonly prose: boolean;
  readonly regex: boolean;
}

/** A source typo fix: comment text and prose strings. */
const SOURCE_EDIT: Allow = { prose: true, regex: false };
/** A test that asserts the fixed text: any string or regular expression literal, or a comment. */
const TEST_EDIT: Allow = { prose: false, regex: true };

/** The scanner's syntax for a path, or `undefined` for a language it does not read. */
export function syntaxFor(path: string): Syntax | undefined {
  const name = path.toLowerCase().split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? SYNTAX_BY_EXTENSION.get(name.slice(dot + 1)) : undefined;
}

/**
 * True when `patch` only fixes typos: every changed line replaces one old line, and on each such
 * line only whole words inside comments, docstrings or prose string literals change, each by at
 * most {@link MAX_WORD_EDITS} edits, with at most {@link MAX_WORDS_PER_LINE} words per line and
 * nothing else (digits, punctuation, code) different. Fails closed; see the module comment.
 */
export function typoOnlyEdit(path: string, patch: string | undefined): TypoEditResult {
  return scanEdit(path, patch, SOURCE_EDIT, () => undefined);
}

/**
 * True when a test file's `patch` only repeats a typo fix made elsewhere: every changed line
 * replaces one old line, and on each only whole words inside string literals, regular expression
 * literals or comments change, each replacement being one of `fixes` (same old word, same new
 * word, same case). In a string or regex the fixed word must also stand in the same text as in
 * the code: its word before or its word after must be the same as there, so an input such as
 * `spell('recieve')` changed by a comment's fix does not count. Anything else on the line, an
 * added or removed line (a dropped assertion), or a word fixed differently fails. The scanner rules
 * of {@link typoOnlyEdit} apply, except that strings need not read as prose: the code side already
 * showed the text is a sentence.
 */
export function matchingTestEdit(path: string, patch: string | undefined, fixes: readonly WordFix[]): TypoEditResult {
  return scanEdit(path, patch, TEST_EDIT, (fix) => {
    const same = fixes.filter((f) => f.from === fix.from && f.to === fix.to);
    if (same.length === 0) return 'not the same word fix as in the code';
    if (fix.in === 'comment' || same.some((f) => sharesNeighbour(f, fix))) return undefined;
    return 'the same word fix in other text than in the code';
  });
}

const sharesNeighbour = (a: WordFix, b: WordFix): boolean =>
  (a.previous !== undefined && a.previous === b.previous) || (a.next !== undefined && a.next === b.next);

/**
 * The shared hunk loop of {@link typoOnlyEdit} and {@link matchingTestEdit}; `accept` returns why
 * a replaced word does not qualify, or `undefined`.
 */
function scanEdit(path: string, patch: string | undefined, allow: Allow, accept: (fix: WordFix) => string | undefined): TypoEditResult {
  const syntax = syntaxFor(path);
  if (syntax === undefined) return { ok: false, reason: 'language not recognised' };
  if (patch === undefined) return { ok: false, reason: 'no patch' };
  const hunks = parseHunksWithContext(patch);
  if (hunks.length === 0 || hunks.every((h) => h.blocks.length === 0)) return { ok: false, reason: 'no changed lines' };
  const lines: number[] = [];
  const words: WordFix[] = [];
  for (const hunk of hunks) {
    if (hunk.blocks.some((b) => b.old.length !== b.new.length)) return { ok: false, reason: 'lines added or removed' };
    if (syntax.doctests === true && [...hunk.old.lines, ...hunk.new.lines].some((l) => l.trimStart().startsWith('>>>'))) {
      return { ok: false, reason: 'doctest in the change' };
    }
    const old = scanSide(hunk.old.lines, syntax, IN_CODE);
    const now = scanSide(hunk.new.lines, syntax, IN_CODE);
    if (typeof old === 'string' || typeof now === 'string') return { ok: false, reason: 'cannot read the code around the change' };
    if (old.at(-1)?.after.kind !== 'code' || now.at(-1)?.after.kind !== 'code') return { ok: false, reason: 'unclosed comment or string' };
    const problem = checkBlocks(hunk, old, now, allow, words);
    if (problem !== undefined) return { ok: false, reason: problem };
    const refused = words.map(accept).find((reason) => reason !== undefined);
    if (refused !== undefined) return { ok: false, reason: refused };
    if (!startsInCode(hunk, syntax) && !safeFromEveryStart(hunk, syntax, allow)) return { ok: false, reason: 'the change may be code if the hunk starts inside a comment or string' };
    for (const block of hunk.blocks) for (const ni of block.new) lines.push(hunk.new.start + ni);
  }
  return { ok: true, lines, words };
}

/** Prose lines longer than this fail closed, which keeps the masking linear and cheap. */
const MAX_PROSE_LINE_LENGTH = 1_000;
/** Fence markers, indented code (four spaces or a tab) and lines starting with HTML: code or markup, not prose. */
const PROSE_CODE_LINE = /^ {0,3}(?:`{3,}|~{3,})|^(?: {4}|\t)|^\s*</;
/**
 * Inline code (an unclosed span runs to the end of the line), link destinations, reference link
 * definitions (`[guide]: ./guide.md`) and labels (`[the guide][guide]`), and HTML tags or autolinks.
 */
const PROSE_CODE_SPAN = /`[^`]*`?|\]\([^)]*\)?|^ {0,3}\[[^\]]*\]:.*|\]\[[^\]]*\]?|<[^>]*>?/g;
/**
 * A whitespace-separated token that is a URL, an e-mail address, a path (`docs/guide.md`), a file
 * name (`config.yml`) or a command-line flag (`--cells`): what a reader types, not prose.
 */
const PROSE_ADDRESS = /:\/\/|^\(?www\.|@|[/\\]|[A-Za-z0-9]\.[A-Za-z]|^\(?-{1,2}[A-Za-z]/;

/**
 * True when a patch to a prose document (Markdown, reStructuredText, plain text) only fixes typos:
 * every changed line replaces one old line, and only whole words change, each by at most
 * {@link MAX_WORD_EDITS} edits, at most {@link MAX_WORDS_PER_LINE} per line, with punctuation,
 * digits and spacing unchanged. Words in inline code, link destinations and reference links, HTML
 * tags, URLs, e-mail addresses, paths, file names and command-line flags count as code. Fails closed when a hunk shows a code fence, indented code or an HTML
 * line, or when a line is very long. A hunk that starts inside a long fenced block without showing
 * its fence is read as prose; the line scan cannot tell.
 */
export function proseTypoEdit(patch: string | undefined): TypoEditResult {
  if (patch === undefined) return { ok: false, reason: 'no patch' };
  const hunks = parseHunksWithContext(patch);
  if (hunks.length === 0 || hunks.every((h) => h.blocks.length === 0)) return { ok: false, reason: 'no changed lines' };
  const lines: number[] = [];
  const words: WordFix[] = [];
  for (const hunk of hunks) {
    if (hunk.blocks.some((b) => b.old.length !== b.new.length)) return { ok: false, reason: 'lines added or removed' };
    const all = [...hunk.old.lines, ...hunk.new.lines];
    if (all.some((l) => l.length > MAX_PROSE_LINE_LENGTH)) return { ok: false, reason: 'line too long to read' };
    if (all.some((l) => PROSE_CODE_LINE.test(l))) return { ok: false, reason: 'code block or markup in the change' };
    for (const block of hunk.blocks) {
      for (const [k, oi] of block.old.entries()) {
        const ni = block.new[k] as number;
        const before = hunk.old.lines[oi] ?? '';
        const after = hunk.new.lines[ni] ?? '';
        const fixed = wordChanges(before, proseMask(before), after, proseMask(after), PROSE_DOC_EDIT);
        if (fixed === undefined) return { ok: false, reason: 'not a small word fix' };
        words.push(...fixed);
        lines.push(hunk.new.start + ni);
      }
    }
  }
  return { ok: true, lines, words };
}

/** Prose documents are masked as comment text, so no string rule applies. */
const PROSE_DOC_EDIT: Allow = { prose: false, regex: false };

/** Marks a prose line as comment text, except inline code, links, tags, URLs, addresses, paths and flags. */
function proseMask(line: string): Uint8Array {
  const mask = new Uint8Array(line.length).fill(COMMENT);
  for (const match of line.matchAll(PROSE_CODE_SPAN)) mask.fill(CODE, match.index, match.index + match[0].length);
  for (const match of line.matchAll(/\S+/g)) {
    if (PROSE_ADDRESS.test(match[0])) mask.fill(CODE, match.index, match.index + match[0].length);
  }
  return mask;
}

/** Comment-marker directives (`//go:build`, `//export`, `#!`) and well-known tool pragmas, which tools read. */
const DIRECTIVE =
  /^\s*(?:\/\/|#)[^\s/#]|\b(?:eslint|jshint|jslint|tslint|prettier-ignore|istanbul|c8|biome-ignore|deno-lint-ignore|deno-fmt-ignore|noqa|nolint|nosec|NOSONAR|pylint|mypy|pyright|isort|pragma|cgo)\b|@ts-|@flow\b|@jsx|[#/*]\s*(?:type|fmt|coding)\s*[:=]|-\*-|#\s*(?:include|cgo)\b|go:\w/i;
/** A JavaScript directive prologue such as `'use strict'` or `'use client'`. */
const USE_DIRECTIVE = /^\s*(['"])use [A-Za-z ]+\1\s*;?\s*$/;

/**
 * Checks every changed line pair of a hunk against one reading of both sides; `allow` says where
 * the changed words may sit (see {@link Allow}). Appends the replaced words to `words` when given.
 * Returns why the hunk does not qualify, or `undefined`.
 */
function checkBlocks(hunk: Hunk, old: readonly ScannedLine[], now: readonly ScannedLine[], allow: Allow, words?: WordFix[]): string | undefined {
  for (const block of hunk.blocks) {
    for (const [k, oi] of block.old.entries()) {
      const ni = block.new[k] as number;
      const before = hunk.old.lines[oi] as string;
      const after = hunk.new.lines[ni] as string;
      const a = old[oi] as ScannedLine;
      const b = now[ni] as ScannedLine;
      if (!sameMode(a.before, b.before) || !sameMode(a.after, b.after)) return 'the edit changes what is code';
      if ([before, after].some((l) => DIRECTIVE.test(l) || USE_DIRECTIVE.test(l))) return 'a tool directive changed';
      const fixed = wordChanges(before, a.mask, after, b.mask, allow);
      if (fixed === undefined) return 'not a small fix inside a comment or string';
      words?.push(...fixed);
    }
  }
  return undefined;
}

const DEF_LINE = /^(\s*)(?:async\s+)?(?:def|class)\b.*:\s*(?:#.*)?$/;
const DOCSTRING_OPEN = /^(\s*)[rRuUbBfF]{0,2}(?:"""|''')/;

/**
 * True when a hunk side surely starts in code: the hunk starts at line 1, or (Python) its first
 * multi-line delimiter opens a docstring on the line after a `def` or `class` header, indented
 * deeper than it. Under any other start that header would sit inside a string.
 */
function startsInCode(hunk: Hunk, syntax: Syntax): boolean {
  if (hunk.old.start <= 1 && hunk.new.start <= 1) return true;
  if (syntax.multiline.length === 0 && syntax.blockComment === undefined) return true;
  if (syntax.doctests !== true) return false;
  return [hunk.old.lines, hunk.new.lines].every((lines) => {
    const first = lines.findIndex((l) => syntax.multiline.some((d) => l.includes(d)));
    if (first < 1) return false;
    const def = DEF_LINE.exec(lines[first - 1] as string);
    const open = DOCSTRING_OPEN.exec(lines[first] as string);
    return def !== null && open !== null && (open[1] as string).length > (def[1] as string).length;
  });
}

/**
 * Reads a hunk again from inside each multi-line string and block comment. A start state is
 * ruled out when both sides then leave a one-line string open or, in TypeScript, when both sides
 * then put two plain words side by side in code ({@link adjacentWordsInCode}). Any other reading
 * must keep the changed words out of code (strings need not read as prose there), and one the
 * scanner cannot read fails.
 */
function safeFromEveryStart(hunk: Hunk, syntax: Syntax, allow: Allow): boolean {
  const starts: Mode[] = syntax.multiline.map((d) => ({ kind: 'string', close: d, multiline: true, escapes: syntax.multilineEscapes }) as const);
  if (syntax.blockComment !== undefined) starts.push({ kind: 'block' });
  for (const start of starts) {
    const old = scanSide(hunk.old.lines, syntax, start);
    const now = scanSide(hunk.new.lines, syntax, start);
    if (old === 'unclosed' && now === 'unclosed') continue;
    if (typeof old === 'string' || typeof now === 'string') return false;
    if (checkBlocks(hunk, old, now, { prose: false, regex: allow.regex }) === undefined) continue;
    if (syntax.noAdjacentWords === true && adjacentWordsInCode(hunk.old.lines, old) && adjacentWordsInCode(hunk.new.lines, now)) continue;
    return false;
  }
  return true;
}

/**
 * Words that may stand next to another word in TypeScript code (`return x`, `export default`,
 * `x as T`, `get name()`, `declare module`, `for (const a of b)`), plus a few that never do but
 * cost nothing to list. Generous on purpose: a missing word could rule out a real reading.
 */
const TS_JOINING_WORDS: ReadonlySet<string> = new Set(
  (
    'abstract accessor as assert asserts async await break case catch class const continue debugger declare default defer delete do else enum ' +
    'export extends false finally for from function get global if implements import in infer instanceof interface is keyof let module namespace ' +
    'new null of out override package private protected public readonly require return satisfies set source static super switch this throw ' +
    'true try type typeof undefined unique using var void while with yield'
  ).split(' '),
);
const WORD = /[\p{L}_$][\p{L}\p{N}_$]*/gu;
const WORD_CHAR = /[\p{L}\p{N}_$]/u;

/**
 * True when some line of one reading has two words side by side in code, separated only by
 * spaces, neither of them in {@link TS_JOINING_WORDS} and the first not a decorator (`@readonly
 * name`). Outside JSX that is a syntax error in JavaScript and TypeScript, so the reading cannot be
 * the real one. A line with a `/` in code proves nothing, because the scanner may have taken a
 * regular expression for division, and interpolated or unplaced text ({@link OPAQUE}) is never
 * read as code.
 */
function adjacentWordsInCode(lines: readonly string[], scanned: readonly ScannedLine[]): boolean {
  return scanned.some((line, k) => {
    const text = lines[k] as string;
    for (let i = 0; i < text.length; i++) if (text[i] === '/' && line.mask[i] === CODE) return false;
    let previous: { readonly end: number; readonly joins: boolean } | undefined;
    for (const match of text.matchAll(WORD)) {
      const start = match.index;
      const end = start + match[0].length;
      const whole = !WORD_CHAR.test(text[start - 1] ?? ' ') && allCode(line.mask, start, end);
      if (!whole) {
        previous = undefined;
        continue;
      }
      const joins = TS_JOINING_WORDS.has(match[0]);
      if (previous !== undefined && !previous.joins && !joins && /^\s+$/.test(text.slice(previous.end, start)) && allCode(line.mask, previous.end, start)) {
        return true;
      }
      previous = { end, joins: joins || decorated(text, start) };
    }
    return false;
  });
}

const allCode = (mask: Uint8Array, from: number, to: number): boolean => mask.subarray(from, to).every((m) => m === CODE);

/** True when the word at `start` ends a decorator name (`@x`, `@a.b`). */
function decorated(text: string, start: number): boolean {
  let i = start - 1;
  while (i >= 0 && (WORD_CHAR.test(text[i] as string) || text[i] === '.')) i--;
  return text[i] === '@';
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Splits a unified diff into hunks that keep context lines, with the changed lines grouped into blocks. */
function parseHunksWithContext(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let hunk: Hunk | undefined;
  let block: ChangeBlock | undefined;
  for (const line of patch.split(/\r?\n/)) {
    const header = HUNK_HEADER.exec(line);
    if (header !== null) {
      hunk = { old: { start: Number(header[1]), lines: [] }, new: { start: Number(header[2]), lines: [] }, blocks: [] };
      hunks.push(hunk);
      block = undefined;
      continue;
    }
    if (hunk === undefined || line.startsWith('\\')) continue;
    const mark = line[0];
    if (mark === '-' || mark === '+') {
      if (block === undefined || (mark === '-' && block.new.length > 0)) {
        block = { old: [], new: [] };
        hunk.blocks.push(block);
      }
      const side = mark === '-' ? hunk.old : hunk.new;
      (mark === '-' ? block.old : block.new).push(side.lines.length);
      side.lines.push(line.slice(1));
    } else {
      // A context line; some tools drop the space of an empty one.
      block = undefined;
      hunk.old.lines.push(line.slice(1));
      hunk.new.lines.push(line.slice(1));
    }
  }
  return hunks;
}

/**
 * Scans one side of a hunk from `start`, or says why some line cannot be read with confidence.
 * Other start states than code are scanned `lenient`ly: a `{` that never closes counts as code, not a failure.
 */
function scanSide(lines: readonly string[], syntax: Syntax, start: Mode): ScannedLine[] | ScanFailure {
  const lenient = start.kind !== 'code';
  const out: ScannedLine[] = [];
  let mode: Mode = start;
  for (const text of lines) {
    const scanned = scanLine(text, mode, syntax, lenient);
    if (typeof scanned === 'string') return scanned;
    out.push(scanned);
    mode = scanned.after;
  }
  return out;
}

const REGEX_BEFORE = new Set('(,=:[!&|?{;+-*%<>~^');
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof']);

/** Statements whose `(...)` may be followed by a regular expression: `if (a) /x/.test(s)`. */
const PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/**
 * JavaScript: what a `/` at `i` in code starts. A regular expression after an operator, an opening
 * bracket, a comma, `;`, a keyword such as `return` or the `)` of `if (...)`, `while (...)`,
 * `for (...)` or `with (...)`; division after a name (also a keyword used as a property, `a.in`),
 * a number, `]` or any other `)`. Unsure at the start of a line (the line before may end in a
 * name), after `}` (a block or an object literal), after `++` or `--` (prefix or postfix) and after
 * a `)` whose `(` is not on the line: the scanner fails there. `mask` holds what the line is up to
 * `i`, so brackets inside strings are not counted.
 */
function slashStarts(text: string, i: number, mask: Uint8Array): 'regex' | 'division' | 'unsure' {
  const j = skipSpaceBack(text, i - 1);
  if (j < 0) return 'unsure';
  const prev = text[j] as string;
  if (prev === '}' || ((prev === '+' || prev === '-') && text[j - 1] === prev)) return 'unsure';
  if (prev === ')') {
    const open = matchingParen(text, mask, j);
    if (open < 0) return 'unsure';
    const word = wordBefore(text, skipSpaceBack(text, open - 1));
    return word !== undefined && PAREN_KEYWORDS.has(word) ? 'regex' : 'division';
  }
  if (REGEX_BEFORE.has(prev)) return 'regex';
  const word = wordBefore(text, j);
  return word !== undefined && REGEX_KEYWORDS.has(word) ? 'regex' : 'division';
}

const skipSpaceBack = (text: string, j: number): number => {
  while (j >= 0 && /\s/.test(text[j] as string)) j--;
  return j;
};

/** The name ending at `j`, unless it is a property (`a.in`, `a?.if`); `undefined` when there is none. */
function wordBefore(text: string, j: number): string | undefined {
  if (j < 0 || !/[\w$]/.test(text[j] as string)) return undefined;
  let k = j;
  while (k > 0 && /[\w$]/.test(text[k - 1] as string)) k--;
  return text[skipSpaceBack(text, k - 1)] === '.' ? undefined : text.slice(k, j + 1);
}

/** The index of the code `(` that the code `)` at `close` closes, or -1 when it is not on the line. */
function matchingParen(text: string, mask: Uint8Array, close: number): number {
  let depth = 0;
  for (let k = close; k >= 0; k--) {
    if (mask[k] !== CODE) continue;
    if (text[k] === ')') depth++;
    else if (text[k] === '(' && --depth === 0) return k;
  }
  return -1;
}

/**
 * The index after the closing `/` of a regular expression literal opened at `i`, honouring escapes
 * and character classes (`[/]`), or -1 when it does not close on the line (it never may).
 */
function regexEnd(text: string, i: number): number {
  let inClass = false;
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    if (c === '\\') j++;
    else if (inClass) inClass = c !== ']';
    else if (c === '[') inClass = true;
    else if (c === '/') return j + 1;
  }
  return -1;
}

/**
 * Finds interpolated code inside a string (`${…}`, `{…}`, `$name`) starting at `i`. Returns the
 * index after it, `i` when nothing is interpolated there, or -1 when it cannot be read (a quote
 * inside, or no closing brace on the line). Strings without interpolation only lose a little text.
 */
function skipInterpolation(text: string, i: number): number {
  const open = text.startsWith('${', i) ? 2 : text[i] === '{' ? 1 : 0;
  if (open > 0) {
    let depth = 0;
    for (let j = i + open; j < text.length; j++) {
      const c = text[j] as string;
      if (c === '"' || c === "'" || c === '`') return -1;
      if (c === '{') depth++;
      else if (c === '}' && depth-- === 0) return j + 1;
    }
    return -1;
  }
  if (text[i] === '$' && /[A-Za-z_]/.test(text[i + 1] ?? '')) {
    let j = i + 1;
    while (j < text.length && /\w/.test(text[j] as string)) j++;
    return j;
  }
  return i;
}

/** Classifies each character of one line, starting in `before`, or says why the line cannot be read. */
function scanLine(text: string, before: Mode, syntax: Syntax, lenient: boolean): ScannedLine | ScanFailure {
  const mask = new Uint8Array(text.length);
  let mode = before;
  let i = 0;
  scan: while (i < text.length) {
    if (mode.kind === 'block') {
      const close = syntax.blockComment?.[1] ?? '';
      if (text.startsWith(close, i)) {
        mode = IN_CODE;
        i += close.length;
      } else mask[i++] = COMMENT;
      continue;
    }
    if (mode.kind === 'string') {
      if (mode.escapes && text[i] === '\\') {
        mask.fill(STRING, i, i + 2);
        i += 2;
        continue;
      }
      if (text.startsWith(mode.close, i)) {
        i += mode.close.length;
        mode = IN_CODE;
        continue;
      }
      // Interpolated code counts as code, but may be plain text (`"{a b}"` in JavaScript), so it is opaque.
      const next = skipInterpolation(text, i);
      if (next < 0 && lenient && text[i] === '{') {
        // Another start state: a `{` that never closes may be plain text; treat the rest as code.
        mask.fill(OPAQUE, i);
        break;
      }
      if (next < 0) return 'unreadable';
      if (next > i) {
        mask.fill(OPAQUE, i, next);
        i = next;
      } else mask[i++] = STRING;
      continue;
    }
    for (const start of syntax.lineComments) {
      if (text.startsWith(start, i)) {
        mask.fill(COMMENT, i + start.length);
        break scan;
      }
    }
    const block = syntax.blockComment;
    if (block !== undefined && text.startsWith(block[0], i)) {
      mode = { kind: 'block' };
      i += block[0].length;
      continue;
    }
    if (syntax.regex && text[i] === '/') {
      const starts = slashStarts(text, i, mask);
      if (starts === 'unsure') return 'unreadable';
      if (starts === 'regex') {
        const end = regexEnd(text, i);
        if (end < 0) return 'unreadable';
        mask.fill(REGEX, i + 1, end - 1);
        i = end;
        while (/[a-z]/i.test(text[i] ?? '')) i++;
        continue;
      }
    }
    const multi = syntax.multiline.find((d) => text.startsWith(d, i));
    if (multi !== undefined) {
      mode = { kind: 'string', close: multi, multiline: true, escapes: syntax.multilineEscapes };
      i += multi.length;
      continue;
    }
    const quote = syntax.quotes.find((q) => text[i] === q);
    if (quote !== undefined) mode = { kind: 'string', close: quote, multiline: false, escapes: true };
    i++;
  }
  if (mode.kind === 'string' && !mode.multiline) return 'unclosed';
  return { mask, before, after: mode };
}

function sameMode(a: Mode, b: Mode): boolean {
  return a.kind === b.kind && (a.kind !== 'string' || (b.kind === 'string' && a.close === b.close));
}

const isLetter = (c: string | undefined): boolean => c !== undefined && /\p{L}/u.test(c);

/**
 * The words replaced when `before` becomes `after` by changing whole words only, inside the text
 * `allow` permits, as {@link typoOnlyEdit} describes; `undefined` when the edit is anything else.
 * The masks come from {@link scanLine} or {@link proseMask}.
 */
function wordChanges(before: string, beforeMask: Uint8Array, after: string, afterMask: Uint8Array, allow: Allow): WordFix[] | undefined {
  if (before === after) return undefined;
  let start = 0;
  const shorter = Math.min(before.length, after.length);
  while (start < shorter && before[start] === after[start]) start++;
  let tail = 0;
  while (tail < shorter - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  // Widen to whole words; the widened parts are shared by both lines.
  while (start > 0 && isLetter(before[start - 1])) start--;
  let endBefore = before.length - tail;
  let endAfter = after.length - tail;
  while (endBefore < before.length && isLetter(before[endBefore])) {
    endBefore++;
    endAfter++;
  }
  if (!insideText(before, beforeMask, start, endBefore, allow) || !insideText(after, afterMask, start, endAfter, allow)) return undefined;
  const a = before.slice(start, endBefore).split(/(\p{L}+)/u);
  const b = after.slice(start, endAfter).split(/(\p{L}+)/u);
  if (a.length !== b.length) return undefined;
  const changed: WordFix[] = [];
  for (let k = 0; k < a.length; k++) {
    const x = a[k] as string;
    const y = b[k] as string;
    if (x === y) continue;
    // Odd indexes are words; even ones are what lies between them, which must not change.
    if (k % 2 === 0 || changed.length >= MAX_WORDS_PER_LINE || !smallWordEdit(x, y)) return undefined;
    changed.push(wordFix(x, y, after, afterMask, start + b.slice(0, k).join('').length));
  }
  return changed.length > 0 ? changed : undefined;
}

const WORD_RUN = /\p{L}+/gu;

/** A {@link WordFix} for the word `to` at `at` in `line`, with its neighbours in the same comment, string or regex body. */
function wordFix(from: string, to: string, line: string, mask: Uint8Array, at: number): WordFix {
  const m = mask[at];
  let first = at;
  while (first > 0 && mask[first - 1] === m) first--;
  let last = at + to.length;
  while (last < line.length && mask[last] === m) last++;
  const previous = line.slice(first, at).match(WORD_RUN)?.at(-1);
  const next = line.slice(at + to.length, last).match(WORD_RUN)?.[0];
  const where = m === STRING ? 'string' : m === REGEX ? 'regex' : 'comment';
  return { from, to, in: where, ...(previous === undefined ? {} : { previous }), ...(next === undefined ? {} : { next }) };
}

/**
 * True when every character in `[from, to)` is comment or string text, or a regular expression
 * body with `allow.regex`, and, with `allow.prose`, each string run it touches reads as prose (see
 * {@link looksLikeProse}), so `"user"` to `"users"` or a query or shell command is not taken for a typo.
 */
function insideText(text: string, mask: Uint8Array, from: number, to: number, allow: Allow): boolean {
  for (let i = from; i < to; i++) {
    const m = mask[i];
    if (m === COMMENT || (m === REGEX && allow.regex)) continue;
    if (m !== STRING) return false;
    if (allow.prose) {
      let a = i;
      let b = i;
      while (a > 0 && mask[a - 1] === STRING) a--;
      while (b < text.length && mask[b] === STRING) b++;
      if (!looksLikeProse(text.slice(a, b))) return false;
      i = b - 1;
    }
  }
  return true;
}

const CODE_PUNCTUATION = /[=<>|&;$\\{}`#@*]|(?:^|\s)--?[A-Za-z]/;
const SQL = /\bselect\b.*\bfrom\b|\binsert\s+into\b|\bupdate\b.*\bset\b|\bdelete\s+from\b|\b(?:create|drop|alter)\s+(?:table|index|view)\b/i;
const SHELL = /^\s*(?:sudo|git|npm|npx|pnpm|yarn|node|deno|bun|python3?|pip3?|go|cargo|make|docker|kubectl|helm|sh|bash|zsh|rm|cp|mv|curl|wget|chmod|chown|ssh|scp|tar|apt|apt-get|brew)\s/;

/**
 * True when a string literal's text reads as a sentence rather than data: it has a space, no code
 * punctuation (`=`, `<`, `|`, `;`, `$`, braces, `#`, `@`, `*`) or command-line flags, and is not shaped like an SQL statement or a shell command.
 * A heuristic; it is meant to fail closed on the obvious cases.
 */
export function looksLikeProse(text: string): boolean {
  return /\s/.test(text) && !CODE_PUNCTUATION.test(text) && !SQL.test(text) && !SHELL.test(text);
}

/** True when two words differ by at most {@link MAX_WORD_EDITS} edits (optimal string alignment distance). */
function smallWordEdit(a: string, b: string): boolean {
  if (a.length > MAX_WORD_LENGTH || b.length > MAX_WORD_LENGTH || Math.abs(a.length - b.length) > MAX_WORD_EDITS) return false;
  const width = b.length + 1;
  const d = new Uint8Array((a.length + 1) * width);
  const at = (i: number, j: number): number => d[i * width + j] as number;
  for (let i = 0; i <= a.length; i++) d[i * width] = i;
  for (let j = 0; j <= b.length; j++) d[j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      let best = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, at(i - 2, j - 2) + 1);
      d[i * width + j] = best;
    }
  }
  return at(a.length, b.length) <= MAX_WORD_EDITS;
}
