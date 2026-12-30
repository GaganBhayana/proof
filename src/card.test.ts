import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CARD_MARKER, MAX_EVIDENCE_PER_CHECK, SCORING_DOC_URL, codeSpan, escapeText, renderCard } from './card.ts';
import { parsePolicy } from './policy.ts';
import { scoreChecks } from './score.ts';
import type { CheckResult } from './types.ts';
import { lowEvidenceCard, needsInfoCard, reviewNowCard } from '../test/fixtures/cards.ts';

const SNAPSHOTS = join(import.meta.dirname, '..', 'test', 'fixtures', 'cards');

/** Compares with `test/fixtures/cards/<name>.md`; run with `UPDATE_SNAPSHOTS=1` to rewrite it. */
function matchesSnapshot(name: string, actual: string): void {
  const file = join(SNAPSHOTS, `${name}.md`);
  if (process.env['UPDATE_SNAPSHOTS'] === '1') writeFileSync(file, actual);
  assert.equal(actual, readFileSync(file, 'utf8'));
}

/** Drops inline code spans (a run of n backticks up to the next run of exactly n). */
function withoutCodeSpans(markdown: string): string {
  return markdown.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, '');
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('renderCard snapshots', () => {
  const cases = [
    ['review-now', reviewNowCard],
    ['needs-info', needsInfoCard],
    ['low-evidence', lowEvidenceCard],
  ] as const;
  for (const [priority, input] of cases) {
    it(`renders a ${priority} card`, () => {
      assert.equal(input.score.priority, priority);
      matchesSnapshot(priority, renderCard(input));
    });
  }
});

describe('scoring link', () => {
  it('points at docs/scoring.md in this repository, which exists', () => {
    const prefix = 'https://github.com/GaganBhayana/proof/blob/main/';
    assert.ok(SCORING_DOC_URL.startsWith(prefix), SCORING_DOC_URL);
    const path = SCORING_DOC_URL.slice(prefix.length);
    assert.equal(path, 'docs/scoring.md');
    assert.ok(existsSync(join(import.meta.dirname, '..', path)), `${path} is missing`);
  });

  it('is the footer link of every card', () => {
    assert.ok(renderCard(reviewNowCard).includes(`[How the score works](${SCORING_DOC_URL})</sub>\n`));
  });
});

