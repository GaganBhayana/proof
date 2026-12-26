import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ForgeError, ok } from 'forge-core';
import type { RunOptions, RunOutput, Runner } from 'forge-core/sandbox';
import { createLocalRunner } from 'forge-core/sandbox';
import type { ReproHints } from '../extract/repro.ts';
import { renderCard } from '../card.ts';
import { DEFAULT_POLICY, type Policy } from '../policy.ts';
import { scoreChecks, signalChecks } from '../score.ts';
import { DEFAULT_TIMEOUT_MS, isLocalRunner, markIsolated, MAX_OUTPUT_QUOTE, MAX_RUN_OUTPUT_BYTES, reproSignals, verifyRepro, type IsolatedRunner } from './verdict.ts';

type Reply = Partial<RunOutput> | 'start-error' | 'throw';

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: RunOptions;
}

/** A fake runner answering each `sh -c <command>` from a table; records every call. */
function fakeRunner(replies: Readonly<Record<string, Reply>>, mark = true) {
  const calls: Call[] = [];
  const runner: Runner = {
    async run(command, args, options) {
      calls.push({ command, args, options });
      const reply = replies[args[1] ?? ''] ?? { exitCode: 0 };
      if (reply === 'throw') throw new Error('boom');
      if (reply === 'start-error') return err(new ForgeError('NOT_FOUND', 'sh: not found'));
      return ok({ exitCode: 0, signal: null, stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0, truncated: false, timedOut: false, durationMs: 5, ...reply });
    },
  };
  if (mark) markIsolated(runner, 'container');
  return { runner, calls, at: (cwd: string): IsolatedRunner => ({ runner, cwd }) };
}

function hints(...commands: string[]): ReproHints {
  return { commands: commands.map((command, i) => ({ command, source: 'shell-block', line: i + 1 })), tests: [], truncated: false };
}

async function verify(cmds: string[], base: Readonly<Record<string, Reply>>, head: Readonly<Record<string, Reply>>, extra: { maxCommands?: number; timeoutMs?: number } = {}) {
  const b = fakeRunner(base);
  const h = fakeRunner(head);
  const outcome = await verifyRepro({ hints: hints(...cmds), base: b.at('/work/base'), head: h.at('/work/head'), ...extra });
  return { outcome, base: b, head: h };
}

const FAIL = { exitCode: 1, stderr: 'AssertionError: expected 2, got 3\n' };

