import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  extractContributingRules,
  MAX_EVIDENCE,
  MAX_QUOTE_LENGTH,
  type ContributingRule,
  type RuleKind,
  type TemplateSectionRule,
  type TextRule,
} from './contributing.ts';

const fixture = (name: string): string =>
  readFileSync(new URL(`../../test/fixtures/contributing/${name}`, import.meta.url), 'utf8');

const fromContributing = (text: string): ContributingRule[] =>
  extractContributingRules({ contributing: { path: 'CONTRIBUTING.md', text } });

/** `kind@line` for each rule, using the first evidence line. */
const summary = (rules: readonly ContributingRule[]): string[] =>
  rules.map((rule) => `${rule.kind}@${rule.evidence[0]?.line}`);

const kinds = (rules: readonly ContributingRule[]): RuleKind[] =>
  rules.flatMap((rule) => (rule.kind === 'template-section' || rule.kind === 'ignore-file' ? [] : [rule.kind]));

const fixtureCases: ReadonlyArray<[string, string[]]> = [
  ['node-library.md', ['issue-required@7', 'tests-required@16', 'changelog-entry@26']],
  ['python-dco.md', ['tests-required@16', 'dco-signoff@4']],
  ['go-service.md', ['single-topic@10']],
  ['docs-site.md', []],
  ['rust-crate.md', ['issue-required@5', 'tests-required@10', 'changelog-entry@15', 'single-topic@6']],
];

for (const [name, expected] of fixtureCases) {
  test(`fixture ${name}`, () => {
    assert.deepEqual(summary(fromContributing(fixture(name))), expected);
  });
}

test('evidence carries the file, line and quoted sentence', () => {
  const [rule] = fromContributing(fixture('node-library.md'));
  assert.deepEqual(rule?.evidence, [
    {
      note: 'CONTRIBUTING.md line 7 states the issue-required rule',
      file: 'CONTRIBUTING.md',
      line: 7,
      quote: 'Every pull request must be linked to an open issue.',
    },
  ]);
});

test('python fixture: negated tests and changelog sentences do not count', () => {
  const rules = fromContributing(fixture('python-dco.md'));
  assert.equal(rules.find((r) => r.kind === 'tests-required')?.evidence.length, 1);
  assert.ok(!kinds(rules).includes('changelog-entry'));
  assert.deepEqual(
    rules.find((r) => r.kind === 'dco-signoff')?.evidence.map((e) => e.line),
    [4, 10, 10],
  );
});

test('PR template: checklist items imply rules and comments count', () => {
  const rules = extractContributingRules({
    prTemplate: { path: '.github/pull_request_template.md', text: fixture('pull_request_template.md') },
  });
  assert.deepEqual(summary(rules), [
    'issue-required@7',
    'tests-required@16',
    'dco-signoff@18',
    'changelog-entry@17',
    'template-section@1',
    'template-section@5',
    'template-section@10',
    'template-section@14',
  ]);
  assert.equal(rules[0]?.evidence[0]?.quote, 'Please link the issue this PR fixes, e.g. "Fixes #123".');
});

test('PR template sections keep their placeholder text and skip optional ones', () => {
  const sections = extractContributingRules({
    prTemplate: { path: 'PULL_REQUEST_TEMPLATE.md', text: fixture('pull_request_template.md') },
  }).filter((rule): rule is TemplateSectionRule => rule.kind === 'template-section');
  assert.deepEqual(
    sections.map((s) => [s.section, s.placeholder]),
    [
      ['Description', '<!-- What does this PR do and why? -->'],
      ['Related issue', '<!-- Please link the issue this PR fixes, e.g. "Fixes #123". -->\nFixes #'],
      ['How was this tested?', ''],
      [
        'Checklist',
        '- [ ] I have added tests for my change\n- [ ] I have added an entry to CHANGELOG.md\n- [ ] My commits are signed off (`git commit -s`)',
      ],
    ],
  );
});

test('a template without headings or rules gives nothing', () => {
  assert.deepEqual(extractContributingRules({ prTemplate: { path: 't.md', text: fixture('plain_template.md') } }), []);
});

test('no sources gives no rules', () => {
  assert.deepEqual(extractContributingRules({}), []);
});

