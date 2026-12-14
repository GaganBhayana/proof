import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { syntaxFor, typoOnlyEdit } from './typo.ts';

/** Builds a one-hunk patch: lines starting with `-` or `+` are changes, the rest context. */
const hunk = (start: number, ...lines: string[]): string =>
  [`@@ -${start},${lines.length} +${start},${lines.length} @@`, ...lines.map((l) => (l.startsWith('-') || l.startsWith('+') ? l : ` ${l}`))].join('\n');

const docstringTypo = hunk(
  39,
  'def read_csv(path, sep=","):',
  '    """Read a CSV file into a frame.',
  '',
  '-    sep: the field delimeter, a comma by default.',
  '+    sep: the field delimiter, a comma by default.',
  '    """',
  '    with open(path, newline="") as f:',
);

const accepted: ReadonlyArray<[string, string, string, readonly number[]]> = [
  ['a docstring typo', 'tidyframe/io.py', docstringTypo, [42]],
  [
    'an error-message typo in a template literal',
    'src/errors.ts',
    hunk(4, 'export function unknownUnit(unit: string) {', '-  return new RangeError(`Unknwon unit: ${unit}`);', '+  return new RangeError(`Unknown unit: ${unit}`);', '}'),
    [5],
  ],
  ['an error-message typo in a quoted string', 'src/errors.js', hunk(1, '-throw new Error("could not recieve data");', '+throw new Error("could not receive data");'), [1]],
  ['a line comment typo', 'cmd/main.go', hunk(7, '-\t// Defualt to the current directory.', '+\t// Default to the current directory.', '\tdir := "."'), [7]],
  ['a Python comment typo after code', 'app/cli.py', hunk(3, '-x = parse(arg)  # retrun early on bad input', '+x = parse(arg)  # return early on bad input'), [3]],
  [
    'a block comment typo',
    'src/lib.c',
    hunk(10, '/*', '- * Teh buffer is freed by the caller.', '+ * The buffer is freed by the caller.', ' */', 'void f(void);'),
    [11],
  ],
  ['two typos on one line', 'src/a.ts', hunk(1, '-// Units are seperate; an error occured here.', '+// Units are separate; an error occurred here.'), [1]],
  ['a Java text block', 'src/Help.java', hunk(1, 'String help = """', '-    Usage: tool [optoins]', '+    Usage: tool [options]', '    """;'), [2]],
  ['a Go raw string', 'cmd/help.go', hunk(1, 'const usage = `', '-Prints the curent version.', '+Prints the current version.', '`'), [2]],
  ['CRLF line endings', 'src/a.ts', '@@ -1,2 +1,2 @@\r\n-// we recieve it\r\n+// we receive it\r\n const x = 1;', [1]],
];

describe('typoOnlyEdit accepts', () => {
  for (const [name, path, patch, lines] of accepted) {
    it(name, () => {
      assert.deepEqual(typoOnlyEdit(path, patch), { ok: true, lines });
    });
  }
});

const rejected: ReadonlyArray<[string, string, string | undefined, string]> = [
  [
    'a code change hidden after a comment in the same line',
    'src/retry.ts',
    hunk(1, '/**', '- * Retry the reqeust once. */ const retry = isIdempotnt(req); /*', '+ * Retry the request once. */ const retry = isIdempotent(req); /*', ' */'),
    'not a small fix inside a comment or string',
  ],
  ['a code change after a comment marker inside a string', 'src/a.ts', hunk(1, '-const s = "/* not a comment"; recieve();', '+const s = "/* not a comment"; receive();'), 'not a small fix inside a comment or string'],
  ['an identifier change in code', 'src/a.ts', hunk(1, '-const allow = check(usr);', '+const allow = check(user);'), 'not a small fix inside a comment or string'],
  ['a one-word string that is a value, not prose', 'src/roles.ts', hunk(1, '-const role = "user";', '+const role = "users";'), 'not a small fix inside a comment or string'],
  ['a changed number in a comment', 'src/a.ts', hunk(1, '-// wait 30 seconds', '+// wait 300 seconds'), 'not a small fix inside a comment or string'],
  ['a word changed by more than two edits', 'src/a.ts', hunk(1, '-// the fast path', '+// the slow path'), 'not a small fix inside a comment or string'],
  ['more than three words changed on a line', 'src/a.ts', hunk(1, '-// teh quik browm foz jumps', '+// the quick brown fox jumps'), 'not a small fix inside a comment or string'],
  ['an interpolated name', 'src/a.ts', hunk(1, '-log(`hello ${ name } there`);', '+log(`hello ${ nmae } there`);'), 'not a small fix inside a comment or string'],
  ['a Kotlin $name template', 'src/A.kt', hunk(1, '-println("hello $name there")', '+println("hello $nmae there")'), 'not a small fix inside a comment or string'],
  ['a Python format field', 'app/a.py', hunk(1, '-print(f"hello {name} there")', '+print(f"hello {nmae} there")'), 'not a small fix inside a comment or string'],
  ['a line comment turned into a block comment', 'src/a.ts', hunk(1, '-// recieve', '+/* receive */'), 'not a small fix inside a comment or string'],
  ['an unclosed block comment', 'src/a.c', hunk(1, '/*', '- * recieve the data', '+ * receive the data'), 'unclosed comment or string'],
  ['an edit that closes a comment early', 'src/a.c', hunk(1, '/*', '- * keep this */', '+ * keep this', ' run(); */'), 'the edit changes what is code'],
  ['an unclosed string on one line', 'src/a.ts', hunk(1, '-const s = "recieve', '+const s = "receive'), 'cannot read the code around the change'],
  ['a possible regular expression literal', 'src/a.ts', hunk(1, 'const q = /"/g; // see', '-const t = "a recieve b";', '+const t = "a receive b";'), 'cannot read the code around the change'],
  ['an added line', 'src/a.ts', hunk(1, '// one', '+// two'), 'lines added or removed'],
  ['a removed line', 'src/a.ts', hunk(1, '-// one', '// two'), 'lines added or removed'],
  ['an unchanged line', 'src/a.ts', hunk(1, '-// one', '+// one'), 'not a small fix inside a comment or string'],
  ['an unknown extension', 'lib/parser.rb', hunk(1, '-# recieve', '+# receive'), 'language not recognised'],
  ['a file with no extension', 'bin/run', hunk(1, '-# recieve', '+# receive'), 'language not recognised'],
  ['a missing patch', 'src/a.ts', undefined, 'no patch'],
  ['a patch with no changes', 'src/a.ts', '@@ -1,1 +1,1 @@\n // one', 'no changed lines'],
];

describe('typoOnlyEdit rejects', () => {
  for (const [name, path, patch, reason] of rejected) {
    it(name, () => {
      assert.deepEqual(typoOnlyEdit(path, patch), { ok: false, reason });
    });
  }
});

describe('syntaxFor', () => {
  it('knows common languages by extension, ignoring case, and nothing else', () => {
    for (const path of ['a.ts', 'b.TSX', 'c.py', 'd.go', 'e.java', 'f.kt', 'g.cs', 'h.cpp', 'i.h', 'j.mjs']) assert.ok(syntaxFor(path), path);
    for (const path of ['a.rb', 'b.sh', 'c.json', 'd.yml', 'e.rs', 'Makefile', '.ts']) assert.equal(syntaxFor(path), undefined, path);
  });
});
