/** How a test assertion was weakened. */
export type WeakeningKind = 'removed' | 'loosened' | 'expectation-changed';

/** One assertion a PR removed or weakened. */
export interface WeakenedAssertion {
  readonly file: string;
  /** Line in the new version of the file: the replacing line, or where a removed line was. */
  readonly line: number;
  readonly kind: WeakeningKind;
  /** The added line, or for `removed` the removed line, trimmed and cut. Untrusted. */
  readonly quote: string;
  /** The removed line for `loosened` and `expectation-changed`, trimmed and cut. Untrusted. */
  readonly was?: string;
}

/** Languages whose assertions are recognised. */
type AssertLanguage = 'js' | 'python' | 'go';

type Strength = 'strong' | 'weak' | 'other';

/** A literal in a line: its text, its parenthesis depth and the call argument it sits in. */
interface Literal {
  readonly text: string;
  readonly depth: number;
  readonly start: number;
  /** Index of the argument in the innermost enclosing call (or of the top-level comma-separated part). */
  readonly arg: number;
  /** The identifier just before the innermost enclosing `(`, or '' when there is none. */
  readonly callee: string;
  /** True for the value of a Python `msg=` keyword argument. */
  readonly msgKeyword: boolean;
}

/** An open bracket while lexing; commas count arguments only directly inside a `(`. */
interface Group {
  readonly open: string;
  readonly callee: string;
  arg: number;
}

/** An assertion or expectation line of a patch, read lexically. */
interface AssertLine {
  readonly text: string;
  /** The line with every literal replaced and whitespace removed. */
  readonly skeleton: string;
  readonly literals: readonly Literal[];
  /** Indexes into `literals` that hold the expected value. */
  readonly expected: ReadonlySet<number>;
  /** True for assertions; false for `want := …` style lines, which never count as removed. */
  readonly counts: boolean;
  readonly strength: Strength;
  /** New-file line number: the line itself when added, where it was when removed. */
  readonly line: number;
}

const MAX_QUOTE = 200;

const LANGUAGE_BY_EXTENSION: readonly [RegExp, AssertLanguage][] = [
  [/\.[cm]?[jt]sx?$/i, 'js'],
  [/\.py$/i, 'python'],
  [/\.go$/i, 'go'],
];

/** The assertion language of a path, by extension. */
function languageOf(path: string): AssertLanguage | undefined {
  return LANGUAGE_BY_EXTENSION.find(([regex]) => regex.test(path))?.[1];
}