test('CONTRIBUTING rules come before template rules of the same kind', () => {
  const rules = extractContributingRules({
    contributing: { path: 'CONTRIBUTING.md', text: 'All new code must include tests.' },
    prTemplate: { path: 'template.md', text: '- [ ] I added tests for this' },
  });
  assert.deepEqual(
    rules.map((r) => r.evidence.map((e) => `${e.file}:${e.line}`)),
    [['CONTRIBUTING.md:1', 'template.md:1']],
  );
});

const sentenceCases: ReadonlyArray<[string, RuleKind[]]> = [
  ['Please open an issue before you start work on a large change.', ['issue-required']],
  ['PRs must reference the issue they fix.', ['issue-required']],
  ['If you find a bug, please open an issue.', []],
  ['Security issues should be reported privately, not in a pull request.', []],
  ['You do not need to link an issue for typo fixes.', []],
  ['Make sure all tests pass before you push.', []],
  ['Please add unit tests for new features.', ['tests-required']],
  ['Tests are required for every pull request.', ['tests-required']],
  ['Tests are not required for every pull request.', []],
  ['Every change should be covered by tests.', ['tests-required']],
  ['Tests are optional for docs changes.', []],
  ['We require a DCO sign-off on every commit.', ['dco-signoff']],
  ['Please sign off your commits.', ['dco-signoff']],
  ['Changes need sign-off from two maintainers.', []],
  ['Update the changelog with your change.', ['changelog-entry']],
  ['Add a news fragment in newsfragments/ for user-facing changes.', ['changelog-entry']],
  ['Maintainers will update the changelog.', []],
  ['These changes are reviewed weekly.', []],
  ['Keep pull requests small and focused.', ['single-topic']],
  ['Please do one thing per pull request.', ['single-topic']],
  ['Avoid unrelated changes in your PR.', ['single-topic']],
  // "don't require" waives a rule even though it contains "require"
  ["We don't require tests for documentation changes.", []],
  ['We do not require a DCO sign-off.', []],
  ['Tests aren’t required for docs.', []],
  ['We never require an issue for typo fixes.', []],
  // a verb only pairs with "tests" a few words away
  ['Please write a clear description and make sure the tests pass.', []],
  ['Please update the README and run the linter before you push the tests.', []],
  ['Please add unit and integration tests for new features.', ['tests-required']],
  ['New code must be accompanied by appropriate unit tests.', ['tests-required']],
  ['Releases need sign-off from two maintainers, who then tag the release commit.', []],
  // negation and the security exclusion apply per clause
  ["You don't need to open an issue for typo fixes, but all other PRs must reference an issue.", ['issue-required']],
  ['Please add tests for new code; benchmarks are optional.', ['tests-required']],
  ['Every pull request must reference an issue, except security fixes.', ['issue-required']],
  ['Tests are welcome but optional.', []],
];

for (const [sentence, expected] of sentenceCases) {
  test(`sentence: ${sentence}`, () => {
    assert.deepEqual(kinds(fromContributing(sentence)), expected);
  });
}

test('a sentence wrapped over lines is matched and points at its first line', () => {
  const text = 'Intro line.\n\nAll pull requests\nmust include\ntests for new code.';
  assert.deepEqual(summary(fromContributing(text)), ['tests-required@3']);
});

test('fenced code and HTML comments in CONTRIBUTING.md are ignored', () => {
  const text = ['```', 'You must sign off every commit.', '```', '<!-- Please add tests', 'for everything. -->'].join('\n');
  assert.deepEqual(fromContributing(text), []);
});

test('CRLF line endings keep line numbers', () => {
  assert.deepEqual(summary(fromContributing('# Title\r\n\r\nPlease update the CHANGELOG.\r\n')), ['changelog-entry@3']);
});

test('evidence is capped per rule and long quotes are cut', () => {
  const many = Array.from({ length: 6 }, (_, i) => `Rule ${i}: you must sign off commits.`).join('\n\n');
  assert.equal(fromContributing(many)[0]?.evidence.length, MAX_EVIDENCE);
  const long = `Please add tests ${'for this very long reason '.repeat(20)}.`;
  const quote = fromContributing(long)[0]?.evidence[0]?.quote ?? '';
  assert.equal(quote.length, MAX_QUOTE_LENGTH + 1);
  assert.ok(quote.endsWith('…'));
});

