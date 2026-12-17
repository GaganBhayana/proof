import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ignoredBy, matchSegment, MAX_IGNORE_PATTERNS, MAX_MATCH_STEPS, MAX_PATTERN_LENGTH, parseGitignore } from './gitignore.ts';

/** The ignore line that ignores `path` under `text`, or `undefined`. */
const lineFor = (text: string, path: string): number | undefined => ignoredBy(parseGitignore(text), path)?.line;

describe('parseGitignore', () => {
  it('skips blank lines and comments, and reads negation, directory-only and anchoring', () => {
    const patterns = parseGitignore('# build\n\ndist/\n!dist/keep.js\n/coverage\n*.log\nsrc/gen/\n');
    assert.deepEqual(
      patterns.map((p) => [p.line, p.text, p.negated, p.dirOnly, p.segments.join('/')]),
      [
        [3, 'dist/', false, true, '**/dist'],
        [4, '!dist/keep.js', true, false, 'dist/keep.js'],
        [5, '/coverage', false, false, 'coverage'],
        [6, '*.log', false, false, '**/*.log'],
        [7, 'src/gen/', false, true, 'src/gen'],
      ],
    );
  });

  it('drops trailing spaces unless escaped, and reads CRLF files', () => {
    const [plain, escaped] = parseGitignore('dist   \r\nname\\ \r\n');
    assert.equal(plain?.text, 'dist');
    assert.equal(escaped?.text, 'name\\ ');
    assert.ok(matchSegment(escaped?.segments[1] ?? '', 'name '));
  });

  it('keeps trailing tabs and skips a byte order mark, as Git does', () => {
    assert.equal(lineFor('dist/\t\n', 'dist/a.js'), undefined);
    assert.equal(parseGitignore('dist\t\n')[0]?.text, 'dist\t');
    assert.equal(lineFor('\uFEFFdist/\n', 'dist/a.js'), 1);
  });

  it('treats escaped # and ! as literal characters', () => {
    assert.equal(lineFor('\\#notes\n', '#notes'), 1);
    assert.equal(lineFor('\\!important\n', '!important'), 1);
    assert.equal(parseGitignore('\\!important\n')[0]?.negated, false);
  });

  it('skips lines it cannot read, so they ignore nothing', () => {
    assert.deepEqual(parseGitignore(`${'a'.repeat(MAX_PATTERN_LENGTH + 1)}\n[[:alpha:]]*\n!\n/\n`), []);
  });

  it(`keeps at most ${MAX_IGNORE_PATTERNS} patterns`, () => {
    assert.equal(parseGitignore('x\n'.repeat(MAX_IGNORE_PATTERNS + 10)).length, MAX_IGNORE_PATTERNS);
  });
});

describe('ignoredBy', () => {
  it('ignores everything under a directory pattern, at any depth unless anchored', () => {
    assert.equal(lineFor('dist/\n', 'dist/index.js'), 1);
    assert.equal(lineFor('dist/\n', 'packages/core/dist/index.js'), 1);
    assert.equal(lineFor('/dist/\n', 'packages/core/dist/index.js'), undefined);
    assert.equal(lineFor('/dist/\n', 'dist/a/b.js'), 1);
  });

  it('matches a directory-only pattern against directories, not a file of that name', () => {
    assert.equal(lineFor('build/\n', 'build'), undefined);
    assert.equal(lineFor('build\n', 'build'), 1);
  });

  it('matches name globs at any depth', () => {
    assert.equal(lineFor('*.min.js\n', 'public/vendor/app.min.js'), 1);
    assert.equal(lineFor('*.min.js\n', 'public/app.js'), undefined);
    assert.equal(lineFor('app.?s\n', 'src/app.js'), 1);
    assert.equal(lineFor('*.[jt]s.map\n', 'dist/a.ts.map'), 1);
    assert.equal(lineFor('*.[!j]s\n', 'a.js'), undefined);
    assert.equal(lineFor('*.[!j]s\n', 'a.ts'), 1);
  });

  it('reads ** at the start, middle and end of a pattern', () => {
    assert.equal(lineFor('**/build/\n', 'a/b/build/out.js'), 1);
    assert.equal(lineFor('docs/**/gen\n', 'docs/gen'), 1);
    assert.equal(lineFor('docs/**/gen\n', 'docs/a/b/gen'), 1);
    assert.equal(lineFor('dist/**\n', 'dist/x/y.js'), 1);
    assert.equal(lineFor('dist/**\n', 'dist'), undefined);
  });

  it('lets the last matching pattern win', () => {
    assert.equal(lineFor('*.js\n!*.js\n*.js\n', 'x.js'), undefined, 'a negation anywhere keeps the file');
    assert.equal(lineFor('out/\ndist/\n', 'dist/x.js'), 2);
  });

  it('keeps a file that a negated pattern names, as the project means to commit it', () => {
    const text = 'dist/*\n!dist/keep.js\n';
    assert.equal(lineFor(text, 'dist/index.js'), 1);
    assert.equal(lineFor(text, 'dist/keep.js'), undefined);
    // Git keeps keep.js ignored here (its directory is excluded), but PRoof fails closed.
    assert.equal(lineFor('dist/\n!dist/keep.js\n', 'dist/keep.js'), undefined);
    assert.equal(lineFor('dist/\n!dist/keep.js\n', 'dist/other.js'), 1);
  });

  it('makes a pattern with an unclosed [ match nothing, as Git does', () => {
    assert.equal(lineFor('dist/[\n', 'dist/['), undefined);
    assert.equal(lineFor('[ab\n', '[ab'), undefined);
    assert.equal(lineFor('\\[ab\n', '[ab'), 1);
  });

  it('is case-sensitive, like Git on Linux', () => {
    assert.equal(lineFor('dist/\n', 'Dist/a.js'), undefined);
  });

  it('stays fast on hostile patterns and paths', () => {
    const pattern = `${'*a'.repeat(100)}*b\n`;
    const name = 'a'.repeat(5_000);
    const start = performance.now();
    assert.equal(lineFor(pattern, `x/${name}`), undefined);
    assert.equal(lineFor('**/**/**/**/**/**/z\n', `${'d/'.repeat(60)}y`), undefined);
    assert.ok(performance.now() - start < 1_000);
  });

  it('stays fast with many hostile patterns against a deep path, and fails closed past the budget', () => {
    const many = (line: string) => parseGitignore(Array.from({ length: MAX_IGNORE_PATTERNS }, () => line).join('\n'));
    const deep = `${'a/'.repeat(63)}b`;
    const longDeep = `${`${'a'.repeat(60)}/`.repeat(63)}x.js`;
    for (const patterns of [many(`${Array(99).fill('**').join('/')}/c`), many(`${'*a'.repeat(149)}c`), many('**/a*a*a*a*a*a*a*a*a*a*c/**/d')]) {
      const start = performance.now();
      assert.equal(ignoredBy(patterns, deep), undefined);
      assert.equal(ignoredBy(patterns, longDeep), undefined);
      assert.ok(performance.now() - start < 1_500);
    }
    const budget = { steps: MAX_MATCH_STEPS + 1 };
    assert.equal(ignoredBy(parseGitignore('dist/\n'), 'dist/a.js', budget), undefined);
    assert.equal(ignoredBy(parseGitignore('dist/\n'), 'dist/a.js', { steps: 0 })?.line, 1);
  });
});
