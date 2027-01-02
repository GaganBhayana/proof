import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CARD_MARKER, renderCard, SCORING_DOC_URL } from '../card.ts';
import { DEFAULT_POLICY, type Policy } from '../policy.ts';
import type { Score } from '../score.ts';
import { makeAuthor, makePr } from '../../test/fixtures/pr.ts';
import {
  autoCloseSkip,
  CHECK_RUN_NAME,
  CLOSE_MARKER,
  closeComment,
  MAX_CHECK_SUMMARY_BYTES,
  planAutoClose,
  planCheckRun,
  planLabels,
  planReportLabels,
  type CheckRunPlan,
  type CloseHistory,
} from './plan.ts';

const CUSTOM: Policy['labels'] = { 'review-now': 'ready', 'needs-info': 'Waiting on author', 'low-evidence': 'triage' };
const score = (priority: Score['priority'], value: number): Score => ({ score: value, priority, raw: value, breakdown: [] });

function plan(result: ReturnType<typeof planCheckRun>): CheckRunPlan {
  if (!result.ok) assert.fail(result.error);
  return result.value;
}

describe('planLabels', () => {
  it('adds the priority label on the first run', () => {
    assert.deepEqual(planLabels([], 'review-now'), { add: ['proof: review-now'], remove: [] });
  });

  it('changes nothing on a re-run with the same priority', () => {
    assert.deepEqual(planLabels(['bug', 'proof: needs-info'], 'needs-info'), { add: [], remove: [] });
  });

  it('swaps the label when the priority changes and keeps labels it does not own', () => {
    assert.deepEqual(planLabels(['bug', 'proof: low-evidence', 'good first issue'], 'review-now'), {
      add: ['proof: review-now'],
      remove: ['proof: low-evidence'],
    });
  });

  it('removes every stale priority label, not just one', () => {
    assert.deepEqual(planLabels(['proof: review-now', 'proof: low-evidence'], 'needs-info'), {
      add: ['proof: needs-info'],
      remove: ['proof: review-now', 'proof: low-evidence'],
    });
  });

  it('compares names without case but removes them as the PR spells them', () => {
    assert.deepEqual(planLabels(['PROOF: Review-Now', 'Proof: Low-Evidence'], 'review-now'), { add: [], remove: ['Proof: Low-Evidence'] });
  });

  it('lists a duplicate stale label once', () => {
    assert.deepEqual(planLabels(['proof: needs-info', 'Proof: needs-info'], 'review-now').remove, ['proof: needs-info']);
  });

  it('uses custom names and cleans up the default ones after a rename', () => {
    assert.deepEqual(planLabels(['proof: review-now', 'Waiting on author', 'triage-later'], 'low-evidence', CUSTOM), {
      add: ['triage'],
      remove: ['proof: review-now', 'Waiting on author'],
    });
  });

  it('keeps a default name the policy now uses for the wanted priority', () => {
    const swapped: Policy['labels'] = { 'review-now': 'proof: needs-info', 'needs-info': 'proof: review-now', 'low-evidence': 'proof: low-evidence' };
    assert.deepEqual(planLabels(['proof: needs-info'], 'review-now', swapped), { add: [], remove: [] });
  });

  it('reads the PR labels, priority and policy from a report', () => {
    const report = { pr: makePr({ labels: ['ready'] }), score: score('needs-info', 55), policy: { ...DEFAULT_POLICY, labels: CUSTOM } };
    assert.deepEqual(planReportLabels(report), { add: ['Waiting on author'], remove: ['ready'] });
  });
});