describe('verifyRepro', () => {
  it('is verified when the command fails on base and passes on head', async () => {
    const { outcome, base, head } = await verify(['npm test'], { 'npm test': FAIL }, { 'npm test': { exitCode: 0 } });
    assert.equal(outcome.verdict, 'verified');
    assert.deepEqual(outcome.runs[0], { command: 'npm test', base: 'fail', head: 'pass', verdict: 'verified', output: 'AssertionError: expected 2, got 3' });
    assert.deepEqual(base.calls[0], { command: 'sh', args: ['-c', 'npm test'], options: { cwd: '/work/base', env: {}, timeoutMs: DEFAULT_TIMEOUT_MS, maxOutputBytes: MAX_RUN_OUTPUT_BYTES } });
    assert.equal(head.calls[0]?.options.cwd, '/work/head');
  });

  it('is not verified when the command passes on base (head is not run) or fails on both', async () => {
    const passes = await verify(['npm test'], {}, {});
    assert.equal(passes.outcome.verdict, 'not-verified');
    assert.equal(passes.head.calls.length, 0);
    const fails = await verify(['npm test'], { 'npm test': FAIL }, { 'npm test': FAIL });
    assert.equal(fails.outcome.verdict, 'not-verified');
    assert.equal(fails.outcome.runs[0]?.head, 'fail');
  });

  it('is inconclusive on a timeout, a kill, a start failure, a thrown runner or a missing command', async () => {
    const cases: [Reply, string][] = [
      [{ exitCode: null, timedOut: true, signal: 'SIGKILL' }, 'timeout'],
      [{ exitCode: null, signal: 'SIGSEGV' }, 'killed'],
      ['start-error', 'error'],
      ['throw', 'error'],
      [{ exitCode: 127, stderr: 'sh: pytest: not found' }, 'missing-command'],
      [{ exitCode: 126 }, 'missing-command'],
    ];
    for (const [reply, state] of cases) {
      const onBase = await verify(['x'], { x: reply }, {});
      assert.deepEqual([onBase.outcome.verdict, onBase.outcome.runs[0]?.base], ['inconclusive', state], state);
      const onHead = await verify(['x'], { x: FAIL }, { x: reply });
      assert.deepEqual([onHead.outcome.verdict, onHead.outcome.runs[0]?.head], ['inconclusive', state], `head ${state}`);
    }
  });

  it('is inconclusive with no command, and runs no failing-test names', async () => {
    const b = fakeRunner({});
    const h = fakeRunner({});
    const outcome = await verifyRepro({ hints: { commands: [], tests: [{ id: 'tests/test_x.py::test_y', framework: 'pytest', line: 1 }], truncated: false }, base: b.at('/b'), head: h.at('/h') });
    assert.deepEqual([outcome.verdict, outcome.reason], ['inconclusive', 'no repro command to run']);
    assert.equal(b.calls.length + h.calls.length, 0);
  });

  it('stops at the first verified command and is inconclusive when another run did not finish', async () => {
    const first = await verify(['a', 'b', 'c'], { a: FAIL, b: FAIL }, { a: FAIL, b: { exitCode: 0 } });
    assert.equal(first.outcome.verdict, 'verified');
    assert.deepEqual(first.base.calls.map((c) => c.args[1]), ['a', 'b']);
    const mixed = await verify(['a', 'b'], { a: { exitCode: null, timedOut: true } }, {});
    assert.equal(mixed.outcome.verdict, 'inconclusive');
  });

  it('caps the commands tried and the time per run', async () => {
    const capped = await verify(['a', 'b', 'c', 'd', 'e'], {}, {});
    assert.equal(capped.base.calls.length, 3);
    const one = await verify(['a', 'b'], {}, {}, { maxCommands: 1, timeoutMs: 5_000 });
    assert.equal(one.base.calls.length, 1);
    assert.equal(one.base.calls[0]?.options.timeoutMs, 5_000);
    const tooLong = await verify(['x'.repeat(501), 'ok'], {}, {});
    assert.deepEqual(tooLong.base.calls.map((c) => c.args[1]), ['ok']);
    const b = fakeRunner({});
    for (const bad of [{ maxCommands: 0 }, { maxCommands: 11 }, { timeoutMs: 600_001 }, { timeoutMs: 1.5 }]) {
      await assert.rejects(verifyRepro({ hints: hints('a'), base: b.at('/b'), head: b.at('/h'), ...bad }), RangeError);
    }
  });

  it('refuses a runner not marked as isolating, such as the local runner, before running anything', async () => {
    const unmarked = fakeRunner({}, false);
    const marked = fakeRunner({});
    const outcome = await verifyRepro({ hints: hints('touch pwned'), base: unmarked.at('/b'), head: marked.at('/h') });
    assert.equal(outcome.verdict, 'inconclusive');
    assert.match(outcome.reason, /not marked as isolating/);
    assert.equal(unmarked.calls.length + marked.calls.length, 0);
    const local = createLocalRunner();
    const refused = await verifyRepro({ hints: hints('touch pwned'), base: { runner: local, cwd: '/tmp' }, head: marked.at('/h') });
    assert.match(refused.reason, /refused/);
    assert.throws(() => markIsolated(local, 'none' as 'vm'), TypeError);
  });

  it('never lets the local runner be marked, whatever its options', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'proof-repro-'));
    try {
      for (const local of [createLocalRunner(), createLocalRunner({ inheritEnv: ['PATH', 'HOME'] })]) {
        assert.equal(isLocalRunner(local), true);
        assert.throws(() => markIsolated(local, 'container'), /local process runner/);
        const head = fakeRunner({});
        const outcome = await verifyRepro({ hints: hints(`touch ${dir}/pwned; exit 1`), base: { runner: local, cwd: dir }, head: head.at('/h') });
        assert.match(outcome.reason, /not marked as isolating/);
        assert.equal(head.calls.length, 0);
      }
      assert.deepEqual(await readdir(dir), [], 'nothing ran on the host');
      assert.equal(isLocalRunner(fakeRunner({}).runner), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses one runner given as both base and head, so a run cannot leave a mark for the other', async () => {
    // Shared state would let this fail on base and pass on head: a forged "verified".
    const shared = fakeRunner({});
    const outcome = await verifyRepro({ hints: hints('[ -f /tmp/m ] || { touch /tmp/m; exit 1; }'), base: shared.at('/work/base'), head: shared.at('/work/head') });
    assert.deepEqual([outcome.verdict, outcome.reason], ['inconclusive', 'refused: base and head need separate runners']);
    assert.equal(shared.calls.length, 0);
  });
});

describe('reproSignals and the card', () => {
  const on: Policy = { ...DEFAULT_POLICY, checks: { ...DEFAULT_POLICY.checks, reproduce: true } };

  it('feeds reproVerified and evidence into the reproduce check', async () => {
    const { outcome } = await verify(['npm test'], { 'npm test': FAIL }, {});
    const signals = reproSignals(outcome);
    assert.equal(signals.reproVerified, true);
    const check = signalChecks(signals, on).find((c) => c.id === 'reproduce');
    assert.equal(check?.points, on.weights.reproVerified);
    assert.ok(check?.evidence.some((e) => e.quote === 'npm test'));
    const notVerified = reproSignals((await verify(['x'], {}, {})).outcome);
    assert.equal(notVerified.reproVerified, false);
    assert.match(notVerified.reproEvidence?.[0]?.note ?? '', /^Reproduction not-verified/);
  });

  it('escapes hostile command output on the card and cuts it', async () => {
    const hostile = '</details><img src=x onerror=alert(1)> @maintainer <!-- proof:card --> [x](https://evil.example) ``` ' + 'A'.repeat(500);
    const { outcome } = await verify(['npm test'], { 'npm test': { exitCode: 1, stdout: hostile } }, {});
    const run = outcome.runs[0];
    assert.ok(run?.output !== undefined && Array.from(run.output).length <= MAX_OUTPUT_QUOTE);
    const checks = signalChecks(reproSignals(outcome), on);
    const card = renderCard({ checks, score: scoreChecks(checks, on), policy: on });
    assert.equal(card.match(/<!--/g)?.length, 1, 'only the card marker');
    const line = card.split('\n').find((l) => l.includes('onerror')) ?? '';
    assert.match(line, /Last output line: `{4}/, 'output sits inside a code span longer than any backtick run in it');
  });

  it('adds no reproduce line when the check is off', async () => {
    const { outcome } = await verify(['npm test'], { 'npm test': FAIL }, {});
    const checks = signalChecks(reproSignals(outcome), DEFAULT_POLICY);
    assert.equal(checks.some((c) => c.id === 'reproduce'), false);
    assert.doesNotMatch(renderCard({ checks, score: scoreChecks(checks, DEFAULT_POLICY) }), /[Rr]epro/);
  });
});
