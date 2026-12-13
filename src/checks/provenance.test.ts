import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeProvenance, KNOWN_AGENTS, MAX_MESSAGE_CHARS, trailersOf } from './provenance.ts';

const CLAUDE = 'Co-Authored-By: Claude <noreply@anthropic.com>';
const COPILOT = 'Co-authored-by: Copilot <198982749+Copilot@users.noreply.github.com>';

/** Agent names and commit counts found in the messages. */
function agents(...messages: string[]): [string, number][] {
  return analyzeProvenance(messages).agents.map((a) => [a.agent, a.commits]);
}

describe('analyzeProvenance', () => {
  it('reports one agent named in a Co-authored-by trailer', () => {
    const report = analyzeProvenance([`fix: handle empty config\n\nFalls back to defaults.\n\n${CLAUDE}`]);
    assert.deepEqual(report, { agents: [{ agent: 'Claude Code', commits: 1 }], commitsChecked: 1, commitsNamingAgent: 1 });
  });

  it('reports several agents in list order, counting each commit once per agent', () => {
    const messages = [
      `feat: one\n\n${COPILOT}\n${CLAUDE}\n${CLAUDE}`,
      `fix: two\n\nCo-authored-by: Cursor Agent <cursoragent@cursor.com>`,
      `test: three\n\n${CLAUDE}`,
      'docs: four, by hand',
    ];
    const report = analyzeProvenance(messages);
    assert.deepEqual(report.agents, [
      { agent: 'Claude Code', commits: 2 },
      { agent: 'GitHub Copilot', commits: 1 },
      { agent: 'Cursor', commits: 1 },
    ]);
    assert.equal(report.commitsChecked, 4);
    assert.equal(report.commitsNamingAgent, 3);
  });

  it('ignores trailer lines in the message body', () => {
    assert.deepEqual(agents(`fix: thing\n\n${CLAUDE}\n\nThen a paragraph of prose closes the message.`), []);
    // Trailer-looking lines mixed with prose in the last paragraph are not a trailer block.
    assert.deepEqual(agents(`fix: thing\n\nAs the old commit said:\n${CLAUDE}\nso we keep it.`), []);
  });

  it('never reads the subject line as a trailer', () => {
    assert.deepEqual(agents(CLAUDE), []);
    assert.deepEqual(agents(`${CLAUDE}\n${COPILOT}`), []);
  });

  it('accepts a mixed block with Signed-off-by when a quarter of its lines are trailers', () => {
    const mixed = `fix: thing\n\nSigned-off-by: Jane Doe <jane@example.com>\nReviewed in the call on Monday\n${CLAUDE}`;
    assert.deepEqual(agents(mixed), [['Claude Code', 1]]);
    const cherry = `fix: thing\n\n${CLAUDE}\n(cherry picked from commit ${'c'.repeat(40)})\nnote one\nnote two`;
    assert.deepEqual(agents(cherry), [['Claude Code', 1]]);
    const tooMuchProse = `fix: thing\n\nSigned-off-by: Jane <jane@example.com>\na\nb\nc\nd\ne\nf\ng\n${CLAUDE}`;
    assert.deepEqual(agents(tooMuchProse), [], '2 trailers to 7 other lines is under a quarter');
    const noSignOff = `fix: thing\n\nReviewed in the call on Monday\n${CLAUDE}\n${COPILOT}`;
    assert.deepEqual(agents(noSignOff), [], 'without Signed-off-by every line must be a trailer');
  });

  it('matches keys and identities in any case', () => {
    assert.deepEqual(agents('fix\n\nCO-AUTHORED-BY: CLAUDE <NoReply@Anthropic.COM>'), [['Claude Code', 1]]);
    assert.deepEqual(agents('fix\n\nco-authored-by:claude opus 4 <noreply@anthropic.com>'), [['Claude Code', 1]]);
    assert.deepEqual(agents('fix\n\nCo-Authored-By : Copilot <198982749+COPILOT@users.noreply.github.com>'), [['GitHub Copilot', 1]]);
    assert.deepEqual(agents('fix\n\ngenerated-by: CLAUDE CODE'), [['Claude Code', 1]]);
  });

  it('does not report human co-authors, even ones named like an agent', () => {
    const humans = [
      'Co-authored-by: Jane Doe <jane@example.com>',
      'Co-authored-by: Claude Martin <claude.martin@example.com>',
      'Co-authored-by: Devin Smith <12345+devin@users.noreply.github.com>',
      'Co-authored-by: Cursor <someone@cursor.com>',
      'Co-authored-by: Claude',
      'Signed-off-by: Claude <noreply@anthropic.com>',
      'Reviewed-by: Copilot <198982749+Copilot@users.noreply.github.com>',
      'Assisted-by: Claude Shannon <claude.shannon@example.org>',
      'Generated-by: Devin Smith <devin@example.com>',
      'Assisted-by: Cursor Jones <12345+cursor-jones@users.noreply.github.com>',
    ];
    for (const human of humans) assert.deepEqual(agents(`fix\n\n${human}`), [], human);
  });

  it('reads tool trailers and vendor bot logins', () => {
    assert.deepEqual(agents('fix\n\nAssisted-by: Claude:claude-3-opus'), [['Claude Code', 1]]);
    assert.deepEqual(agents('fix\n\nGenerated-by: GitHub Copilot Chat'), [['GitHub Copilot', 1]]);
    assert.deepEqual(agents('fix\n\nGenerated-by: an in-house script'), []);
    // A tool trailer with an e-mail address is matched like an identity; a bracketed URL is not an address.
    assert.deepEqual(agents('fix\n\nAssisted-by: Claude <noreply@anthropic.com>'), [['Claude Code', 1]]);
    assert.deepEqual(agents('fix\n\nAssisted-by: Copilot <198982749+Copilot@users.noreply.github.com>'), [['GitHub Copilot', 1]]);
    assert.deepEqual(agents('fix\n\nGenerated-by: Copilot <https://github.com/features/copilot>'), [['GitHub Copilot', 1]]);
    assert.deepEqual(agents('fix\n\nCo-authored-by: devin-ai-integration[bot] <158243242+devin-ai-integration[bot]@users.noreply.github.com>'), [['Devin', 1]]);
    assert.deepEqual(agents('fix\n\nCo-authored-by: aider (gpt-4o) <noreply@aider.chat>'), [['Aider', 1]]);
    assert.deepEqual(agents('fix\n\nCo-authored-by: google-labs-jules[bot]'), [['Google Jules', 1]]);
  });

  it('joins continuation lines and handles CRLF', () => {
    assert.deepEqual(agents('fix\r\n\r\nCo-authored-by: Claude\r\n  <noreply@anthropic.com>\r\n'), [['Claude Code', 1]]);
    assert.deepEqual(agents('fix\n\nGenerated-by:\n Claude Code\n\n\n'), [['Claude Code', 1]]);
  });

  it('returns nothing for no commits', () => {
    assert.deepEqual(analyzeProvenance([]), { agents: [], commitsChecked: 0, commitsNamingAgent: 0 });
  });

  it('reads only the tail of a huge message and ignores over-long values', () => {
    const huge = `fix\n\n${'x'.repeat(MAX_MESSAGE_CHARS * 4)}\n\n${CLAUDE}`;
    const started = performance.now();
    assert.deepEqual(agents(huge), [['Claude Code', 1]]);
    assert.deepEqual(agents(`fix\n\nCo-authored-by: ${'a '.repeat(400)}<noreply@anthropic.com>`), []);
    const manyLines = `fix\n\n${'Co-authored-by: x <x@example.com>\n'.repeat(1500)}`;
    assert.deepEqual(agents(manyLines), []);
    const continued = `fix\n\nGenerated-by: Claude Code\n${' more\n'.repeat(50_000)}`;
    assert.deepEqual(agents(continued), [], 'a value continued past the length cap is ignored');
    assert.ok(performance.now() - started < 1000);
  });
});