describe('planCheckRun', () => {
  const s = score('review-now', 82);
  const card = renderCard({ score: s, checks: [], headSha: 'b'.repeat(40) });

  it('builds a neutral, completed check run titled with the card headline', () => {
    const run = plan(planCheckRun({ pr: makePr(), score: s, card }));
    assert.equal(run.name, CHECK_RUN_NAME);
    assert.equal(run.headSha, 'b'.repeat(40));
    assert.equal(run.status, 'completed');
    assert.equal(run.conclusion, 'neutral');
    assert.equal(run.title, 'PRoof · 🟢 Review now · score 82/100');
    assert.ok(card.includes(`### ${run.title}`));
  });

  it('uses the card without its hidden marker as the summary', () => {
    const run = plan(planCheckRun({ pr: makePr(), score: s, card }));
    assert.ok(card.startsWith(CARD_MARKER));
    assert.equal(run.summary, card.slice(CARD_MARKER.length).replace(/^\n+/, ''));
    assert.ok(!run.summary.includes(CARD_MARKER));
  });

  it('accepts SHA-256 heads and lower-cases the SHA', () => {
    assert.equal(plan(planCheckRun({ pr: makePr({ headSha: 'AB'.repeat(32) }), score: s, card })).headSha, 'ab'.repeat(32));
  });

  it('fails for a head SHA that is short, long or not hex', () => {
    for (const headSha of ['', 'b'.repeat(39), 'b'.repeat(41), 'g'.repeat(40), `${'b'.repeat(40)}\n`, 'main']) {
      const result = planCheckRun({ pr: makePr({ headSha }), score: s, card });
      assert.equal(result.ok, false, JSON.stringify(headSha));
    }
  });

  it('cuts an oversized card on a line boundary and says so', () => {
    const line = 'x'.repeat(99);
    const big = `${CARD_MARKER}\n\n${Array.from({ length: 1000 }, (_, i) => `${i} ${line}`).join('\n')}\n`;
    const run = plan(planCheckRun({ pr: makePr(), score: s, card: big }));
    assert.ok(run.summary.length <= MAX_CHECK_SUMMARY_BYTES, String(run.summary.length));
    assert.match(run.summary, /\n\n_The card was cut to fit the check run; the PR comment has all of it\._\n$/);
    const kept = run.summary.split('\n\n_The card')[0]?.split('\n') ?? [];
    assert.ok(kept.length > 600);
    for (const [i, text] of kept.entries()) assert.equal(text, `${i} ${line}`);
  });

  it('closes the check details block before the note when a real card is cut', () => {
    const checks = Array.from({ length: 150 }, (_, i) => ({
      id: `rules.r${i}`,
      passed: false,
      points: 0,
      message: '規則を守る '.repeat(40),
      evidence: Array.from({ length: 5 }, () => ({ note: 'ノート'.repeat(60), file: 'src/ファイル.ts' })),
    }));
    const low = { score: 40, priority: 'low-evidence' as const, raw: 40, breakdown: [{ id: 'rules', points: 0, message: 'project rules' }] };
    const real = renderCard({ score: low, checks, headSha: 'b'.repeat(40) });
    assert.ok(Buffer.byteLength(real) > 3 * MAX_CHECK_SUMMARY_BYTES);
    const run = plan(planCheckRun({ pr: makePr(), score: low, card: real }));
    assert.ok(Buffer.byteLength(run.summary) <= MAX_CHECK_SUMMARY_BYTES, String(Buffer.byteLength(run.summary)));
    assert.equal(run.summary.match(/^<details>$/gm)?.length, 1);
    assert.equal(run.summary.match(/^<\/details>$/gm)?.length, 1);
    assert.match(run.summary, /<\/details>\n\n_The card was cut to fit the check run; the PR comment has all of it\._\n$/);
    assert.ok(run.summary.startsWith(`### ${run.title}`));
  });

  it('counts UTF-8 bytes, not UTF-16 units, against the limit', () => {
    const line = '✅'.repeat(99);
    const wide = `${CARD_MARKER}\n\n${Array.from({ length: 400 }, () => line).join('\n')}\n`;
    assert.ok(wide.length < MAX_CHECK_SUMMARY_BYTES);
    const run = plan(planCheckRun({ pr: makePr(), score: s, card: wide }));
    assert.ok(Buffer.byteLength(run.summary) <= MAX_CHECK_SUMMARY_BYTES);
    assert.match(run.summary, /_The card was cut/);
    assert.ok(!run.summary.includes('</details>'));
  });

  it('keeps a card that is exactly at the limit whole', () => {
    const body = 'y'.repeat(MAX_CHECK_SUMMARY_BYTES);
    assert.equal(plan(planCheckRun({ pr: makePr(), score: s, card: `${CARD_MARKER}\n\n${body}` })).summary, body);
  });

  it('falls back to just the note when the first line alone is too long', () => {
    const run = plan(planCheckRun({ pr: makePr(), score: s, card: 'z'.repeat(MAX_CHECK_SUMMARY_BYTES + 1) }));
    assert.equal(run.summary, '_The card was cut to fit the check run; the PR comment has all of it._\n');
  });
});

