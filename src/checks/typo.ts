/**
 * Lexical detection of typo fixes in comments, docstrings and string literals.
 *
 * This is a line scanner, not a parser. A hunk does not say whether its first line starts in code
 * or inside a multi-line string or block comment, so each hunk is read from code and, unless the
 * start is known (line 1, or a Python docstring opened right after a `def`/`class` line), again
 * from inside each multi-line delimiter and block comment. The changed words must be comment or
 * string text under every reading that is lexically possible. Anything the scanner cannot read
 * with confidence fails closed: an unknown language, an unclosed comment or string, a possible
 * regular expression literal in JavaScript, a quote inside an interpolation, a tool directive
 * (`//go:build`, `eslint-disable`, `# type: ignore`, `'use client'`) or a Python doctest.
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
  /** JavaScript family: a `/` may start a regular expression literal, which the scanner cannot read. */
  readonly regex: boolean;
  /** Python: `>>>` lines are doctests, which are tests. */
  readonly doctests?: boolean;
}

const C_LIKE: Syntax = { lineComments: ['//'], blockComment: ['/*', '*/'], quotes: ['"', "'"], multiline: [], multilineEscapes: true, regex: false };
const JS: Syntax = { ...C_LIKE, multiline: ['`'], regex: true };
const GO: Syntax = { ...C_LIKE, multiline: ['`'], multilineEscapes: false };
const TEXT_BLOCKS: Syntax = { ...C_LIKE, multiline: ['"""'] };
const PYTHON: Syntax = { lineComments: ['#'], quotes: ['"', "'"], multiline: ['"""', "'''"], multilineEscapes: true, regex: false, doctests: true };

/** Languages the scanner reads, by lower-case file extension. Any other file fails closed. */
const SYNTAX_BY_EXTENSION: ReadonlyMap<string, Syntax> = new Map([
  ...['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'].map((ext) => [ext, JS] as const),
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

/** Where a character sits. Delimiters and anything the scanner cannot vouch for count as code. */
const CODE = 0;
const COMMENT = 1;
const STRING = 2;

type Mode =
  | { readonly kind: 'code' }
  | { readonly kind: 'block' }
  | { readonly kind: 'string'; readonly close: string; readonly multiline: boolean; readonly escapes: boolean };

const IN_CODE: Mode = { kind: 'code' };

/** Why a line could not be scanned: an unclosed one-line string, or something the scanner cannot read. */
type ScanFailure = 'unclosed' | 'unreadable';

interface ScannedLine {
  /** One of {@link CODE}, {@link COMMENT} or {@link STRING} per UTF-16 unit. */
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

/** Outcome of {@link typoOnlyEdit}: the new-side line numbers of the fixed lines, or why the patch does not qualify. */
export type TypoEditResult = { readonly ok: true; readonly lines: readonly number[] } | { readonly ok: false; readonly reason: string };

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
  const syntax = syntaxFor(path);
  if (syntax === undefined) return { ok: false, reason: 'language not recognised' };
  if (patch === undefined) return { ok: false, reason: 'no patch' };
  const hunks = parseHunksWithContext(patch);
  if (hunks.length === 0 || hunks.every((h) => h.blocks.length === 0)) return { ok: false, reason: 'no changed lines' };
  const lines: number[] = [];
  for (const hunk of hunks) {
    if (hunk.blocks.some((b) => b.old.length !== b.new.length)) return { ok: false, reason: 'lines added or removed' };
    if (syntax.doctests === true && [...hunk.old.lines, ...hunk.new.lines].some((l) => l.trimStart().startsWith('>>>'))) {
      return { ok: false, reason: 'doctest in the change' };
    }
    const old = scanSide(hunk.old.lines, syntax, IN_CODE);
    const now = scanSide(hunk.new.lines, syntax, IN_CODE);
    if (typeof old === 'string' || typeof now === 'string') return { ok: false, reason: 'cannot read the code around the change' };
    if (old.at(-1)?.after.kind !== 'code' || now.at(-1)?.after.kind !== 'code') return { ok: false, reason: 'unclosed comment or string' };
    const problem = checkBlocks(hunk, old, now, true);
    if (problem !== undefined) return { ok: false, reason: problem };
    if (!startsInCode(hunk, syntax) && !safeFromEveryStart(hunk, syntax)) return { ok: false, reason: 'the change may be code if the hunk starts inside a comment or string' };
    for (const block of hunk.blocks) for (const ni of block.new) lines.push(hunk.new.start + ni);
  }
  return { ok: true, lines };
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
        if (!smallProseEdit(before, proseMask(before), after, proseMask(after), false)) {
          return { ok: false, reason: 'not a small word fix' };
        }
        lines.push(hunk.new.start + ni);
      }
    }
  }
  return { ok: true, lines };
}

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
 * Checks every changed line pair of a hunk against one reading of both sides. With `prose`, the
 * changed words must be comment text or prose strings; without it (another possible start state),
 * they need only not be code. Returns why the hunk does not qualify, or `undefined`.
 */
