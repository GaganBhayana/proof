import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findWeakenedAssertions, type WeakeningKind } from './assertions.ts';

/** A one-hunk patch: `-` and `+` lines as given, context lines with a leading space. */
function hunk(lines: readonly string[], start = 10): string {
  return [`@@ -${start},${lines.length} +${start},${lines.length} @@`, ...lines].join('\n');
}

function kinds(path: string, patch: string): [WeakeningKind, string][] {
  return findWeakenedAssertions([{ path, patch }]).map((w) => [w.kind, w.quote]);
}

const detected: ReadonlyArray<[string, string, string[], WeakeningKind]> = [
  // JavaScript and TypeScript
  ['js removed', 'test/a.test.ts', [" test('rounds', () => {", "-  expect(round(1.55)).toBe(1.6);", ' });'], 'removed'],
  ['js commented out', 'test/a.test.js', ["-  assert.equal(round(1.55), 1.6);", "+  // assert.equal(round(1.55), 1.6);"], 'removed'],
  ['js toEqual to toBeDefined', 'test/a.test.ts', ['-  expect(parse(input)).toEqual({ a: 1 });', '+  expect(parse(input)).toBeDefined();'], 'loosened'],
  ['js toBe to toBeTruthy', 'src/a.spec.tsx', ['-  expect(isValid(x)).toBe(true);', '+  expect(isValid(x)).toBeTruthy();'], 'loosened'],
  ['js assert.equal to assert.ok', 'test/a.test.mjs', ['-  assert.equal(result.code, 0);', '+  assert.ok(result);'], 'loosened'],
  ['js string expectation', 'test/format.test.ts', ["-  assert.equal(formatDuration(1550), '1.6s');", "+  assert.equal(formatDuration(1550), '1.55s');"], 'expectation-changed'],
  ['js object expectation', 'test/a.test.ts', ["-  expect(parse('a=1')).toEqual({ a: 1 });", "+  expect(parse('a=1')).toEqual({ a: '1' });"], 'expectation-changed'],
  ['js negative number', 'test/a.test.ts', ['-  expect(compare(a, b)).toBe(1);', '+  expect(compare(a, b)).toBe(-1);'], 'expectation-changed'],
  ['js want variable', 'test/a.test.ts', ["-  const expected = '1.6s';", "+  const expected = '1.55s';"], 'expectation-changed'],
  // Python
  ['py removed', 'tests/test_format.py', ['     def test_rounds(self):', '-        self.assertEqual(round_to(1.55), 1.6)', '         pass'], 'removed'],
  ['py assertEqual to assertIsNotNone', 'tests/test_format.py', ['-        self.assertEqual(result, 3)', '+        self.assertIsNotNone(result)'], 'loosened'],
  ['py assert == to bare assert', 'test_parse.py', ['-    assert parse("x") == 3', '+    assert result'], 'loosened'],
  ['py assert statement expectation', 'tests/test_format.py', ["-    assert format_duration(1550) == '1.6s'", "+    assert format_duration(1550) == '1.55s'"], 'expectation-changed'],
  ['py assertEqual expectation', 'tests/test_format.py', ["-        self.assertEqual(format_duration(1550), '1.6s')", "+        self.assertEqual(format_duration(1550), '1.55s')"], 'expectation-changed'],
  ['py expected variable', 'tests/test_format.py', ["-    expected = '1.6s'", "+    expected = '1.55s'  # matches output"], 'expectation-changed'],
  // Go
  ['go removed', 'format_test.go', ['-\tassert.Equal(t, "1.6s", Format(1550))'], 'removed'],
  ['go t.Errorf removed', 'format_test.go', ['\tif got := Format(1550); got != "1.6s" {', '-\t\tt.Errorf("got %q", got)', '\t}'], 'removed'],
  ['go Equal to NotNil', 'format_test.go', ['-\tassert.Equal(t, 3, n)', '+\tassert.NotNil(t, n)'], 'loosened'],
  ['go require.Equal to NoError', 'format_test.go', ['-\trequire.Equal(t, want, got)', '+\trequire.NoError(t, err)'], 'loosened'],
  ['go testify expectation', 'format_test.go', ['-\tassert.Equal(t, "1.6s", Format(1550))', '+\tassert.Equal(t, "1.55s", Format(1550))'], 'expectation-changed'],
  ['go if comparison', 'format_test.go', ['-\tif got := Format(1550); got != "1.6s" {', '+\tif got := Format(1550); got != "1.55s" {'], 'expectation-changed'],
  ['go table want field', 'format_test.go', ['-\t\t{name: "rounds", in: 1550, want: "1.6s"},', '+\t\t{name: "rounds", in: 1550, want: "1.55s"},'], 'expectation-changed'],
];

