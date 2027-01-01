import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseYaml } from 'forge-core/config';
import { DEFAULT_SCOPE_OPTIONS } from './checks/scope.ts';
import { MAX_POLICY_BYTES, POLICY_PATH } from './collect/policy.ts';
import { MAX_ISSUES_FETCHED } from './pipeline.ts';
import { CHECK_NAMES, DEFAULT_POLICY, MAX_IGNORED_USERS, MAX_LABEL_LENGTH, MAX_WEIGHT, PENALTY_WEIGHTS, parsePolicy, type Weights } from './policy.ts';
import { BASE_SCORE, scoreChecks, signalChecks } from './score.ts';
import { LAUNCH_BAR, parseDataset, triage, type EvalCase } from '../eval/harness.ts';
import { brokenLinks, firstCodeBlock, headingAnchors, markdownLinks, markdownPages, markdownTables, type MarkdownTable } from '../test/helpers/markdown.ts';

// docs/scoring.md and docs/policy.md describe the code; these tests fail when the pages drift from it.

const root = new URL('../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');
const scoring = read('docs/scoring.md');
const policy = read('docs/policy.md');

/** Every leaf option of a policy as a dotted key, such as `thresholds.review-now`, with its value. */
function leaves(value: object, prefix = ''): [string, unknown][] {
  return Object.entries(value).flatMap(([key, v]): [string, unknown][] =>
    typeof v === 'object' && v !== null && !Array.isArray(v) ? leaves(v, `${prefix}${key}.`) : [[`${prefix}${key}`, v]],
  );
}

/** A default as the policy page writes it: YAML flow style in a code span. */
function asYaml(value: unknown): string {
  if (Array.isArray(value)) return `\`[${value.join(', ')}]\``;
  return `\`${typeof value === 'string' ? JSON.stringify(value) : String(value)}\``;
}

/** A weight as the scoring page writes it: `+10`, `-30`. */
const signed = (n: number): string => (n > 0 ? `+${n}` : String(n));
const code = (text: string): string => `\`${text}\``;

/** Body rows of every table in `markdown` whose first header cell is `first`. */
function rowsOf(markdown: string, first: string): readonly (readonly string[])[] {
  const tables = markdownTables(markdown).filter((t: MarkdownTable) => t.header[0] === first);
  assert.ok(tables.length > 0, `no table with a "${first}" column`);
  return tables.flatMap((t) => t.rows);
}

function rowFor(rows: readonly (readonly string[])[], key: string): readonly string[] {
  const row = rows.find((r) => r[0] === code(key));
  assert.ok(row, `${key} is not documented`);
  return row;
}

const weightNames = Object.keys(DEFAULT_POLICY.weights) as (keyof Weights)[];

/** True when `parsePolicy` accepts `input`. */
const accepts = (input: unknown): boolean => parsePolicy(input).ok;