function checkBlocks(hunk: Hunk, old: readonly ScannedLine[], now: readonly ScannedLine[], prose: boolean): string | undefined {
  for (const block of hunk.blocks) {
    for (const [k, oi] of block.old.entries()) {
      const ni = block.new[k] as number;
      const before = hunk.old.lines[oi] as string;
      const after = hunk.new.lines[ni] as string;
      const a = old[oi] as ScannedLine;
      const b = now[ni] as ScannedLine;
      if (!sameMode(a.before, b.before) || !sameMode(a.after, b.after)) return 'the edit changes what is code';
      if ([before, after].some((l) => DIRECTIVE.test(l) || USE_DIRECTIVE.test(l))) return 'a tool directive changed';
      if (!smallProseEdit(before, a.mask, after, b.mask, prose)) return 'not a small fix inside a comment or string';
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
 * ruled out only when both sides then leave a one-line string open; any other reading must keep
 * the changed words out of code, and one the scanner cannot read fails.
 */
function safeFromEveryStart(hunk: Hunk, syntax: Syntax): boolean {
  const starts: Mode[] = syntax.multiline.map((d) => ({ kind: 'string', close: d, multiline: true, escapes: syntax.multilineEscapes }) as const);
  if (syntax.blockComment !== undefined) starts.push({ kind: 'block' });
  for (const start of starts) {
    const old = scanSide(hunk.old.lines, syntax, start);
    const now = scanSide(hunk.new.lines, syntax, start);
    if (old === 'unclosed' && now === 'unclosed') continue;
    if (typeof old === 'string' || typeof now === 'string') return false;
    if (checkBlocks(hunk, old, now, false) !== undefined) return false;
  }
  return true;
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

const REGEX_BEFORE = new Set('(,=:[!&|?{};+-*%<>~^');
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof']);

/** JavaScript: true when a `/` at `i` could start a regular expression literal rather than divide. */
function mayStartRegex(text: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(text[j] as string)) j--;
  if (j < 0) return true;
  const prev = text[j] as string;
  if (REGEX_BEFORE.has(prev)) return true;
  if (!/[\w$]/.test(prev)) return false;
  let k = j;
  while (k > 0 && /[\w$]/.test(text[k - 1] as string)) k--;
  return REGEX_KEYWORDS.has(text.slice(k, j + 1));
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
      // Interpolated code keeps the CODE mark.
      const next = skipInterpolation(text, i);
      if (next < 0 && lenient && text[i] === '{') {
        // Another start state: a `{` that never closes may be plain text; treat the rest as code.
        mask.fill(CODE, i);
        break;
      }
      if (next < 0) return 'unreadable';
      if (next > i) i = next;
      else mask[i++] = STRING;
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
    if (syntax.regex && text[i] === '/' && mayStartRegex(text, i)) return 'unreadable';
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
 * True when `before` becomes `after` by changing whole words only, inside comments or prose
 * strings, as {@link typoOnlyEdit} describes. The masks come from {@link scanLine}. Without
 * `prose`, any comment or string text will do.
 */
function smallProseEdit(before: string, beforeMask: Uint8Array, after: string, afterMask: Uint8Array, prose: boolean): boolean {
  if (before === after) return false;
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
  if (!insideText(before, beforeMask, start, endBefore, prose) || !insideText(after, afterMask, start, endAfter, prose)) return false;
  const a = before.slice(start, endBefore).split(/(\p{L}+)/u);
  const b = after.slice(start, endAfter).split(/(\p{L}+)/u);
  if (a.length !== b.length) return false;
  let changed = 0;
  for (let k = 0; k < a.length; k++) {
    const x = a[k] as string;
    const y = b[k] as string;
    if (x === y) continue;
    // Odd indexes are words; even ones are what lies between them, which must not change.
    if (k % 2 === 0 || ++changed > MAX_WORDS_PER_LINE || !smallWordEdit(x, y)) return false;
  }
  return changed > 0;
}

/**
 * True when every character in `[from, to)` is comment or string text and, with `prose`, each
 * string run it touches reads as prose (see {@link looksLikeProse}), so `"user"` to `"users"` or a
 * query or shell command is not taken for a typo.
 */
function insideText(text: string, mask: Uint8Array, from: number, to: number, prose: boolean): boolean {
  for (let i = from; i < to; i++) {
    if (mask[i] === CODE) return false;
    if (prose && mask[i] === STRING) {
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