describe('planAutoClose', () => {
  const ON: Policy = { ...DEFAULT_POLICY, autoClose: { enabled: true, confirm: true } };
  const OPEN: CloseHistory = { complete: true, reopened: false, closed: false, commented: false, carded: true };
  const triaged = (overrides: { policy?: Policy; priority?: Score['priority']; value?: number; pr?: Parameters<typeof makePr>[0] } = {}) => ({
    pr: makePr(overrides.pr),
    policy: overrides.policy ?? ON,
    score: score(overrides.priority ?? 'low-evidence', overrides.value ?? 20),
  });

  it('is off by default', () => {
    assert.equal(autoCloseSkip(triaged({ policy: DEFAULT_POLICY })), 'off');
    assert.deepEqual(planAutoClose(triaged({ policy: DEFAULT_POLICY }), OPEN), { close: false, reason: 'off' });
  });

  it('does nothing with enabled but not confirm, or confirm but not enabled', () => {
    assert.deepEqual(planAutoClose(triaged({ policy: { ...ON, autoClose: { enabled: true, confirm: false } } }), OPEN), { close: false, reason: 'not-confirmed' });
    assert.deepEqual(planAutoClose(triaged({ policy: { ...ON, autoClose: { enabled: false, confirm: true } } }), OPEN), { close: false, reason: 'off' });
  });

  it('closes only low-evidence PRs', () => {
    assert.deepEqual(planAutoClose(triaged({ priority: 'review-now', value: 90 }), OPEN), { close: false, reason: 'priority' });
    assert.deepEqual(planAutoClose(triaged({ priority: 'needs-info', value: 50 }), OPEN), { close: false, reason: 'priority' });
    const low = planAutoClose(triaged({ priority: 'low-evidence', value: 20 }), OPEN);
    assert.equal(low.close, true);
    assert.ok(low.close && low.comment?.startsWith(`${CLOSE_MARKER}\n`));
  });

  it('never closes a PR by an author the policy does not count as external', () => {
    assert.deepEqual(planAutoClose(triaged({ pr: { author: makeAuthor({ association: 'MEMBER' }) } }), OPEN), { close: false, reason: 'not-external' });
    assert.deepEqual(planAutoClose(triaged({ pr: { author: makeAuthor({ login: 'renovate[bot]', isBot: true }) } }), OPEN), { close: false, reason: 'not-external' });
    const ignored: Policy = { ...ON, external: { ...ON.external, ignoreUsers: ['Octo-Contributor'] } };
    assert.deepEqual(planAutoClose(triaged({ policy: ignored }), OPEN), { close: false, reason: 'not-external' });
  });

  it('never closes a PR read in part or with CI still running', () => {
    assert.deepEqual(planAutoClose(triaged({ pr: { truncated: ['commits'] } }), OPEN), { close: false, reason: 'truncated' });
    const pending = { checks: [{ name: 'ci / test', conclusion: 'pending' as const }] };
    assert.deepEqual(planAutoClose(triaged({ pr: pending }), OPEN), { close: false, reason: 'ci-pending' });
    assert.equal(planAutoClose(triaged({ pr: { truncated: [] } }), OPEN).close, true, 'an empty list means complete');
    assert.equal(planAutoClose(triaged({ pr: { checks: [] } }), OPEN).close, true, 'no CI at all is not pending');
  });

  it('does not wait for pending CI when the ci check is off, since CI is not scored then', () => {
    const pending = { checks: [{ name: 'ci / test', conclusion: 'pending' as const }] };
    const noCi: Policy = { ...ON, checks: { ...ON.checks, ci: false } };
    assert.equal(planAutoClose(triaged({ policy: noCi, pr: pending }), OPEN).close, true);
  });

  it('never closes when this triage\'s card is not on the PR', () => {
    assert.deepEqual(planAutoClose(triaged(), { ...OPEN, carded: false }), { close: false, reason: 'no-card' });
    assert.deepEqual(planAutoClose(triaged(), { ...OPEN, carded: false, commented: true }), { close: false, reason: 'no-card' });
  });

  it('does not close again once someone reopened the PR, and leaves a closed PR alone', () => {
    assert.deepEqual(planAutoClose(triaged(), { ...OPEN, reopened: true }), { close: false, reason: 'reopened' });
    assert.deepEqual(planAutoClose(triaged(), { ...OPEN, reopened: true, commented: true }), { close: false, reason: 'reopened' });
    assert.deepEqual(planAutoClose(triaged(), { ...OPEN, closed: true }), { close: false, reason: 'closed' });
  });

  it('never closes when the event history was read in part', () => {
    assert.deepEqual(planAutoClose(triaged(), { ...OPEN, complete: false }), { close: false, reason: 'history-truncated' });
  });

  it('plans no second comment when PRoof already posted one', () => {
    assert.deepEqual(planAutoClose(triaged(), { ...OPEN, commented: true }), { close: true });
  });

  it('checks the report-only reasons before the history', () => {
    assert.deepEqual(planAutoClose(triaged({ priority: 'needs-info' }), { complete: false, reopened: true, closed: true, commented: false, carded: false }), { close: false, reason: 'priority' });
  });
});