describe('docs/policy.md', () => {
  const rows = rowsOf(policy, 'Key');
  const options = leaves(DEFAULT_POLICY);

  it('documents every .proof.yml option with its default', () => {
    for (const [key, value] of options) assert.equal(rowFor(rows, key)[1], asYaml(value), `default of ${key}`);
  });

  it('documents no option the policy does not have', () => {
    const known = new Set(options.map(([key]) => code(key)));
    for (const row of rows) assert.ok(known.has(row[0] ?? ''), `${row[0]} is not a policy option`);
  });

  it('gives each weight the range the validator allows', () => {
    for (const name of weightNames) {
      const range = PENALTY_WEIGHTS.includes(name) ? `-${MAX_WEIGHT} to 0 (penalty)` : `0 to ${MAX_WEIGHT} (bonus)`;
      assert.equal(rowFor(rows, `weights.${name}`)[2], range, `range of weights.${name}`);
    }
  });

  it('states the other limits', () => {
    for (const label of Object.keys(DEFAULT_POLICY.labels)) assert.match(rowFor(rows, `labels.${label}`)[2] ?? '', new RegExp(`^1 to ${MAX_LABEL_LENGTH} characters`));
    assert.match(rowFor(rows, 'external.ignoreUsers')[2] ?? '', new RegExp(`0 to ${MAX_IGNORED_USERS} GitHub logins`));
    assert.ok(policy.includes(`at most ${MAX_POLICY_BYTES / 1024} KiB`), 'the size cap');
    assert.ok(policy.startsWith(`# \`${POLICY_PATH}\``), 'the file name');
    assert.ok(policy.includes(`starting score of ${BASE_SCORE}.`), 'the base score');
  });

  // These ranges have no exported constant, so the validator itself is asked where they end.
  it('gives each threshold the range the validator allows', () => {
    for (const key of ['review-now', 'needs-info'] as const) {
      assert.match(rowFor(rows, `thresholds.${key}`)[2] ?? '', /^0 to 100\b/, `range of thresholds.${key}`);
      // review-now must stay above needs-info, so each end is tried with the other threshold out of the way.
      const other = key === 'review-now' ? { 'needs-info': 0 } : { 'review-now': 100 };
      assert.ok(accepts({ thresholds: { ...other, [key]: key === 'review-now' ? 100 : 0 } }), `thresholds.${key} at its end`);
      assert.ok(!accepts({ thresholds: { ...other, [key]: key === 'review-now' ? 101 : -1 } }), `thresholds.${key} past its end`);
    }
    assert.ok(accepts({ thresholds: { 'review-now': 1, 'needs-info': 0 } }), 'needs-info at 0');
    assert.ok(!accepts({ thresholds: { 'review-now': 100, 'needs-info': 101 } }), 'needs-info over 100');
  });

  it('gives external.associations the list length the validator allows', () => {
    const all = ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE'];
    const range = rowFor(rows, 'external.associations')[2] ?? '';
    assert.match(range, new RegExp(`^A list of 1 to ${all.length} of ${all.map(code).join(', ')};`));
    assert.ok(!accepts({ external: { associations: [] } }), 'an empty list');
    assert.ok(accepts({ external: { associations: all } }), 'every association');
    assert.ok(!accepts({ external: { associations: [...all, 'NONE'] } }), 'one entry too many');
  });

  it('has an example that parses and validates', () => {
    const example = /```yaml\n([\s\S]*?)```/.exec(policy)?.[1];
    assert.ok(example, 'no yaml example');
    const yaml = parseYaml(example);
    assert.ok(yaml.ok, 'the example is not valid YAML');
    const parsed = parsePolicy(yaml.value);
    assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.errors));
  });
});

describe('docs/scoring.md', () => {
  it('documents every weight with its default', () => {
    const rows = rowsOf(scoring, 'Weight');
    for (const name of weightNames) assert.equal(rowFor(rows, `weights.${name}`)[1], signed(DEFAULT_POLICY.weights[name]), `default of weights.${name}`);
    const known = new Set(weightNames.map((name) => code(`weights.${name}`)));
    for (const row of rows) assert.ok(known.has(row[0] ?? ''), `${row[0]} is not a weight`);
  });

  it('documents every check and whether it is on by default', () => {
    const rows = rowsOf(scoring, 'Check');
    for (const name of CHECK_NAMES) assert.equal(rowFor(rows, name)[1], DEFAULT_POLICY.checks[name] ? 'yes' : 'no', `default of ${name}`);
    const known = new Set(CHECK_NAMES.map(code));
    for (const row of rows) assert.ok(known.has(row[0] ?? ''), `${row[0]} is not a check`);
  });

  it('states the base score and the default thresholds', () => {
    const t = DEFAULT_POLICY.thresholds;
    assert.ok(scoring.includes(`starts at ${BASE_SCORE}.`), 'base score');
    const rows = rowsOf(scoring, 'Priority');
    assert.equal(rowFor(rows, 'review-now')[1], `${t['review-now']} or more`);
    assert.equal(rowFor(rows, 'needs-info')[1], `${t['needs-info']} to ${t['review-now'] - 1}`);
    assert.equal(rowFor(rows, 'low-evidence')[1], `below ${t['needs-info']}`);
  });

  it('states the limits the checks use', () => {
    const { maxReviewableLines, maxFiles } = DEFAULT_SCOPE_OPTIONS;
    const scope = rowFor(rowsOf(scoring, 'Check'), 'scope')[3] ?? '';
    assert.ok(scope.includes(`over ${maxReviewableLines.toLocaleString('en-US')} reviewable lines`), 'large-diff line limit');
    assert.ok(scope.includes(`or ${maxFiles} files`), 'large-diff file limit');
    assert.ok(rowFor(rowsOf(scoring, 'Check'), 'match')[3]?.includes(`at most ${MAX_ISSUES_FETCHED} are fetched`), 'issues fetched');
  });

  it('works the example out as scoreChecks does', () => {
    const t = DEFAULT_POLICY.thresholds;
    const checks = signalChecks({
      linkedIssues: [{ owner: 'o', repo: 'r', number: 1, strength: 'closing' }],
      issueMatch: 0.6,
      tests: { added: [{ path: 'test/a.test.ts', change: 'added' }], modified: [], deleted: [], newlySkipped: [], assertionsWeakened: [] },
      ci: 'passing',
      churn: [{ kind: 'lockfile-without-manifest', message: 'lockfile changed without its manifest', evidence: [] }],
    }).filter((c) => c.points !== 0);
    const score = scoreChecks(checks);
    const rows = rowsOf(scoring, 'Line');
    const expected = [
      `base|${BASE_SCORE}`,
      ...score.breakdown.map((line) => `${code(line.id)}|${signed(line.points)}`),
      `**score**|**${score.score}**, so ${code(score.priority)}`,
    ];
    assert.deepEqual(rows.map((r) => r.join('|')), expected);
    const w = DEFAULT_POLICY.weights;
    const intro =
      `A PR that closes its issue (${signed(w.linkedIssue)}), matches it at 60% (${signed(w.issueMatch * 0.6)}), adds a test (${signed(w.testsAdded)})` +
      ` and passes CI (${signed(w.ciPassing)}),\nbut also changes a lockfile without its manifest (${signed(w.unrelatedChurn)}):`;
    assert.ok(scoring.includes(intro), 'the points in the example text');
    assert.ok(scoring.includes(`So a 60% match gives ${signed(w.issueMatch * 0.6)}.`), 'the 60% match in the weights table');
    const without = scoreChecks(checks.filter((c) => c.id !== 'scope.churn'));
    assert.ok(
      scoring.includes(`would add the ${-w.unrelatedChurn} points back, for ${without.score} and ${code(without.priority)}; the\ncard's tips say so.`),
      'the churn points and the score without churn',
    );
    // The example shows what churn costs: a PR that would be review-now without it is not.
    assert.ok(score.score < t['review-now'], 'the example is below review-now');
    assert.ok(without.score >= t['review-now'], 'the example is review-now without churn');
  });

  it('states the fairness rule', () => {
    assert.ok(headingAnchors(scoring).has('fairness-ai-authorship-is-never-scored'));
  });
});

