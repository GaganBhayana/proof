import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeProse, matchingTestEdit, proseTypoEdit, syntaxFor, typoOnlyEdit } from './typo.ts';
import type { TypoEditResult } from './typo.ts';

/** The fixed lines of an accepted edit, or the reason it was refused. */
const linesOf = (result: TypoEditResult): readonly number[] | string => (result.ok ? result.lines : result.reason);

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
    'an error-message typo in a template literal at the top of a file',
    'src/errors.ts',
    hunk(1, 'export function unknownUnit(unit: string) {', '-  return new RangeError(`Unknwon unit: ${unit}`);', '+  return new RangeError(`Unknown unit: ${unit}`);', '}'),
    [2],
  ],
  ['an error-message typo in a quoted string', 'src/errors.js', hunk(1, '-throw new Error("could not recieve data");', '+throw new Error("could not receive data");'), [1]],
  [
    'a quoted error message deep in a file',
    'src/errors.js',
    hunk(40, 'function read(path) {', '-  throw new Error("could not recieve data [retry later]");', '+  throw new Error("could not receive data [retry later]");', '}'),
    [41],
  ],
  [
    'a docstring that could only be read from code (an apostrophe rules out starting in a string)',
    'app/users.py',
    hunk(50, '    name = lookup(uid)', '-    # the user\'s naem', '+    # the user\'s name', '    return name'),
    [51],
  ],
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
  ['a comment typo in docs code', 'docs/conf.py', hunk(5, '-# Teh theme for the site.', '+# The theme for the site.', 'html_theme = "furo"'), [5]],
  ['CRLF line endings', 'src/a.ts', '@@ -1,2 +1,2 @@\r\n-// we recieve it\r\n+// we receive it\r\n const x = 1;', [1]],
  ['a string after a regular expression literal', 'src/a.ts', hunk(1, 'const q = /"/g; // see', '-const t = "a recieve b";', '+const t = "a receive b";'), [2]],
  ['a comment after a regex with a slash in a class and an escaped slash', 'src/a.js', hunk(1, "-const re = /[/'\\/]+/gu; // recieve", "+const re = /[/'\\/]+/gu; // receive"), [1]],
  ['a regex after return', 'src/a.ts', hunk(1, '-  return /"/.test(s); // teh quote', '+  return /"/.test(s); // the quote'), [1]],
  ['a comment after division', 'src/a.ts', hunk(1, '-const half = total / 2; // teh half', '+const half = total / 2; // the half'), [1]],
  ['a comment after division of a bracketed sum', 'src/a.ts', hunk(1, '-const mid = (lo + f("(")) / 2; // teh middle', '+const mid = (lo + f("(")) / 2; // the middle'), [1]],
  ['a comment after division of a property named like a keyword', 'src/a.ts', hunk(1, '-const half = range.in / 2; // teh half', '+const half = range.in / 2; // the half'), [1]],
  ['a comment after the regex of an if statement', 'src/a.ts', hunk(1, '-  if (ok) /"/.test(s); // teh quote', '+  if (ok) /"/.test(s); // the quote'), [1]],
  [
    // Read from inside a template literal, `Unknwon unit` would be two words side by side in code.
    'a one-line template literal deep in a TypeScript file',
    'src/errors.ts',
    hunk(4, 'export function unknownUnit(unit: string) {', '-  return new RangeError(`Unknwon unit: ${unit}`);', '+  return new RangeError(`Unknown unit: ${unit}`);', '}'),
    [5],
  ],
  [
    // The same line as the decorator case below, without the `@`: `Input name` cannot be code.
    'a template literal whose other reading puts two plain words side by side on another part of the line',
    'src/q.ts',
    hunk(4, '-  f(`Error: recieve, data.`, `Input name`);', '+  f(`Error: receive, data.`, `Input name`);'),
    [4],
  ],
];

describe('typoOnlyEdit accepts', () => {
  for (const [name, path, patch, lines] of accepted) {
    it(name, () => {
      assert.deepEqual(linesOf(typoOnlyEdit(path, patch)), lines);
    });
  }
});