describe('closeComment', () => {
  it('gives the score and the needs-info threshold, and links the scoring doc', () => {
    const policy: Policy = { ...DEFAULT_POLICY, thresholds: { 'review-now': 75, 'needs-info': 35 } };
    const text = closeComment({ policy, score: score('low-evidence', 18) });
    assert.ok(text.startsWith(`${CLOSE_MARKER}\n`));
    assert.match(text, /score is 18\/100, below 35,/);
    assert.ok(text.includes(SCORING_DOC_URL));
  });

  it('quotes nothing from the PR, so hostile titles, bodies and logins cannot reach it', () => {
    const pr = makePr({ title: '<img src=x onerror=alert(1)> @everyone', body: '[click](https://evil.example) <!-- proof:card -->', author: makeAuthor({ login: 'evil-login' }) });
    const plan = planAutoClose({ pr, policy: { ...DEFAULT_POLICY, autoClose: { enabled: true, confirm: true } }, score: score('low-evidence', 10) }, { complete: true, reopened: false, closed: false, commented: false, carded: true });
    assert.ok(plan.close && plan.comment !== undefined);
    for (const bad of ['<img', '@everyone', 'evil', 'proof:card', '](']) assert.ok(!plan.comment.includes(bad), bad);
    assert.equal((plan.comment.match(/<!--/g) ?? []).length, 1, 'only the close marker');
  });

  it('writes a non-finite or fractional score as a whole number', () => {
    assert.match(closeComment({ policy: DEFAULT_POLICY, score: score('low-evidence', 12.6) }), /score is 13\/100/);
    assert.match(closeComment({ policy: DEFAULT_POLICY, score: score('low-evidence', Number.NaN) }), /score is 0\/100/);
  });
});
