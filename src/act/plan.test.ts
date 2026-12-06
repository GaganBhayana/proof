import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CARD_MARKER, renderCard } from '../card.ts';
import { DEFAULT_POLICY, type Policy } from '../policy.ts';
import type { Score } from '../score.ts';
import { makePr } from '../../test/fixtures/pr.ts';
import { CHECK_RUN_NAME, MAX_CHECK_SUMMARY_BYTES, planCheckRun, planLabels, planReportLabels, type CheckRunPlan } from './plan.ts';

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