test('a cut quote does not split a surrogate pair', () => {
  const text = `Please add tests ${'x'.repeat(MAX_QUOTE_LENGTH - 18)}😀😀 more.`;
  const quote = fromContributing(text)[0]?.evidence[0]?.quote ?? '';
  assert.ok(!/[\uD800-\uDBFF]…$/.test(quote));
});

test('hostile input stays fast', () => {
  const start = performance.now();
  fromContributing(`add ${'add '.repeat(100_000)} tests`);
  fromContributing('#'.repeat(300_000));
  fromContributing('- [ ] '.repeat(50_000));
  assert.ok(performance.now() - start < 2_000, 'took too long');
});

test('a clause-level match quotes the whole sentence', () => {
  const sentence = 'Benchmarks are optional, but please add tests for new code.';
  assert.equal(fromContributing(sentence)[0]?.evidence[0]?.quote, sentence);
});

test('template headings inside HTML comments or fenced code are not sections', () => {
  const text = ['## Summary', '', '<!--', '## Hidden', '-->', '```', '## Code', '```', '', '## Testing'].join('\n');
  const sections = extractContributingRules({ prTemplate: { path: 't.md', text } });
  assert.deepEqual(
    sections.map((rule) => (rule.kind === 'template-section' ? `${rule.section}@${rule.evidence[0]?.line}` : rule.kind)),
    ['Summary@1', 'Testing@10'],
  );
  const summarySection = sections[0];
  assert.equal(summarySection?.kind === 'template-section' ? summarySection.placeholder : undefined, '<!--\n## Hidden\n-->\n```\n## Code\n```');
});

/** `kind:exempt` for each text rule, e.g. `issue-required:typo`, or the kind alone when nothing is exempt. */
const exemptSummary = (rules: readonly ContributingRule[]): string[] =>
  rules.flatMap((rule) => (rule.kind === 'template-section' || rule.kind === 'ignore-file' ? [] : [rule.exempt ? `${rule.kind}:${rule.exempt.join('+')}` : rule.kind]));

const QUICKPARSE = [
  '# Contributing to quickparse',
  '',
  '## Before you start',
  '',
  'Every pull request must be linked to an open issue. If there is no issue yet,',
  'open one first so we can agree on the approach.',
  '',
  'Small typo fixes are welcome without an issue.',
  '',
  '## Making changes',
  '',
  '1. Fork the repository and create a branch from `main`.',
  '2. Make your change. New features and bug fixes must include tests.',
].join('\n');

test('exemption: the eval set quickparse wording exempts typo fixes from the issue rule only', () => {
  const rules = fromContributing(QUICKPARSE);
  assert.deepEqual(exemptSummary(rules), ['issue-required:typo', 'tests-required']);
  const issue = rules[0];
  assert.ok(issue && issue.kind === 'issue-required');
  assert.deepEqual(issue.exemptEvidence, [
    {
      note: 'CONTRIBUTING.md line 8 exempts typo fixes from the issue-required rule',
      file: 'CONTRIBUTING.md',
      line: 8,
      quote: 'Small typo fixes are welcome without an issue.',
    },
  ]);
});

test('exemption: the eval set gridctl wording states the rule and the exemption in one sentence', () => {
  const text = '# Contributing to gridctl\n\nPlease open an issue before sending a pull request for anything larger than a typo.\n\nEvery change to Go code must come with tests (`go test ./...`).\n';
  const rules = fromContributing(text);
  assert.deepEqual(exemptSummary(rules), ['issue-required:typo', 'tests-required']);
  const issue = rules[0];
  assert.ok(issue && issue.kind === 'issue-required');
  assert.deepEqual(issue.exemptEvidence?.map((e) => e.line), [3]);
});