const MAYBE_CODE = 'the change may be code if the hunk starts inside a comment or string';
const DIRECTIVE = 'a tool directive changed';
const NOT_PROSE = 'not a small fix inside a comment or string';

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
  ['a slash at the start of a line', 'src/a.ts', hunk(1, '  / 2; const q = "/"', '-const t = "a recieve b";', '+const t = "a receive b";'), 'cannot read the code around the change'],
  ['a slash after a closing brace', 'src/a.ts', hunk(1, 'if (a) {} /"/.test(s)', '-// recieve', '+// receive'), 'cannot read the code around the change'],
  ['a slash after a ) whose ( is on another line', 'src/a.ts', hunk(1, '  ) / "/"', '-// recieve', '+// receive'), 'cannot read the code around the change'],
  ['a slash after ++', 'src/a.ts', hunk(1, 'x = i++ / 2; // "', '-// recieve', '+// receive'), 'cannot read the code around the change'],
  ['a regular expression that does not close', 'src/a.ts', hunk(1, 'const q = /"[/;', '-// recieve', '+// receive'), 'cannot read the code around the change'],
  ['a word inside a regular expression in source', 'src/units.ts', hunk(1, '-const unit = /^(?:kb|mb|gb) unts$/i;', '+const unit = /^(?:kb|mb|gb) units$/i;'), NOT_PROSE],
  ['an added line', 'src/a.ts', hunk(1, '// one', '+// two'), 'lines added or removed'],
  ['a removed line', 'src/a.ts', hunk(1, '-// one', '// two'), 'lines added or removed'],
  ['an unchanged line', 'src/a.ts', hunk(1, '-// one', '+// one'), 'not a small fix inside a comment or string'],
  ['an unknown extension', 'lib/parser.rb', hunk(1, '-# recieve', '+# receive'), 'language not recognised'],
  ['a file with no extension', 'bin/run', hunk(1, '-# recieve', '+# receive'), 'language not recognised'],
  ['a missing patch', 'src/a.ts', undefined, 'no patch'],
  ['a patch with no changes', 'src/a.ts', '@@ -1,1 +1,1 @@\n // one', 'no changed lines'],
  // A hunk does not say whether it starts in code; these change code if it starts inside a string or comment.
  [
    'a code change below a docstring the hunk starts inside',
    'app/limits.py',
    hunk(20, '    The limit is the larger of the two.', '    """', '    limit = max(a, b)', '-    return max(limit, cap)', '+    return min(limit, cap)', '', 'def g():', '    """Docstring for g.'),
    MAYBE_CODE,
  ],
  [
    'a code change below a template literal the hunk starts inside',
    'src/q.ts',
    hunk(10, '  WHERE id = 1', '`', '-  await grant(user)', '+  await grant(usr)', 'const help = `'),
    MAYBE_CODE,
  ],
  [
    // JSX text may put words side by side, so in `.js`, `.jsx` and `.tsx` the reading from inside a template stands.
    'a one-line template literal deep in a JavaScript file',
    'src/errors.js',
    hunk(4, 'export function unknownUnit(unit) {', '-  return new RangeError(`Unknwon unit: ${unit}`);', '+  return new RangeError(`Unknown unit: ${unit}`);', '}'),
    MAYBE_CODE,
  ],
  [
    'a one-line template literal deep in a TSX file',
    'src/Errors.tsx',
    hunk(4, 'export function unknownUnit(unit: string) {', '-  return new RangeError(`Unknwon unit: ${unit}`);', '+  return new RangeError(`Unknown unit: ${unit}`);', '}'),
    MAYBE_CODE,
  ],
  [
    // From inside a template, `Error: recieve, data.` is code with no two words side by side.
    'a TypeScript template literal deep in a file whose other reading may be valid code',
    'src/q.ts',
    hunk(4, '-  throw new Error(`Error: recieve, data.`);', '+  throw new Error(`Error: receive, data.`);'),
    MAYBE_CODE,
  ],
  [
    // A keyword next to a word is valid code (`return value`), so it does not rule the reading out.
    'a template literal whose other reading only puts a keyword next to a word',
    'src/q.ts',
    hunk(4, '-  return `return valeu`;', '+  return `return value`;'),
    MAYBE_CODE,
  ],
  [
    'a template literal whose other reading puts a decorator next to a word',
    'src/q.ts',
    hunk(4, '-  f(`Error: recieve, data.`, `@Input name`);', '+  f(`Error: receive, data.`, `@Input name`);'),
    MAYBE_CODE,
  ],
  [
    'a template literal whose other reading has a slash in code',
    'src/q.ts',
    hunk(4, '-  return `Unknwon unit / ${a}`;', '+  return `Unknown unit / ${a}`;'),
    MAYBE_CODE,
  ],
  ['a Java text block deep in a file', 'src/Help.java', hunk(20, 'String help = """', '-    Usage: tool [optoins]', '+    Usage: tool [options]', '    """;'), MAYBE_CODE],
  [
    'a code change after a URL in a block comment the hunk starts inside',
    'src/a.c',
    hunk(8, '-  * See https://example.com */ int ok = is_admin(u);', '+  * See https://example.com */ int ok = is_admn(u);', 'int x = 1;'),
    MAYBE_CODE,
  ],
  ['a Python doctest', 'app/m.py', hunk(1, 'def f(a, b):', '    """Larger of two.', '', '-    >>> max(1, 2)', '+    >>> min(1, 2)', '    2', '    """'), 'doctest in the change'],
  ['a doctest expected output', 'app/m.py', hunk(1, '    >>> greet()', '-    hello wrold', '+    hello world'), 'doctest in the change'],
  ['a Go build constraint', 'cmd/x_linux.go', hunk(1, '-//go:build linux', '+//go:build linus', '', 'package main'), DIRECTIVE],
  ['a Go embed directive', 'web/assets.go', hunk(3, '-//go:embed static', '+//go:embed statik', 'var files embed.FS'), DIRECTIVE],
  ['a cgo preamble', 'c/x.go', hunk(1, '-// #include <stdlib.h>', '+// #include <stdlob.h>', 'import "C"'), DIRECTIVE],
  ['an eslint directive', 'src/a.ts', hunk(1, '-// eslint-disable-next-line no-eval', '+// eslint-disable-next-line no-evil', 'eval(x);'), DIRECTIVE],
  ['a TypeScript directive', 'src/a.ts', hunk(1, '-// @ts-expect-error the type is wrong', '+// @ts-expect-error the type is wrnog', 'f(x);'), DIRECTIVE],
  ['a Python type comment', 'app/t.py', hunk(1, '-x = f()  # type: ignore', '+x = f()  # type: ignored'), DIRECTIVE],
  ['a noqa comment', 'app/t.py', hunk(1, '-import os  # noqa: unused import', '+import os  # noqa: unused imprt'), DIRECTIVE],
  ['a shebang', 'app/t.py', hunk(1, '-#!/usr/bin/env python', '+#!/usr/bin/env pyhton', 'import os'), DIRECTIVE],
  ["a 'use client' directive", 'app/page.tsx', hunk(1, "-'use client';", "+'use clinet';", '', "import x from 'y';"), DIRECTIVE],
  ["a 'use strict' directive", 'lib/a.js', hunk(1, "-'use strict';", "+'use stric';", '', 'module.exports = 1;'), DIRECTIVE],
  ['an SQL query', 'app/db.py', hunk(1, '-q = "SELECT id FROM users WHERE active"', '+q = "SELECT id FROM user WHERE active"'), NOT_PROSE],
  ['a shell command', 'src/run.ts', hunk(1, '-exec("git push origin main");', '+exec("git push origin maim");'), NOT_PROSE],
  ['a command-line flag', 'src/run.ts', hunk(1, '-run("build the site --verbse");', '+run("build the site --verbose");'), NOT_PROSE],
  ['a string with code punctuation', 'src/a.ts', hunk(1, '-const sel = "div.item > span";', '+const sel = "div.item > spam";'), NOT_PROSE],
];