describe('renderCard', () => {
  it('starts with the marker and has it exactly once, even when PR text contains it', () => {
    const card = renderCard(lowEvidenceCard);
    assert.ok(card.startsWith(`${CARD_MARKER}\n`));
    assert.equal(count(card, CARD_MARKER), 1);
    assert.equal(count(card, '<!--'), 1);
  });

  it('escapes PR content so it adds no HTML, links, images, mentions or references', () => {
    const card = renderCard(lowEvidenceCard);
    assert.equal(count(card, '<details>'), 1);
    assert.equal(count(card, '</details>'), 1);
    // Code spans show their content literally, so only text outside them can render as Markdown.
    const prose = withoutCodeSpans(card).replaceAll('&#8203;', '\u200b');
    assert.ok(!prose.includes('<img'));
    assert.ok(!/@(admin|maintainer)/.test(prose), 'mentions are broken');
    assert.ok(!/#\d/.test(prose), 'issue references are broken');
    assert.equal(count(prose, ']('), 1, 'no Markdown links or images besides our own footer link');
    assert.ok(!prose.includes('!['));
    assert.ok(!/https?:\/\/(?!github\.com\/GaganBhayana\/proof\/)/.test(prose), 'only our own link is a URL');
    assert.ok(!prose.includes('www.evil'));
    assert.ok(!/(^|[^\\])\$x/.test(prose), 'math delimiters are escaped');
    assert.ok(!card.includes('\n## Approved'), 'newlines in PR text cannot start a heading');
    assert.ok(card.includes('`fix stuff ## Approved by @admin | merge now'), 'quotes keep their text inside a code span');
  });

  it('keeps every table row to the same number of cells', () => {
    const card = renderCard(lowEvidenceCard);
    const rows = card.split('\n').filter((l) => l.startsWith('| '));
    for (const row of rows) assert.equal(row.replace(/\\\|/g, '').split('|').length, 5, row);
  });

  it(`lists at most ${MAX_EVIDENCE_PER_CHECK} evidence entries per check and counts the rest`, () => {
    const card = renderCard(lowEvidenceCard);
    assert.equal(count(card, 'dist/chunk-'), MAX_EVIDENCE_PER_CHECK);
    assert.ok(card.includes('  - and 2 more'));
  });

  it('notes a clamped score', () => {
    assert.ok(renderCard(lowEvidenceCard).includes('| **score** | **0** | raw −15, kept within 0–100 |'));
    assert.ok(renderCard(reviewNowCard).includes('| **score** | **92** |  |'));
  });

  it('orders tips by the points they would add, rule tips last', () => {
    const card = renderCard(lowEvidenceCard);
    const tips = card.slice(card.indexOf('#### What would raise this score')).split('\n').filter((l) => l.startsWith('- '));
    assert.match(tips[0] ?? '', /^- Restore the deleted or skipped tests.*\(up to \+30\)$/);
    assert.match(tips[1] ?? '', /^- Fix the failing CI checks.*\(up to \+20\)$/);
    assert.match(tips.at(-1) ?? '', /^- Follow the project rule: Source changed without tests\.$/);
  });

  it('says there is nothing to add when no check lost points', () => {
    const checks: CheckResult[] = [{ id: 'ci', passed: true, points: 10, message: 'CI is passing', evidence: [] }];
    const card = renderCard({ score: scoreChecks(checks), checks });
    assert.ok(card.includes('Nothing to add: this PR has the evidence PRoof looks for.'));
  });

  it('sizes tips from the policy weights', () => {
    const parsed = parsePolicy({ weights: { linkedIssue: 25 } });
    assert.ok(parsed.ok);
    const checks: CheckResult[] = [{ id: 'linked-issue', passed: false, points: 0, message: 'No linked issue', evidence: [] }];
    const card = renderCard({ score: scoreChecks(checks, parsed.policy), checks, policy: parsed.policy });
    assert.ok(card.includes('`Fixes #123`. (up to +25)'));
  });

  it('leaves out checks that the score left out (disabled by policy)', () => {
    const parsed = parsePolicy({ checks: { ci: false } });
    assert.ok(parsed.ok);
    const checks: CheckResult[] = [
      { id: 'ci', passed: false, points: -10, message: 'CI is failing', evidence: [] },
      { id: 'tests.added', passed: true, points: 10, message: 'Adds tests', evidence: [] },
    ];
    const card = renderCard({ score: scoreChecks(checks, parsed.policy), checks, policy: parsed.policy });
    assert.ok(!card.includes('CI is failing'));
    assert.ok(!card.includes('Fix the failing CI'));
    assert.ok(card.includes('Check details (1)'));
  });

  it('omits the details block when there are no checks', () => {
    const card = renderCard({ score: scoreChecks([]), checks: [] });
    assert.ok(!card.includes('<details>'));
    assert.ok(card.includes('Needs info'));
  });

  it('shows the head commit only when it is a hex SHA', () => {
    assert.ok(renderCard({ ...reviewNowCard, headSha: 'ABCDEF1234' }).includes('Checked commit `abcdef1`.'));
    assert.ok(!renderCard({ ...reviewNowCard, headSha: 'main`<b>' }).includes('Checked commit'));
  });

  it('skips the match tip when no issue is linked, and keeps it when a linked issue does not match', () => {
    const tipLine = 'Explain in the description how the change addresses the linked issue';
    assert.ok(!renderCard(lowEvidenceCard).includes(tipLine));
    assert.ok(renderCard(needsInfoCard).includes(tipLine));
  });

  it('leaves out tips whose weight is 0 in the policy', () => {
    const parsed = parsePolicy({ weights: { linkedIssue: 0, testsAdded: 0 } });
    assert.ok(parsed.ok);
    const checks: CheckResult[] = [
      { id: 'linked-issue', passed: false, points: 0, message: 'No linked issue', evidence: [] },
      { id: 'tests.added', passed: false, points: 0, message: 'No test changes', evidence: [] },
    ];
    const card = renderCard({ score: scoreChecks(checks, parsed.policy), checks, policy: parsed.policy });
    assert.ok(!card.includes('Link the issue'));
    assert.ok(!card.includes('Add or update a test'));
    assert.ok(card.includes('Nothing to add'));
  });

  it('removes bidi controls from paths, quotes and messages', () => {
    const checks: CheckResult[] = [
      {
        id: 'rules.x',
        passed: false,
        points: -5,
        message: 'Rule \u202ebroken\u202c',
        evidence: [{ note: 'n', file: 'src/\u202etxt.exe', quote: 'a\u2066b\u2069c\u200f' }],
      },
    ];
    const card = renderCard({ score: scoreChecks(checks), checks });
    assert.ok(!/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(card));
    assert.ok(card.includes('in `src/txt.exe`: `abc`'));
    assert.ok(card.includes('Rule broken'));
  });

  it('ignores evidence line numbers that are not positive integers', () => {
    const checks: CheckResult[] = [
      { id: 'tests.added', passed: false, points: 0, message: 'No test changes', evidence: [{ note: 'n', file: 'a.ts', line: -1 }, { note: 'm', file: 'b.ts', line: 1.5 }] },
    ];
    const card = renderCard({ score: scoreChecks(checks), checks });
    assert.ok(card.includes('  - n in `a.ts`\n'));
    assert.ok(card.includes('  - m in `b.ts`\n'));
  });
});

describe('escapeText', () => {
  it('flattens control characters and whitespace runs', () => {
    assert.equal(escapeText('a\r\n\tb\u2028c\u0000 d  '), 'a b c d');
  });

  it('entity-escapes HTML and backslash-escapes Markdown punctuation', () => {
    assert.equal(escapeText('<b>&</b>'), '&lt;b&gt;&amp;&lt;/b&gt;');
    assert.equal(escapeText('*a* _b_ [c](d) ![e] `f` | ~g~ $h$ \\'), '\\*a\\* \\_b\\_ \\[c\\]\\(d\\) \\!\\[e\\] \\`f\\` \\| \\~g\\~ \\$h\\$ \\\\');
  });

  it('breaks mentions, references and auto-links with a zero-width space', () => {
    assert.equal(escapeText('@octocat #12'), '@&#8203;octocat #&#8203;12');
    assert.equal(escapeText('https://x.example WWW.y.example'), 'https:&#8203;//x.example WWW&#8203;.y.example');
    assert.equal(escapeText('GH-12 gh-3 GH-x pGH-4'), 'GH&#8203;-12 gh&#8203;-3 GH-x pGH-4');
  });

  it('cuts long text by characters, not UTF-16 units', () => {
    assert.equal(escapeText('😀'.repeat(10), 4), '😀😀😀…');
    assert.equal(escapeText('abcd', 4), 'abcd');
  });
});

describe('codeSpan', () => {
  it('uses a fence longer than any backtick run inside', () => {
    assert.equal(codeSpan('a `b` c'), '``a `b` c``');
    assert.equal(codeSpan('x ``` y'), '````x ``` y````');
  });

  it('pads text that starts or ends with a backtick', () => {
    assert.equal(codeSpan('`a'), '`` `a ``');
  });

  it('breaks HTML comment openers so a quote cannot carry the marker', () => {
    assert.ok(!codeSpan(CARD_MARKER).includes('<!--'));
  });

  it('shows empty text as (empty)', () => {
    assert.equal(codeSpan(' \n '), '(empty)');
  });
});

describe('renderCard notes', () => {
  const info: CheckResult = {
    id: 'provenance',
    passed: true,
    points: 0,
    informational: true,
    message: 'Commit trailers name a coding agent: Claude Code. Shown for context; it does not change the score.',
    evidence: [{ note: 'Claude Code named in 2 of 3 commits' }],
  };
  const scored: CheckResult[] = [{ id: 'ci', passed: true, points: 10, message: 'CI is passing', evidence: [] }];

  it('shows informational checks under Notes, outside the breakdown, details and tips', () => {
    const card = renderCard({ score: scoreChecks([...scored, info]), checks: [...scored, info] });
    assert.match(card, /#### Notes\n\n- ℹ️ \*\*provenance\*\*: Commit trailers name a coding agent: Claude Code\. Shown for context; it does not change the score\.\n {2}- Claude Code named in 2 of 3 commits/);
    assert.equal(count(card, 'provenance'), 1, 'not in the breakdown table or the check details');
    assert.ok(card.indexOf('#### Notes') < card.indexOf('#### What would raise this score'));
    assert.ok(!/Address:/.test(card));
  });

  it('renders the same card as before when there is nothing to note', () => {
    assert.equal(renderCard({ score: scoreChecks(scored), checks: scored }).includes('#### Notes'), false);
  });

  it('leaves out notes from checks the policy turns off and escapes note text', () => {
    const parsed = parsePolicy({ checks: { provenance: false } });
    assert.ok(parsed.ok);
    assert.ok(!renderCard({ score: scoreChecks(scored), checks: [...scored, info], policy: parsed.policy }).includes('#### Notes'));
    const hostile: CheckResult = { ...info, message: '@admin see #12 <img src=x>' };
    const card = renderCard({ score: scoreChecks(scored), checks: [hostile] });
    assert.ok(!card.includes('<img'));
    assert.ok(!/@admin|#12/.test(card));
  });
});