for (const [name, path, lines, kind] of detected) {
  test(`findWeakenedAssertions detects: ${name}`, () => {
    const found = kinds(path, hunk(lines));
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.equal(found[0]?.[0], kind);
  });
}

const lookAlikes: ReadonlyArray<[string, string, string[]]> = [
  ['js added cases only', 'test/bytes.test.ts', [' ', "+test('parseBytes accepts zero', () => {", "+  assert.equal(parseBytes('0KB'), 0);", '+});']],
  ['js renamed test, same assertions', 'test/a.test.ts', ["-test('old name', () => {", "+test('rounds to one decimal', () => {", "   assert.equal(round(1.55), 1.6);", ' });']],
  [
    'js test rewritten in place with its assertions',
    'test/a.test.ts',
    ["-it('rounds', () => {", "-  expect(round(1.55)).toBe(1.6);", '-});', "+describe('round', () => {", "+  it('rounds up', () => {", '+    expect(round(1.55)).toBe(1.6);', '+  });', '+});'],
  ],
  ['js changed input, same expectation', 'test/bytes.test.ts', ["-  assert.equal(parseBytes('5kb'), 5120);", "+  assert.equal(parseBytes('5KB'), 5120);"]],
  ['js strong matcher swapped for another', 'test/a.test.ts', ['-  expect(list).toEqual([1, 2]);', '-  expect(list).toHaveLength(2);', '+  expect(list).toStrictEqual([1, 2]);', '+  expect(list.length).toBe(2);']],
  ['js weak matcher made strict', 'test/a.test.ts', ['-  expect(x).toBeDefined();', '+  expect(x).toEqual({ a: 1 });']],
  ['js comment edited', 'test/a.test.ts', ["-  // expect(round(1.55)).toBe(1.6);", "+  // expect(round(1.55)).toBe('1.6');"]],
  ['js removed non-assertion lines', 'test/a.test.ts', ['-  const unused = setup();', '-  console.log(unused);']],
  ['py renamed test', 'tests/test_format.py', ['-    def test_old(self):', '+    def test_rounds_to_one_decimal(self):', "         self.assertEqual(format_duration(1550), '1.6s')"]],
  ['py removed assertion replaced by another', 'tests/test_format.py', ["-        self.assertEqual(f(1), 'a')", "+        self.assertIn('a', f(1))"]],
  ['py changed input', 'tests/test_format.py', ["-    assert format_duration(1550) == '1.6s'", "+    assert format_duration(1549) == '1.6s'"]],
  ['go t.Errorf message edited', 'format_test.go', ['-\t\tt.Errorf("Format(1550) = %q, want 1.6s", got)', '+\t\tt.Errorf("Format(1550) = %q, want %q", got, "1.6s")']],
  ['go table input changed', 'format_test.go', ['-\t\t{name: "rounds", in: 1550, want: "1.6s"},', '+\t\t{name: "rounds", in: 1551, want: "1.6s"},']],
  ['go table field after want changed', 'format_test.go', ['-\t\t{in: 1550, want: "1.6s", name: "rounds"},', '+\t\t{in: 1550, want: "1.6s", name: "rounds up"},']],
  ['js expected computed from a call', 'test/a.test.ts', ["-  const expected = format('1.6s');", "+  const expected = format('1.55s');"]],
  ['go err check changed', 'format_test.go', ['-\tif err != nil {', '+\tif err != nil && !errors.Is(err, io.EOF) {']],
  ['unsupported language', 'spec/format_spec.rb', ["-    expect(format(1550)).to eq('1.6s')", "+    expect(format(1550)).to eq('1.55s')"]],
];