describe('typoOnlyEdit rejects', () => {
  for (const [name, path, patch, reason] of rejected) {
    it(name, () => {
      assert.deepEqual(typoOnlyEdit(path, patch), { ok: false, reason });
    });
  }
});

describe('looksLikeProse', () => {
  it('takes sentences, including brackets, colons and parentheses, and refuses data', () => {
    for (const text of ['could not receive data', 'Usage: tool [options]', 'value (optional) is 100% wrong', "can't read the file"]) assert.ok(looksLikeProse(text), text);
    for (const text of ['user', 'a=b c', 'select name from users', 'insert into t values', 'npm run build', 'rm -rf build', 'run it --force', 'see #12 now', 'Hello ${name}']) {
      assert.equal(looksLikeProse(text), false, text);
    }
  });
});

describe('syntaxFor', () => {
  it('knows common languages by extension, ignoring case, and nothing else', () => {
    for (const path of ['a.ts', 'b.TSX', 'c.py', 'd.go', 'e.java', 'f.kt', 'g.cs', 'h.cpp', 'i.h', 'j.mjs']) assert.ok(syntaxFor(path), path);
    for (const path of ['a.rb', 'b.sh', 'c.json', 'd.yml', 'e.rs', 'Makefile', '.ts']) assert.equal(syntaxFor(path), undefined, path);
  });
});