const exemptionCases: ReadonlyArray<[string, string, string[]]> = [
  ['"don\'t need"', 'Every pull request must link an issue. Typo fixes don\'t need an issue.', ['issue-required:typo']],
  ['"except"', 'Except for typo fixes, every pull request must be linked to an issue.', ['issue-required:typo']],
  ['"unless"', 'Pull requests must reference an issue unless they only fix typos.', ['issue-required:typo']],
  ['"exempt"', 'Every pull request must link an issue. Spelling fixes are exempt from the issue requirement.', ['issue-required:typo']],
  ['"does not apply"', 'Every pull request must link an issue. This issue rule does not apply to typo fixes.', ['issue-required:typo']],
  ['docs and tests', 'All changes must include tests. Documentation changes do not require tests.', ['tests-required:docs']],
  ['docs-only and changelog', 'Please add an entry to `CHANGELOG.md` for every change. Docs-only PRs need no changelog entry.', ['changelog-entry:docs']],
  ['both kinds at once', 'Every pull request must link an issue. Typo fixes and documentation changes do not need an issue.', ['issue-required:typo+docs']],
];
for (const [name, text, expected] of exemptionCases) {
  test(`exemption: ${name}`, () => assert.deepEqual(exemptSummary(fromContributing(text)), expected));
}

const keptCases: ReadonlyArray<[string, string, string[]]> = [
  ['"even typo fixes"', 'Every pull request must link an issue. Even typo fixes need an issue.', ['issue-required']],
  ['"applies to typo fixes too"', 'Every pull request must link an issue. This applies to typo fixes too.', ['issue-required']],
  ['"including typo fixes" in the rule', 'Every pull request, including typo fixes, must be linked to an issue.', ['issue-required']],
  ['"do not accept … without"', 'Every pull request must link an issue. We do not accept typo fixes without an issue.', ['issue-required']],
  ['"don\'t open … without"', 'Every pull request must link an issue. Don\'t open PRs for typos without an issue.', ['issue-required']],
  ['"will be closed"', 'Every pull request must link an issue. Typo fixes without an issue will be closed.', ['issue-required']],
  ['an exemption cancelled by a nearby "even"', 'Every pull request must link an issue. Typo fixes are welcome without an issue. Even typo fixes in the API docs need an issue, though.', ['issue-required']],
  ['"without an issue will not be merged"', 'Every pull request must link an issue. Typo fixes without an issue will not be merged.', ['issue-required']],
  ['"without … won\'t be accepted"', "Every pull request must link an issue. Typo fixes without a linked issue won't be accepted.", ['issue-required']],
  ['"without an issue are not welcome"', 'Every pull request must link an issue. Typo fixes without an issue are not welcome.', ['issue-required']],
  ['"will be ignored"', 'Every pull request must link an issue. Typo fixes without an issue will be ignored.', ['issue-required']],
  ['"without exception"', 'Every pull request must link an issue. Typo fixes need an issue, without exception.', ['issue-required']],
  ['"unless" excepting something else', 'Every pull request must link an issue. Typo fixes need an issue unless a maintainer says otherwise.', ['issue-required']],
  ['"except" excepting something else', 'Every pull request must link an issue. Typo fixes need an issue except in the API reference.', ['issue-required']],
  ['unknown wording', 'Every pull request must link an issue. We love typo fixes!', ['issue-required']],
  ['an exemption for something else', 'Every pull request must link an issue. Typo fixes are welcome without tests.', ['issue-required']],
  ['a typo exemption naming no subject', 'Every pull request must include tests. Typo fixes are welcome without an issue.', ['tests-required']],
  ['sign-off, which is never exempt', 'All commits must be signed off (`git commit -s`). Typo fixes do not need a sign-off.', ['dco-signoff']],
  ['an exemption in another section', '## Issues\n\nEvery pull request must link an issue.\n\n## Small fixes\n\nTypo fixes are welcome without an issue.', ['issue-required']],
  [
    'an exemption more than three sentences away',
    'Every pull request must link an issue. Search first. Then ask. Then wait for a reply. Typo fixes are welcome without an issue.',
    ['issue-required'],
  ],
];
for (const [name, text, expected] of keptCases) {
  test(`no exemption: ${name}`, () => assert.deepEqual(exemptSummary(fromContributing(text)), expected));
}

test('no exemption from a CONTRIBUTING sentence for a rule only the PR template states', () => {
  const rules = extractContributingRules({
    contributing: { path: 'CONTRIBUTING.md', text: 'Typo fixes are welcome without an issue.' },
    prTemplate: { path: '.github/pull_request_template.md', text: '- [ ] I linked the issue this PR fixes' },
  });
  assert.deepEqual(exemptSummary(rules), ['issue-required']);
});

test('an exemption three sentences away still counts', () => {
  const text = 'Every pull request must link an issue. Search first. Then ask. Typo fixes are welcome without an issue.';
  assert.deepEqual(exemptSummary(fromContributing(text)), ['issue-required:typo']);
});

