import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canRecheck, MAX_COMMENT_LENGTH, parseCommand } from './commands.ts';

const RECHECK = { name: 'recheck' };

const accepted: ReadonlyArray<readonly [string, string]> = [
  ['the command alone', '/proof recheck'],
  ['upper case', '/PROOF RECHECK'],
  ['mixed case', '/Proof ReCheck'],
  ['trailing spaces', '/proof recheck   '],
  ['a trailing tab', '/proof recheck\t'],
  ['several spaces between the words', '/proof    recheck'],
  ['a tab between the words', '/proof\trecheck'],
  ['up to three leading spaces', '   /proof recheck'],
  ['a trailing newline', '/proof recheck\n'],
  ['on a later line', 'Thanks for the fix!\n\n/proof recheck'],
  ['before other text', '/proof recheck\nCI was flaky.'],
  ['in a CRLF body', 'CI was flaky.\r\n\r\n/proof recheck\r\n'],
  ['with a trailing CR', '/proof recheck\r'],
  ['after a closed fence', '```\n/proof recheck\n```\n/proof recheck'],
  ['after a closed HTML comment', '<!-- note -->\n/proof recheck'],
  ['after inline code on another line', 'Ran `npm test` again.\n/proof recheck'],
  ['after a quote and a blank line', '> please rerun\n\n/proof recheck'],
  ['in a CRLF body after a quote and a blank line', '> please rerun\r\n\r\n/proof recheck'],
  ['after a closed fence in a CRLF body', '~~~\r\n/proof recheck\r\n~~~\r\n/proof recheck\r\n'],
  ['after > lines inside a fence', '```\n> proof@0.1.0 test\n> node --test\n```\n/proof recheck'],
  ['after > lines inside a CRLF fence', '```\r\n> proof@0.1.0 test\r\n```\r\n/proof recheck\r\n'],
  ['after a > line inside an HTML comment', '<!--\n> note\n-->\n/proof recheck'],
  ['after a quote holding an HTML comment and a blank line', '> <!-- x -->\n\n/proof recheck'],
];

for (const [name, body] of accepted) {
  test(`parseCommand accepts ${name}`, () => {
    assert.deepEqual(parseCommand(body), RECHECK);
  });
}

const ignored: ReadonlyArray<readonly [string, string]> = [
  ['an empty body', ''],
  ['blank lines', '\n  \n\t\n'],
  ['plain text', 'Looks good to me'],
  ['the bare prefix', '/proof'],
  ['another subcommand', '/proof rerun'],
  ['recheck-all', '/proof recheck-all'],
  ['rechecked', '/proof rechecked'],
  ['recheck with an argument', '/proof recheck now'],
  ['recheck followed by punctuation', '/proof recheck.'],
  ['no space between the words', '/proofrecheck'],
  ['a different prefix', '/proofs recheck'],
  ['no slash', 'proof recheck'],
  ['two slashes', '//proof recheck'],
  ['a backslash', '\\/proof recheck'],
  ['mid-line', 'Please /proof recheck'],
  ['after punctuation', '- /proof recheck'],
  ['in a numbered list', '1. /proof recheck'],
  ['in a heading', '# /proof recheck'],
  ['in bold', '**/proof recheck**'],
  ['as a link', '[/proof recheck](https://example.com)'],
  ['a non-breaking space between the words', '/proof recheck'],
  ['a zero-width space in the prefix', '/pro​of recheck'],
  ['full-width slash', '／proof recheck'],
  ['a backtick fence', '```\n/proof recheck\n```'],
  ['a tilde fence', '~~~\n/proof recheck\n~~~'],
  ['a long fence closed by a short run', '````\n```\n/proof recheck\n````'],
  ['an unclosed fence', 'Output:\n```\n/proof recheck'],
  ['an indented fence', '  ```sh\n  /proof recheck\n  ```'],
  ['a CRLF fence', '```\r\n/proof recheck\r\n```\r\n'],
  ['an indented code block', 'Run this:\n\n    /proof recheck'],
  ['inline code', '`/proof recheck`'],
  ['inline code with double backticks', '``/proof recheck``'],
  ['a block quote', '> /proof recheck'],
  ['an indented block quote', '   > /proof recheck'],
  ['a quote without a space', '>/proof recheck'],
  ['a nested quote', '> > /proof recheck'],
  ['a lazy quote continuation', '> Can you rerun?\n/proof recheck'],
  ['a CRLF lazy quote continuation', '> Can you rerun?\r\n/proof recheck'],
  ['a lazy continuation of a quote holding an HTML comment', '> <!-- x -->\n/proof recheck'],
  ['a lazy continuation of a quote after a closed fence', '```\nx\n```\n> Can you rerun?\n/proof recheck'],
  ['an HTML comment', '<!-- /proof recheck -->'],
  ['a multi-line HTML comment', '<!--\n/proof recheck\n-->'],
  ['a CRLF multi-line HTML comment', '<!--\r\n/proof recheck\r\n-->'],
  ['an unclosed HTML comment', '<!--\n/proof recheck'],
  ['text after a closed HTML comment on the same line', '<!-- x --> /proof recheck'],
  ['text after inline code on the same line', '`x` /proof recheck'],
  ['four leading spaces at the start of the body', '    /proof recheck'],
];