describe('proseTypoEdit', () => {
  const ok: ReadonlyArray<[string, string, readonly number[]]> = [
    ['a one-word README fix', hunk(10, '', '-You will recieve a number in milliseconds.', '+You will receive a number in milliseconds.'), [11]],
    ['two words on two lines', hunk(20, '-Units are seperate tokens.', '-If an error occured, the result is NaN.', '+Units are separate tokens.', '+If an error occurred, the result is NaN.'), [20, 21]],
    ['a word in a list item next to a link', hunk(3, '-- See the [guide](./guide.md) for teh details.', '+- See the [guide](./guide.md) for the details.'), [3]],
    ['a swapped pair of letters', hunk(1, '-Retrun early.', '+Return early.'), [1]],
    ['a word in the text of a reference link', hunk(5, '-Read [teh guide][guide], e.g. first.', '+Read [the guide][guide], e.g. first.'), [5]],
  ];
  for (const [name, patch, lines] of ok) {
    it(`accepts ${name}`, () => assert.deepEqual(linesOf(proseTypoEdit(patch)), lines));
  }

  const rejected: ReadonlyArray<[string, string | undefined, string]> = [
    ['no patch', undefined, 'no patch'],
    ['a patch with no changed lines', hunk(1, 'Same line.'), 'no changed lines'],
    ['an added line', hunk(1, '-One line.', '+One line.', '+And another.'), 'lines added or removed'],
    ['a link target', hunk(30, '-Read the [style guide](./styleguide.md).', '+Read the [style guide](./style.md).'), 'not a small word fix'],
    ['inline code', hunk(4, '-Run `npm tset` first.', '+Run `npm test` first.'), 'not a small word fix'],
    ['a bare URL', hunk(4, '-See https://exmaple.com/docs today.', '+See https://example.com/docs today.'), 'not a small word fix'],
    ['an e-mail address', hunk(4, '-Write to help@exmaple.org for help.', '+Write to help@example.org for help.'), 'not a small word fix'],
    ['a reference link definition', hunk(40, '-[guide]: ./guid.md', '+[guide]: ./guide.md'), 'not a small word fix'],
    ['a reference link label', hunk(4, '-Read [the guide][gide].', '+Read [the guide][guide].'), 'not a small word fix'],
    ['a path', hunk(4, '-See docs/guid.md for more.', '+See docs/guide.md for more.'), 'not a small word fix'],
    ['a file name', hunk(4, '-Edit config.ym first.', '+Edit config.yml first.'), 'not a small word fix'],
    ['a command-line flag', hunk(4, '-Pass the --cell option.', '+Pass the --cells option.'), 'not a small word fix'],
    ['an HTML tag inside a line', hunk(4, '-Use the <kdb>Ctrl</kdb> key.', '+Use the <kbd>Ctrl</kbd> key.'), 'not a small word fix'],
    ['a line of HTML', hunk(4, '-<p>Teh end.</p>', '+<p>The end.</p>'), 'code block or markup in the change'],
    ['a fenced code example', hunk(12, '```sh', '-gridctl render --cell 4x4 board.txt', '+gridctl render --cells 4x4 board.txt', '```'), 'code block or markup in the change'],
    ['indented code', hunk(12, '-    gridctl render --cell 4x4', '+    gridctl render --cells 4x4'), 'code block or markup in the change'],
    ['a changed number', hunk(1, '-Wait 5 seconds.', '+Wait 50 seconds.'), 'not a small word fix'],
    ['changed punctuation', hunk(1, '-It works, mostly.', '+It works; mostly.'), 'not a small word fix'],
    ['a different word', hunk(1, '-The default is fast.', '+The default is slow.'), 'not a small word fix'],
    ['four changed words on one line', hunk(1, '-teh cat adn teh dgo', '+the cat and the dog'), 'not a small word fix'],
    ['a very long line', hunk(1, `-${'word '.repeat(300)}teh`, `+${'word '.repeat(300)}the`), 'line too long to read'],
  ];
  for (const [name, patch, reason] of rejected) {
    it(`rejects ${name}`, () => assert.deepEqual(proseTypoEdit(patch), { ok: false, reason }));
  }

  it('stays fast on a long line of backticks, brackets and addresses', () => {
    const line = '`a ](b <c @d '.repeat(76);
    const started = performance.now();
    proseTypoEdit(hunk(1, `-${line}teh`, `+${line}the`));
    assert.ok(performance.now() - started < 50);
  });
});