describe('trailersOf', () => {
  it('returns the keys lower-cased with their values', () => {
    assert.deepEqual(trailersOf(`fix\n\nbody\n\nSigned-off-by: A <a@example.com>\n${CLAUDE}`), [
      { key: 'signed-off-by', value: 'A <a@example.com>' },
      { key: 'co-authored-by', value: 'Claude <noreply@anthropic.com>' },
    ]);
  });

  it('finds no trailers in a message without a block', () => {
    assert.deepEqual(trailersOf(''), []);
    assert.deepEqual(trailersOf('fix: subject only'), []);
    assert.deepEqual(trailersOf('fix\n\nJust a body.'), []);
  });
});

describe('KNOWN_AGENTS', () => {
  it('has unique names and lower-case identities, and is frozen', () => {
    assert.ok(Object.isFrozen(KNOWN_AGENTS));
    assert.equal(new Set(KNOWN_AGENTS.map((a) => a.name)).size, KNOWN_AGENTS.length);
    for (const agent of KNOWN_AGENTS) {
      assert.ok(Object.isFrozen(agent));
      for (const id of [...agent.emails, ...agent.logins]) assert.equal(id, id.toLowerCase(), id);
      assert.match(agent.name, /^[A-Za-z0-9 ]+$/, 'names are safe to show on the card as they are');
    }
  });
});
