/**
 * Lexical detection of typo fixes in comments, docstrings and string literals.
 *
 * This is a line scanner, not a parser. Each hunk is read from its first line as if that line
 * started in code, so a hunk that begins inside a multi-line string can mislead it; the edit
 * limits below (whole letter-only words, at most {@link MAX_WORD_EDITS} edits each, string
 * literals that read as prose) keep what such a misreading can hide small. Anything the scanner
 * cannot read with confidence fails closed: an unknown language, an unclosed comment or string,
 * a possible regular expression literal in JavaScript, or a quote inside an interpolation.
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
}

const C_LIKE: Syntax = { lineComments: ['//'], blockComment: ['/*', '*/'], quotes: ['"', "'"], multiline: [], multilineEscapes: true, regex: false };
const JS: Syntax = { ...C_LIKE, multiline: ['`'], regex: true };
const GO: Syntax = { ...C_LIKE, multiline: ['`'], multilineEscapes: false };
const TEXT_BLOCKS: Syntax = { ...C_LIKE, multiline: ['"""'] };
const PYTHON: Syntax = { lineComments: ['#'], quotes: ['"', "'"], multiline: ['"""', "'''"], multilineEscapes: true, regex: false };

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
    const old = scanSide(hunk.old.lines, syntax);
    const now = scanSide(hunk.new.lines, syntax);
    if (old === undefined || now === undefined) return { ok: false, reason: 'cannot read the code around the change' };
    if (old.at(-1)?.after.kind !== 'code' || now.at(-1)?.after.kind !== 'code') return { ok: false, reason: 'unclosed comment or string' };
    for (const block of hunk.blocks) {
      if (block.old.length !== block.new.length) return { ok: false, reason: 'lines added or removed' };
      for (const [k, oi] of block.old.entries()) {
        const ni = block.new[k] as number;
        const a = old[oi] as ScannedLine;
        const b = now[ni] as ScannedLine;
        if (!sameMode(a.before, b.before) || !sameMode(a.after, b.after)) return { ok: false, reason: 'the edit changes what is code' };
        if (!smallProseEdit(hunk.old.lines[oi] as string, a.mask, hunk.new.lines[ni] as string, b.mask)) {
          return { ok: false, reason: 'not a small fix inside a comment or string' };
        }
        lines.push(hunk.new.start + ni);
      }
    }
  }
  return { ok: true, lines };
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

/** Scans one side of a hunk from code. `undefined` when some line cannot be read with confidence. */
function scanSide(lines: readonly string[], syntax: Syntax): ScannedLine[] | undefined {
  const out: ScannedLine[] = [];
  let mode: Mode = IN_CODE;
  for (const text of lines) {
    const scanned = scanLine(text, mode, syntax);
    if (scanned === undefined) return undefined;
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

/** Classifies each character of one line, starting in `before`. `undefined` when the line cannot be read. */
function scanLine(text: string, before: Mode, syntax: Syntax): ScannedLine | undefined {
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
      if (next < 0) return undefined;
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
    if (syntax.regex && text[i] === '/' && mayStartRegex(text, i)) return undefined;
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
  if (mode.kind === 'string' && !mode.multiline) return undefined;
  return { mask, before, after: mode };
}

function sameMode(a: Mode, b: Mode): boolean {
  return a.kind === b.kind && (a.kind !== 'string' || (b.kind === 'string' && a.close === b.close));
}

const isLetter = (c: string | undefined): boolean => c !== undefined && /\p{L}/u.test(c);

/**
 * True when `before` becomes `after` by changing whole words only, inside comments or prose
 * strings, as {@link typoOnlyEdit} describes. The masks come from {@link scanLine}.
 */
function smallProseEdit(before: string, beforeMask: Uint8Array, after: string, afterMask: Uint8Array): boolean {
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
  if (!insideProse(before, beforeMask, start, endBefore) || !insideProse(after, afterMask, start, endAfter)) return false;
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
 * True when every character in `[from, to)` is comment or string text, and each string run it
 * touches reads as prose (contains a space), so `"user"` to `"users"` is not taken for a typo.
 */
function insideProse(text: string, mask: Uint8Array, from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    if (mask[i] === CODE) return false;
    if (mask[i] === STRING) {
      let a = i;
      let b = i;
      while (a > 0 && mask[a - 1] === STRING) a--;
      while (b < text.length && mask[b] === STRING) b++;
      if (!/\s/.test(text.slice(a, b))) return false;
      i = b - 1;
    }
  }
  return true;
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