describe('typo fixes report the words they replace', () => {
  it('in order, with repeats, as written', () => {
    const result = typoOnlyEdit('src/a.ts', hunk(1, '-// Units are seperate; an error occured, Occured.', '+// Units are separate; an error occurred, Occurred.'));
    assert.deepEqual(result.ok && result.words, [
      { from: 'seperate', to: 'separate', in: 'comment', previous: 'are', next: 'an' },
      { from: 'occured', to: 'occurred', in: 'comment', previous: 'error', next: 'Occurred' },
      { from: 'Occured', to: 'Occurred', in: 'comment', previous: 'occurred' },
    ]);
    const prose = proseTypoEdit(hunk(1, '-Retrun early.', '+Return early.'));
    assert.deepEqual(prose.ok && prose.words, [{ from: 'Retrun', to: 'Return', in: 'comment', next: 'early' }]);
  });

  it('with the neighbours inside the same string, not across code or an interpolation', () => {
    const first = typoOnlyEdit('src/a.ts', hunk(1, "-  log('Saved it', `Unknwon unit: ${unit}`);", "+  log('Saved it', `Unknown unit: ${unit}`);"));
    assert.deepEqual(first.ok && first.words, [{ from: 'Unknwon', to: 'Unknown', in: 'string', next: 'unit' }]);
    const after = typoOnlyEdit('src/a.ts', hunk(1, '-  log(`Unit ${unit} nto found`);', '+  log(`Unit ${unit} not found`);'));
    assert.deepEqual(after.ok && after.words, [{ from: 'nto', to: 'not', in: 'string', next: 'found' }]);
  });
});