test('exemption matching stays fast on long hostile sentences', () => {
  const hostile = [
    `Every pull request must link an issue. Typo ${"don't open ".repeat(150)}issue.`,
    `Every pull request must link an issue. Typo issue ${'larger '.repeat(250)}`,
    `Every pull request must link an issue. ${'typo issue not '.repeat(200)}`,
    `Every pull request must link an issue. Typo issue ${'without '.repeat(250)}`,
    `Every pull request must link an issue. Typo issue ${'unless except '.repeat(150)}`,
  ];
  for (const text of hostile) {
    const started = performance.now();
    fromContributing(text.repeat(20));
    assert.ok(performance.now() - started < 200, text.slice(0, 40));
  }
});

describe('no-build-output', () => {
  const build = (sentence: string) =>
    fromContributing(`# Contributing\n\n${sentence}\n`).find((r): r is TextRule => r.kind === 'no-build-output');

  it('finds sentences that forbid committing build output, before or after what they name', () => {
    for (const sentence of [
      'Please do not commit the dist/ folder.',
      "Don't commit build artifacts.",
      'Never commit generated files, CI builds them.',
      'The dist directory must not be committed.',
      'Compiled output should not be checked in.',
      "Build output shouldn't be committed to the repository.",
      'Avoid committing minified bundles.',
    ]) {
      assert.ok(build(sentence), sentence);
    }
  });

  it('ignores sentences that ask for build output or only mention it', () => {
    for (const sentence of [
      'Run npm run build to update dist/ before a release.',
      'Commit the dist/ folder with each release.',
      'There is no need to commit build output.',
      'Do not commit directly to main.',
      'Generated files live in build/.',
    ]) {
      assert.equal(build(sentence), undefined, sentence);
    }
  });

  it('ignores sentences that ask to commit build output in negated wording', () => {
    for (const sentence of [
      "Don't forget to commit the generated files after running make generate.",
      'Do not forget to commit the build output in dist/.',
      'Never forget to include the compiled files in your PR.',
      "Don't hesitate to push the dist/ changes with your fix.",
      'Do not fail to check in generated code.',
      'Never skip committing the build artifacts.',
    ]) {
      assert.equal(build(sentence), undefined, sentence);
    }
  });

  it('needs the forbidding wording and the build output in the same instruction', () => {
    for (const sentence of [
      'Do not commit secrets, and always commit the generated files.',
      'Never push directly to main, and remember that build artifacts are published by CI.',
      "Don't commit node_modules and always include the dist/ changes.",
    ]) {
      assert.equal(build(sentence), undefined, sentence);
    }
    assert.deepEqual(build('Keep commits small, and do not commit the dist/ folder.')?.dirs, ['dist']);
    assert.equal(build('Do not commit secrets, and do not commit generated files.')?.dirs, undefined);
  });

  it('records the directories a sentence names, or none for build output in general', () => {
    assert.deepEqual(build('Please do not commit the dist/ or build/ folders.')?.dirs, ['dist', 'build']);
    assert.deepEqual(build("Don't commit the build directory.")?.dirs, ['build']);
    assert.equal(build('Never commit dist/ or other generated files.')?.dirs, undefined);
  });

  it('is never exempt for typo or docs PRs', () => {
    const rule = build("Don't commit build artifacts. Typo fixes don't need an issue.");
    assert.equal(rule?.exempt, undefined);
  });
});

describe('ignore-file', () => {
  it('adds the root .gitignore as the last rule, naming the file', () => {
    const rules = extractContributingRules({
      contributing: { path: 'CONTRIBUTING.md', text: 'Every pull request must be linked to an issue.\n' },
      gitignore: { path: '.gitignore', text: '# deps\nnode_modules/\ndist/\n' },
    });
    const last = rules.at(-1);
    assert.equal(last?.kind, 'ignore-file');
    assert.deepEqual(last?.evidence, [{ note: '.gitignore lists 2 ignore patterns', file: '.gitignore' }]);
  });

  it('adds nothing for an empty or comment-only .gitignore', () => {
    assert.deepEqual(extractContributingRules({ gitignore: { path: '.gitignore', text: '# nothing\n\n' } }), []);
  });
});