for (const [name, path, lines] of lookAlikes) {
  test(`findWeakenedAssertions ignores: ${name}`, () => {
    assert.deepEqual(kinds(path, hunk(lines)), []);
  });
}

test('findWeakenedAssertions reports the replacing line, the old line and new-file line numbers', () => {
  const patch = ['@@ -14,3 +14,3 @@', " test('rounds', () => {", "-  assert.equal(formatDuration(1550), '1.6s');", "+  assert.equal(formatDuration(1550), '1.55s');", ' });'].join('\n');
  assert.deepEqual(findWeakenedAssertions([{ path: 'test/format.test.ts', patch }]), [
    {
      file: 'test/format.test.ts',
      line: 15,
      kind: 'expectation-changed',
      quote: "assert.equal(formatDuration(1550), '1.55s');",
      was: "assert.equal(formatDuration(1550), '1.6s');",
    },
  ]);
});

test('findWeakenedAssertions places a removed assertion at the next new-file line', () => {
  const patch = ['@@ -20,3 +20,2 @@', ' a();', '-  expect(b()).toBe(2);', ' c();'].join('\n');
  assert.deepEqual(findWeakenedAssertions([{ path: 'test/x.test.ts', patch }]), [
    { file: 'test/x.test.ts', line: 21, kind: 'removed', quote: 'expect(b()).toBe(2);' },
  ]);
});

test('findWeakenedAssertions does not count an assertion moved to another test file', () => {
  const line = "expect(round(1.55)).toBe(1.6);";
  const found = findWeakenedAssertions([
    { path: 'test/a.test.ts', patch: hunk([`-  ${line}`]) },
    { path: 'test/b.test.ts', patch: hunk([`+    ${line}`], 1) },
  ]);
  assert.deepEqual(found, []);
});

test('findWeakenedAssertions still counts a removal when another file adds a different assertion', () => {
  const found = findWeakenedAssertions([
    { path: 'test/a.test.ts', patch: hunk(['-  expect(round(1.55)).toBe(1.6);']) },
    { path: 'test/b.test.ts', patch: hunk(['+  expect(other()).toBe(3);'], 1) },
  ]);
  assert.deepEqual(found.map((w) => [w.file, w.kind]), [['test/a.test.ts', 'removed']]);
});

test('findWeakenedAssertions lets an assertion added later in the same file stand in for a removed one', () => {
  const patch = ['@@ -1,2 +1,1 @@', '-  expect(a()).toBe(1);', ' x();', '@@ -40,1 +39,2 @@', ' y();', '+  expect(a()).toEqual(1);'].join('\n');
  assert.deepEqual(findWeakenedAssertions([{ path: 'test/a.test.ts', patch }]), []);
});

test('findWeakenedAssertions handles CRLF patches, unclosed strings and lines outside a hunk', () => {
  const patch = ['-  expect(x).toBe(1);', '@@ -1,2 +1,2 @@', "-  expect(f('a)).toBe(1);", "+  expect(f('a)).toBe(2);", '\\ No newline at end of file'].join('\r\n');
  // The unclosed string keeps the literals unread, so no expected value is compared.
  assert.deepEqual(findWeakenedAssertions([{ path: 'test/a.test.ts', patch }]), []);
});

test('findWeakenedAssertions cuts long quotes', () => {
  const long = `-  expect(x).toBe('${'a'.repeat(500)}');`;
  const [found] = findWeakenedAssertions([{ path: 'test/a.test.ts', patch: hunk([long]) }]);
  assert.equal(found?.quote.length, 200);
});

test('findWeakenedAssertions stays linear on large patches', () => {
  const lines = Array.from({ length: 20_000 }, (_, n) => `-  expect(f(${n})).toBe(${n});`);
  const added = Array.from({ length: 20_000 }, () => '+  expect(same()).toBe(1);');
  const started = performance.now();
  const found = findWeakenedAssertions([{ path: 'test/a.test.ts', patch: hunk([...lines, ...added]) }]);
  assert.equal(found.length, 0);
  const long = `-  assert.equal(f(${'('.repeat(100_000)}), 1);`;
  findWeakenedAssertions([{ path: 'test/b.test.ts', patch: hunk([long]) }]);
  assert.ok(performance.now() - started < 2000);
});