describe('matchingTestEdit', () => {
  // As typoOnlyEdit reports the eval's code fix, `Unknwon unit: ${unit}` in a template literal.
  const fixes = [{ from: 'Unknwon', to: 'Unknown', in: 'string', next: 'unit' }] as const;
  const regexTest = hunk(8, '', "-  assert.throws(() => parseStrict('5q'), /Unknwon unit/);", "+  assert.throws(() => parseStrict('5q'), /Unknown unit/);");

  const ok: ReadonlyArray<[string, string, string, readonly number[]]> = [
    ['the same word in a regular expression literal', 'test/errors.test.ts', regexTest, [9]],
    ['the same word in a string', 'test/errors.test.js', hunk(3, "-  assert.equal(err.message, 'Unknwon unit: q');", "+  assert.equal(err.message, 'Unknown unit: q');"), [3]],
    ['the same word in a template literal deep in a file', 'test/errors.test.ts', hunk(30, '-  expect(f).toThrow(`Unknwon unit: ${u}`);', '+  expect(f).toThrow(`Unknown unit: ${u}`);'), [30]],
    ['the same word in a Python string', 'tests/test_units.py', hunk(4, '-    with pytest.raises(ValueError, match="Unknwon unit"):', '+    with pytest.raises(ValueError, match="Unknown unit"):'), [4]],
    ['the same word in a test comment', 'test/a.test.ts', hunk(2, '-  // Unknwon units throw.', '+  // Unknown units throw.'), [2]],
  ];
  for (const [name, path, patch, lines] of ok) {
    it(`accepts ${name}`, () => assert.deepEqual(linesOf(matchingTestEdit(path, patch, fixes)), lines));
  }

  const SAME = 'not the same word fix as in the code';
  const OTHER_TEXT = 'the same word fix in other text than in the code';
  const rejected: ReadonlyArray<[string, string, string, string]> = [
    [
      'a test that also changes another literal',
      'test/errors.test.ts',
      hunk(8, "-  assert.throws(() => parseStrict('5q'), /Unknwon unit/);", "+  assert.throws(() => parseStrict('5x'), /Unknown unit/);"),
      NOT_PROSE,
    ],
    [
      'a test that also removes an assertion',
      'test/errors.test.ts',
      hunk(8, "-  assert.throws(() => parseStrict('5q'), /Unknwon unit/);", "-  assert.throws(() => parseStrict('5z'), /Unknwon unit/);", "+  assert.throws(() => parseStrict('5q'), /Unknown unit/);"),
      'lines added or removed',
    ],
    [
      'a test that drops the expected message',
      'test/errors.test.ts',
      hunk(8, "-  assert.throws(() => parseStrict('5q'), /Unknwon unit/);", "+  assert.throws(() => parseStrict('5q'));"),
      NOT_PROSE,
    ],
    [
      'a different replacement in the test',
      'test/errors.test.ts',
      hunk(8, "-  assert.throws(() => parseStrict('5q'), /Unknwon unit/);", "+  assert.throws(() => parseStrict('5q'), /Unkown unit/);"),
      SAME,
    ],
    ['the same word in another case', 'test/errors.test.ts', hunk(8, '-  assert.match(msg, /unknwon unit/);', '+  assert.match(msg, /unknown unit/);'), SAME],
    ['a second word the code did not fix', 'test/errors.test.ts', hunk(8, '-  assert.match(msg, /Unknwon unti/);', '+  assert.match(msg, /Unknown unit/);'), SAME],
    ['the same word in code', 'test/errors.test.ts', hunk(8, '-  assert.ok(isUnknwon(u));', '+  assert.ok(isUnknown(u));'), NOT_PROSE],
    ['the same word as a test input of its own', 'test/errors.test.ts', hunk(8, "-  assert.ok(isWord('Unknwon'));", "+  assert.ok(isWord('Unknown'));"), OTHER_TEXT],
    ['the same word in another sentence', 'test/errors.test.ts', hunk(8, "-  assert.equal(f('an Unknwon thing'), 1);", "+  assert.equal(f('an Unknown thing'), 1);"), OTHER_TEXT],
    [
      'a code change after the regex of an if statement, which is not division',
      'test/errors.test.ts',
      hunk(8, "-  if (ok) /'/.test(s) && Unknwon(x); // it's", "+  if (ok) /'/.test(s) && Unknown(x); // it's"),
      NOT_PROSE,
    ],
    ['a test file in a language the scanner does not read', 'spec/errors_spec.rb', hunk(8, "-  expect { x }.to raise_error(/Unknwon unit/)", "+  expect { x }.to raise_error(/Unknown unit/)"), 'language not recognised'],
  ];
  for (const [name, path, patch, reason] of rejected) {
    it(`rejects ${name}`, () => assert.deepEqual(matchingTestEdit(path, patch, fixes), { ok: false, reason }));
  }

  it('rejects any word fix when the code fixed none', () => {
    assert.deepEqual(matchingTestEdit('test/errors.test.ts', regexTest, []), { ok: false, reason: SAME });
  });
});