// The link check CI runs (through `npm run check`): README.md and every page under docs/.
describe('links in README.md and docs/', () => {
  const pages = markdownPages(root);

  it('covers the README and every docs page', () => {
    for (const page of ['README.md', 'docs/scoring.md', 'docs/policy.md', 'docs/quick-start.md', 'docs/faq.md', 'docs/github-action.md', 'docs/PLAN.md']) {
      assert.ok(pages.includes(page), `${page} is not checked`);
    }
  });

  for (const page of pages) {
    it(`${page} has no broken relative links or anchors`, () => {
      assert.deepEqual(brokenLinks(new URL(page, root)), []);
    });
  }

  it('labels as Planned only tasks that are not done', () => {
    const tasks = read('docs/TASKS.md');
    for (const page of pages.filter((p) => p !== 'docs/TASKS.md')) {
      for (const [, id] of read(page).matchAll(/Planned \((PR-[0-9]+[a-z]?)\)/g)) {
        const status = new RegExp(`^### ${id} [^\\n]*\\n- Status: (\\S+)`, 'm').exec(tasks)?.[1];
        assert.ok(status !== undefined, `${page}: ${id} is not in docs/TASKS.md`);
        assert.notEqual(status, 'done', `${page}: ${id} is done but still labelled Planned`);
      }
    }
  });
});

describe('docs/quick-start.md', () => {
  const quickStart = read('docs/quick-start.md');

  it('shows the same workflow as the Action guide', () => {
    const workflow = firstCodeBlock(read('docs/github-action.md'), 'yaml');
    assert.ok(workflow !== undefined && workflow.includes('uses: GaganBhayana/proof@main'));
    assert.equal(firstCodeBlock(quickStart, 'yaml'), workflow);
  });

  it('names the default labels and the triaged associations', () => {
    for (const label of Object.values(DEFAULT_POLICY.labels)) assert.ok(quickStart.includes(code(label)), label);
    for (const association of DEFAULT_POLICY.external.associations) assert.ok(quickStart.includes(code(association)), association);
  });

  it('has a .proof.yml example the policy accepts', () => {
    const blocks = [...quickStart.matchAll(/```yaml\n(# \.proof\.yml\n[\s\S]*?)```/g)].map((m) => m[1] ?? '');
    assert.equal(blocks.length, 1);
    const parsed = parseYaml(blocks[0] ?? '');
    assert.ok(parsed.ok && accepts(parsed.value));
  });

  it('states the starting score, the bot default and an Action input that exist', () => {
    assert.ok(quickStart.includes(`The score starts at ${BASE_SCORE} `), 'starting score');
    assert.equal(DEFAULT_POLICY.external.includeBots, false);
    assert.ok(quickStart.includes(code('external.includeBots')), 'bots skipped by default');
    const action = parseYaml(read('action.yml'));
    assert.ok(action.ok);
    const inputs = (action.value as { inputs?: Record<string, unknown> }).inputs ?? {};
    for (const [, input] of quickStart.matchAll(/`([a-z-]+): false` input/g)) assert.ok(input !== undefined && input in inputs, `${input} is not an input`);
    assert.ok(quickStart.includes('`check-run: false` input'));
  });
});