const JS_ASSERT = /(?<![\w$.])(?:expect|assert)(?:\.\w+)*\s*\(|(?<![\w$.])t\.(?:is|not|deepEqual|notDeepEqual|equal|notEqual|true|false|truthy|falsy|ok|notOk|same|strictSame|match|throws|rejects)\s*\(/;
const JS_STRONG = /(?<!\.not)\.(?:toBe|toEqual|toStrictEqual|toMatchObject|toHaveLength|toContainEqual)\s*\(|(?<![\w$])assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\s*\(|(?<![\w$.])t\.(?:is|deepEqual|same|strictSame|equal)\s*\(/;
const JS_WEAK = /\.(?:toBeDefined|toBeTruthy|toBeFalsy)\s*\(\s*\)|\.not\.(?:toBeNull|toBeUndefined|toBeNaN)\s*\(\s*\)|\.toThrow\s*\(\s*\)|(?<![\w$.])assert(?:\.ok)?\s*\(|(?<![\w$.])t\.(?:truthy|ok|pass)\s*\(/;

const PY_STATEMENT = /^assert\b/;
const PY_ASSERT = /^assert\b|(?<![\w.])self\.assert\w+\s*\(|(?<![\w.])pytest\.raises\s*\(|(?<![\w.])np\.testing\.assert\w*\s*\(/;
const PY_STRONG = /(?<![\w.])self\.assert(?:Equal|Equals|ListEqual|DictEqual|TupleEqual|SetEqual|CountEqual|MultiLineEqual|AlmostEqual|SequenceEqual)\s*\(|^assert\b[^#]*(?:==|\bin\b)/;
const PY_WEAK = /(?<![\w.])self\.assert(?:IsNotNone|True)\s*\(\s*[\w.]+\s*\)|^assert\s+[\w.]+(?:\s+is\s+not\s+None)?\s*(?:#.*)?$/;

const GO_ASSERT = /(?<![\w.])(?:assert|require)\.\w+\s*\(|(?<![\w.])t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/;
const GO_COMPARE = /^if\b.*(?:!=|==)/;
const GO_STRONG = /(?<![\w.])(?:assert|require)\.(?:Equal|EqualValues|Exactly|JSONEq|ElementsMatch|Len)\s*\(/;
const GO_WEAK = /(?<![\w.])(?:assert|require)\.(?:NotNil|NotEmpty|NotZero|True|NoError)\s*\(/;
/** Go failure reports: their literals are messages, never expected values. */
const GO_REPORT = /(?<![\w.])t\.(?:Error|Errorf|Fatal|Fatalf|Log|Logf)\s*\(/;

/** Assertions with one operand, so their second argument is the message. */
const JS_ONE_OPERAND = /(?<![\w$.])assert(?:\.ok)?\s*\(|(?<![\w$.])t\.(?:true|false|truthy|falsy|ok|notOk|pass)\s*\(/;
const PY_ONE_OPERAND = /(?<![\w.])self\.assert(?:True|False|IsNone|IsNotNone)\s*\(/;
/** testify assertions on one value after `t`, so their third argument is the message. */
const GO_ONE_OPERAND = /(?<![\w.])(?:assert|require)\.(?:True|False|Nil|NotNil|Empty|NotEmpty|Zero|NotZero|NoError|Error)f?\s*\(/;

/** A `want := …`, `expected = …` or `want: …` line in any language. */
const EXPECTATION_KEY = /(?<![\w$.])(?:[Ww]ant(?:ed)?|WANT|[Ee]xpected|EXPECTED|[Ee]xp)(?:[A-Z_]\w*)?\s*(?::=|=(?!=)|:(?!:))/;

const NUMBER = /(?:0[xXoObB][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)n?/y;
const IDENTIFIER = /[A-Za-z_$][\w$]*/y;
const KEYWORD_LITERALS: ReadonlySet<string> = new Set(['true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'nil', 'NaN']);
/** Characters after which a `-` starts a negative number rather than a subtraction. */
const SIGN_CONTEXT = /[(,[=:{]$|^$/;

/** Replaces block comments that open and close on one line with a space. Linear. */
function stripInlineBlockComments(line: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const open = line.indexOf('/*', from);
    const close = open === -1 ? -1 : line.indexOf('*/', open + 2);
    if (close === -1) return out + line.slice(from);
    out += `${line.slice(from, open)} `;
    from = close + 2;
  }
}

/** The code of a line without comments, or '' when the whole line is a comment. */
function codeOf(text: string, language: AssertLanguage): string {
  const code = (language === 'python' ? text : stripInlineBlockComments(text)).trim();
  if (language === 'python') return code.startsWith('#') ? '' : code;
  return /^(?:\/\/|\/\*|\*)/.test(code) ? '' : code;
}

/**
 * Reads one line into a skeleton (literals replaced, whitespace dropped) and its literals
 * with their parenthesis depth, argument index and enclosing callee. A line comment ends
 * the scan. `undefined` for an unclosed string, so a line split across strings is never
 * compared. Linear in the line length.
 */
function lex(code: string, language: AssertLanguage): { skeleton: string; literals: Literal[] } | undefined {
  const literals: Literal[] = [];
  const groups: Group[] = [];
  const calls: Group[] = [];
  let topArg = 0;
  let lastWord = '';
  let skeleton = '';
  let depth = 0;
  let i = 0;
  const push = (text: string): void => {
    const call = calls[calls.length - 1];
    const msgKeyword = language === 'python' && /(?:^|[(,])msg=$/.test(skeleton.slice(-5));
    literals.push({ text, depth, start: skeleton.length, arg: call?.arg ?? topArg, callee: call?.callee ?? '', msgKeyword });
    skeleton += '\0';
    lastWord = '';
  };
  while (i < code.length) {
    const ch = code[i] as string;
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== ch) j += code[j] === '\\' ? 2 : 1;
      if (j >= code.length) return undefined;
      push(code.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if ((language === 'python' && ch === '#') || (language !== 'python' && code.startsWith('//', i))) break;
    const signed = ch === '-' && SIGN_CONTEXT.test(skeleton) && /\d/.test(code[i + 1] ?? '');
    if (/\d/.test(ch) || signed) {
      NUMBER.lastIndex = signed ? i + 1 : i;
      const match = NUMBER.exec(code);
      const end = NUMBER.lastIndex;
      if (match) {
        push(code.slice(i, end));
        i = end;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      IDENTIFIER.lastIndex = i;
      const word = (IDENTIFIER.exec(code) as RegExpExecArray)[0];
      if (KEYWORD_LITERALS.has(word)) {
        push(word);
      } else {
        skeleton += word;
        lastWord = word;
      }
      i += word.length;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      depth++;
      const group = { open: ch, callee: lastWord, arg: 0 };
      groups.push(group);
      calls.push(group);
    } else if (ch === '[' || ch === '{') {
      groups.push({ open: ch, callee: '', arg: 0 });
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      // Close any brackets left open inside the call, then the call itself.
      let closed = groups.pop();
      while (closed !== undefined && closed.open !== '(') closed = groups.pop();
      calls.pop();
    } else if ((ch === ']' || ch === '}') && groups.length > 0 && (groups[groups.length - 1] as Group).open !== '(') {
      groups.pop();
    } else if (ch === ',') {
      const top = groups[groups.length - 1];
      if (top === undefined) topArg++;
      else if (top.open === '(') top.arg++;
    }
    lastWord = '';
    skeleton += ch;
    i++;
  }
  return { skeleton, literals };
}

/**
 * Indexes of the literals that are the value of an expectation key: after the key, at the
 * key's depth, up to the next comma or closing bracket at that level (`want: "1.6s", in: 3`).
 */
function keyRegion(code: string, skeleton: string, literals: readonly Literal[], language: AssertLanguage): Set<number> {
  const out = new Set<number>();
  const key = EXPECTATION_KEY.exec(code);
  const head = key ? lex(code.slice(0, key.index + key[0].length), language) : undefined;
  if (key === null || head === undefined) return out;
  const from = head.skeleton.length;
  let end = skeleton.length;
  let level = 0;
  for (let i = from; i < skeleton.length; i++) {
    const ch = skeleton[i] as string;
    if ('([{'.includes(ch)) level++;
    else if (')]}'.includes(ch) && level-- === 0) end = i;
    else if (ch === ',' && level === 0) end = i;
    if (end !== skeleton.length) break;
  }
  const keyDepth = depthAt(code.slice(0, key.index));
  literals.forEach((literal, n) => literal.start >= from && literal.start < end && literal.depth === keyDepth && out.add(n));
  return out;
}

/** Parenthesis depth at the end of a code prefix, not counting parentheses inside strings. */
function depthAt(prefix: string): number {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i] as string;
    if (quote !== '') {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
  }
  return depth;
}

/**
 * How an assertion line reads: its strength, the paren depth its expected value sits at,
 * and the argument index from which arguments are messages (`assert.equal(a, b, msg)`).
 */
interface Shape {
  readonly strength: Strength;
  readonly depth: number;
  /** Go failure reports, whose literals are all messages. */
  readonly report: boolean;
  readonly messageFrom: number;
}

/** Strength of an assertion, where its expected value sits and where its message starts. */
function classify(code: string, language: AssertLanguage): Shape | undefined {
  if (language === 'js') {
    if (!JS_ASSERT.test(code)) return undefined;
    const strength = JS_STRONG.test(code) ? 'strong' : JS_WEAK.test(code) ? 'weak' : 'other';
    return { strength, depth: 1, report: false, messageFrom: JS_ONE_OPERAND.test(code) ? 1 : 2 };
  }
  if (language === 'python') {
    if (!PY_ASSERT.test(code)) return undefined;
    const strength = PY_STRONG.test(code) ? 'strong' : PY_WEAK.test(code) ? 'weak' : 'other';
    // `assert cond, msg`: the message follows the first top-level comma.
    if (PY_STATEMENT.test(code)) return { strength, depth: 0, report: false, messageFrom: 1 };
    return { strength, depth: 1, report: false, messageFrom: PY_ONE_OPERAND.test(code) ? 1 : 2 };
  }
  if (GO_ASSERT.test(code)) {
    const strength = GO_STRONG.test(code) ? 'strong' : GO_WEAK.test(code) ? 'weak' : 'other';
    // testify takes `t` first: `assert.Equal(t, expected, actual, msgAndArgs...)`.
    return { strength, depth: 1, report: GO_REPORT.test(code), messageFrom: GO_ONE_OPERAND.test(code) ? 2 : 3 };
  }
  return undefined;
}

/** True when a literal can hold the expected value of an assertion of this shape. */
function inExpectedPosition(literal: Literal, shape: Shape): boolean {
  if (shape.report || literal.depth !== shape.depth || literal.msgKeyword) return false;
  // Jest and Vitest: `expect(actual)` holds the value under test, the matcher the expectation.
  if (literal.callee === 'expect') return false;
  return literal.arg < shape.messageFrom;
}

/** Reads an added or removed line as an assertion or expectation line, or `undefined`. */
function readLine(text: string, line: number, language: AssertLanguage): AssertLine | undefined {
  const code = codeOf(text, language);
  if (code === '') return undefined;
  const kind = classify(code, language);
  const compare = language === 'go' && kind === undefined && GO_COMPARE.test(code);
  const keyed = kind === undefined && !compare && EXPECTATION_KEY.test(code);
  if (kind === undefined && !compare && !keyed) return undefined;
  const lexed = lex(code, language);
  const skeleton = lexed?.skeleton ?? code.replace(/\s+/g, '');
  const literals = lexed?.literals ?? [];
  let expected = new Set<number>();
  if (keyed) expected = keyRegion(code, skeleton, literals, language);
  else {
    const shape = kind ?? { strength: 'other', depth: 0, report: false, messageFrom: Infinity };
    literals.forEach((literal, n) => inExpectedPosition(literal, shape) && expected.add(n));
  }
  return { text: text.trim(), skeleton, literals, expected, counts: kind !== undefined, strength: kind?.strength ?? 'other', line };
}

/** One run of removed and added lines with no context between them. */
interface Block {
  readonly removed: { text: string; at: number }[];
  readonly added: { text: string; line: number }[];
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Splits a unified diff into change blocks, numbering lines in the new file. */
function changeBlocks(patch: string): Block[] {
  const blocks: Block[] = [];
  let current: Block | undefined;
  let next = 0;
  let inHunk = false;
  for (const raw of patch.split(/\r?\n/)) {
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      next = Number(header[1]);
      inHunk = true;
      current = undefined;
    } else if (!inHunk || raw.startsWith('\\')) {
      continue;
    } else if (raw.startsWith('+') || raw.startsWith('-')) {
      if (current === undefined) blocks.push((current = { removed: [], added: [] }));
      if (raw.startsWith('+')) current.added.push({ text: raw.slice(1), line: next++ });
      else current.removed.push({ text: raw.slice(1), at: next });
    } else {
      current = undefined;
      next++;
    }
  }
  return blocks;
}

/** Trims a quote without leaving half a surrogate pair. */
function quoteOf(text: string): string {
  const cut = text.trim().slice(0, MAX_QUOTE);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** Items under one key, consumed front to back. */
interface Queue<T> {
  readonly items: T[];
  next: number;
}

/** Takes the first unused item under `key`. */
function take<T>(pool: Map<string, Queue<T>>, key: string): T | undefined {
  const queue = pool.get(key);
  if (queue === undefined || queue.next >= queue.items.length) return undefined;
  return queue.items[queue.next++];
}

function group<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, Queue<T>> {
  const pool = new Map<string, Queue<T>>();
  for (const item of items) {
    const key = keyOf(item);
    const queue = pool.get(key);
    if (queue) queue.items.push(item);
    else pool.set(key, { items: [item], next: 0 });
  }
  return pool;
}

/** True when only literals in the expected position differ between two same-skeleton lines. */
function expectationChanged(before: AssertLine, after: AssertLine): boolean {
  if (before.literals.length !== after.literals.length) return false;
  let changed = false;
  for (let n = 0; n < before.literals.length; n++) {
    if ((before.literals[n] as Literal).text === (after.literals[n] as Literal).text) continue;
    if (!before.expected.has(n) || !after.expected.has(n)) return false;
    changed = true;
  }
  return changed;
}

/** A strong assertion `before` replaced by the weak `after`. */
function loosened(file: string, before: AssertLine, after: AssertLine): WeakenedAssertion {
  return { file, line: after.line, kind: 'loosened', quote: quoteOf(after.text), was: quoteOf(before.text) };
}

/** Weakenings in one block, plus its unpaired removed and added assertions. */
function compareBlock(file: string, removed: AssertLine[], added: AssertLine[]) {
  const found: WeakenedAssertion[] = [];
  const byText = group(added, (a) => a.text);
  const unmatched = removed.filter((r) => take(byText, r.text) === undefined);
  const left = new Set([...byText.values()].flatMap((q) => q.items.slice(q.next)));
  const bySkeleton = group([...left], (a) => a.skeleton);
  const rest: AssertLine[] = [];
  for (const r of unmatched) {
    const a = take(bySkeleton, r.skeleton);
    if (a === undefined) {
      rest.push(r);
      continue;
    }
    left.delete(a);
    if (expectationChanged(r, a)) found.push({ file, line: a.line, kind: 'expectation-changed', quote: quoteOf(a.text), was: quoteOf(r.text) });
  }
  const addedRest = added.filter((a) => left.has(a));
  const pairs = Math.min(rest.length, addedRest.length);
  for (let n = 0; n < pairs; n++) {
    const r = rest[n] as AssertLine;
    const a = addedRest[n] as AssertLine;
    if (r.strength === 'strong' && a.strength === 'weak') found.push(loosened(file, r, a));
  }
  return { found, removed: rest.slice(pairs), added: addedRest.slice(pairs) };
}

/** A test file's patch to read for weakened assertions. */
export interface TestPatch {
  readonly path: string;
  readonly patch: string;
}

/**
 * Finds assertions that test patches removed or weakened, for JavaScript and TypeScript,
 * Python and Go. In each run of changed lines, an identical added line cancels a removed
 * one; a removed assertion whose added twin differs only in literals is
 * `expectation-changed` when every changed literal is the expected value (an operand of
 * the assertion call, either side of a Python `assert` or a Go `if` comparison, or the value
 * of a `want`/`expected` key), never an input, the actual inside `expect(…)` or a message
 * (`assert.equal(a, b, msg)`, `msg=`, `assert x, msg`, testify's `msgAndArgs`); remaining
 * lines pair in order, and a strong matcher (`toBe`, `toEqual`, `assertEqual`,
 * `assert.Equal`) replaced by a weak one (`toBeDefined`, `toBeTruthy`, `assertIsNotNone`,
 * `assert.NotNil`) is `loosened`. A removed assertion left over is `removed` unless an added
 * assertion in the same file, or the same line in another file, takes its place, so moving
 * or renaming a test is not a weakening; a weak assertion elsewhere in the file standing in
 * for a strong one is still `loosened`. Comment lines are ignored. Linear in the patch size.
 */
export function findWeakenedAssertions(patches: readonly TestPatch[]): WeakenedAssertion[] {
  const found: WeakenedAssertion[] = [];
  const orphans: { file: string; line: AssertLine }[] = [];
  const spare: AssertLine[] = [];
  for (const { path, patch } of patches) {
    const language = languageOf(path);
    if (language === undefined) continue;
    const removed: AssertLine[] = [];
    const added: AssertLine[] = [];
    for (const block of changeBlocks(patch)) {
      const r = block.removed.flatMap((l) => readLine(l.text, l.at, language) ?? []);
      const a = block.added.flatMap((l) => readLine(l.text, l.line, language) ?? []);
      const result = compareBlock(path, r, a);
      found.push(...result.found);
      removed.push(...result.removed.filter((l) => l.counts));
      added.push(...result.added.filter((l) => l.counts));
    }
    // Added assertions in the same file stand in for removed ones (a test rewritten or moved),
    // in order, but a weak one standing in for a strong one is still a loosening.
    const used = Math.min(removed.length, added.length);
    for (let n = 0; n < used; n++) {
      const r = removed[n] as AssertLine;
      const a = added[n] as AssertLine;
      if (r.strength === 'strong' && a.strength === 'weak') found.push(loosened(path, r, a));
    }
    orphans.push(...removed.slice(used).map((line) => ({ file: path, line })));
    spare.push(...added.slice(used));
  }
  // The same assertion added in another test file means it moved.
  const spareByText = group(spare, (l) => l.text);
  for (const { file, line } of orphans) {
    if (take(spareByText, line.text) === undefined) found.push({ file, line: line.line, kind: 'removed', quote: quoteOf(line.text) });
  }
  return found;
}