for (const [name, body] of ignored) {
  test(`parseCommand ignores ${name}`, () => {
    assert.equal(parseCommand(body), null);
  });
}

test('parseCommand reports one command when it appears several times', () => {
  assert.deepEqual(parseCommand('/proof recheck\n/proof recheck'), RECHECK);
});

test('parseCommand finds a command at the end of a body of exactly MAX_COMMENT_LENGTH characters', () => {
  assert.equal(MAX_COMMENT_LENGTH, 65_536);
  const command = '\n/proof recheck';
  const body = 'a'.repeat(MAX_COMMENT_LENGTH - command.length) + command;
  assert.equal(body.length, MAX_COMMENT_LENGTH);
  assert.deepEqual(parseCommand(body), RECHECK);
});

test('parseCommand finds a command after 64 KiB of CRLF lines', () => {
  const command = '/proof recheck\r\n';
  const filler = 'flaky test log line\r\n'.repeat(Math.floor((MAX_COMMENT_LENGTH - command.length) / 21));
  const body = filler + command;
  assert.ok(body.length <= MAX_COMMENT_LENGTH && body.length > MAX_COMMENT_LENGTH - 21);
  assert.deepEqual(parseCommand(body), RECHECK);
});

test('parseCommand ignores a body longer than GitHub allows', () => {
  const body = '/proof recheck\n' + 'a'.repeat(MAX_COMMENT_LENGTH);
  assert.equal(parseCommand(body), null);
});

test('parseCommand stays fast on 64 KiB of hostile Markdown', () => {
  const bodies = [
    '<!--'.repeat(MAX_COMMENT_LENGTH / 4),
    '`'.repeat(MAX_COMMENT_LENGTH),
    '> \n'.repeat(MAX_COMMENT_LENGTH / 3),
    '```\n'.repeat(MAX_COMMENT_LENGTH / 4),
    '/proof '.repeat(MAX_COMMENT_LENGTH / 7),
    '`a'.repeat(MAX_COMMENT_LENGTH / 2),
  ];
  for (const body of bodies) {
    const started = performance.now();
    assert.equal(parseCommand(body), null);
    assert.ok(performance.now() - started < 1000, `took too long on ${JSON.stringify(body.slice(0, 8))}…`);
  }
});

test('parseCommand ignores values that are not strings', () => {
  for (const value of [undefined, null, 42, {}, ['/proof recheck']]) {
    assert.equal(parseCommand(value as unknown as string), null);
  }
});

const permissions: ReadonlyArray<readonly [unknown, boolean]> = [
  ['admin', true],
  ['maintain', true],
  ['write', true],
  ['triage', false],
  ['read', false],
  ['none', false],
  ['', false],
  ['Admin', false],
  ['WRITE', false],
  [' write', false],
  ['write ', false],
  ['push', false],
  ['custom-role', false],
  ['constructor', false],
  ['__proto__', false],
  [undefined, false],
  [null, false],
  [1, false],
  [true, false],
  [{ permission: 'admin' }, false],
];

for (const [permission, allowed] of permissions) {
  test(`canRecheck(${JSON.stringify(permission) ?? 'undefined'}) is ${allowed}`, () => {
    assert.equal(canRecheck(permission), allowed);
  });
}