describe('docs/faq.md', () => {
  const faq = read('docs/faq.md');
  const pct = (fraction: number): string => `${Number((fraction * 100).toFixed(2))}%`;

  it('quotes the launch bar the eval checks', () => {
    assert.ok(faq.includes(`must stay under ${pct(LAUNCH_BAR.maxFirstTimeFalsePositiveRate)}`), 'first-time false positive limit');
    assert.ok(faq.includes(`\`review-now\` precision above ${pct(LAUNCH_BAR.minReviewNowPrecision)}`), 'review-now precision limit');
  });
});

describe('demo repository plan in docs/PLAN.md', () => {
  it('names eval cases that today\'s defaults give the stated priority', () => {
    const plan = read('docs/PLAN.md');
    const section = plan.slice(plan.indexOf('## Demo repository plan'));
    const rows = rowsOf(section, 'Eval case');
    const dataset = parseDataset(read('eval/dataset.jsonl'));
    assert.ok(dataset.ok);
    const cases: readonly EvalCase[] = dataset.cases;
    const priorities = new Set(rows.map((r) => r[1]));
    for (const priority of ['review-now', 'needs-info', 'low-evidence']) assert.ok(priorities.has(code(priority)), `no ${priority} example`);
    for (const [id, priority] of rows) {
      const c = cases.find((x) => code(x.id) === id);
      assert.ok(c, `${id} is not an eval case`);
      assert.equal(code(c.expected), priority, `${id} label`);
      assert.equal(code(triage(c).priority), priority, `${id} as triaged today`);
    }
  });
});

describe('markdown helpers', () => {
  it('finds link targets outside code', () => {
    const md = ['[a](x.md) `[b](y.md)` ![c](img.png "title")', '```', '[d](z.md)', '```', '[e](#anchor) [h](https://example.com)'].join('\n');
    assert.deepEqual(
      markdownLinks(md).map((l) => [l.target, l.line]),
      [['x.md', 1], ['img.png', 1], ['#anchor', 5], ['https://example.com', 5]],
    );
  });

  it('makes GitHub heading anchors, numbering repeats', () => {
    const md = '# `.proof.yml` policy reference\n## Default weights re-tuned (PR-027, 18 Dec 2026)\n## Notes\n## Notes\n```\n# not a heading\n```';
    assert.deepEqual([...headingAnchors(md)], ['proofyml-policy-reference', 'default-weights-re-tuned-pr-027-18-dec-2026', 'notes', 'notes-1']);
  });

  it('splits tables into cells, keeping escaped pipes', () => {
    assert.deepEqual(markdownTables('| A | B |\n| --- | ---: |\n| `x` | a \\| b |\n\n| C |\n| - |'), [
      { header: ['A', 'B'], rows: [['`x`', 'a \\| b']] },
      { header: ['C'], rows: [] },
    ]);
  });

  it('lists the README and every Markdown page under docs/, sorted', () => {
    assert.deepEqual(markdownPages(new URL('test/fixtures/site/', root)), ['README.md', 'docs/b.md', 'docs/guides/a.md']);
  });

  it('finds the first code block with an exact info string', () => {
    const md = ['```yamlx', 'no', '```', '````yaml', 'a: 1', '```', 'b: 2', '````', '```yaml', 'c: 3', '```'].join('\n');
    assert.equal(firstCodeBlock(md, 'yaml'), 'a: 1\n```\nb: 2');
    assert.equal(firstCodeBlock(md, 'sh'), undefined);
    assert.equal(firstCodeBlock('```yaml\nunclosed', 'yaml'), undefined);
  });

  it('reports a missing file, a missing anchor and a malformed anchor escape', () => {
    const problems = brokenLinks(new URL('test/fixtures/docs/links.md', root));
    assert.deepEqual(problems, [
      'line 4: missing.md does not exist',
      'line 5: links.md#nowhere has no such heading',
      'line 6: links.md#50% has a malformed % escape in its anchor',
    ]);
  });
});
