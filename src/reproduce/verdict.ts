import { createLocalRunner, type Runner, type RunOutput } from 'forge-core/sandbox';
import type { ReproCommand, ReproHints } from '../extract/repro.ts';
import { MAX_COMMAND_LENGTH } from '../extract/repro.ts';
import type { ScoreSignals } from '../score.ts';
import type { Evidence } from '../types.ts';

/** How a before/after reproduction ended. */
export type ReproVerdict = 'verified' | 'not-verified' | 'inconclusive';

/** How one command ended on one commit. `error` means the runner could not start it. */
export type RunState = 'pass' | 'fail' | 'timeout' | 'killed' | 'missing-command' | 'error';

/** Kinds of isolation a caller can vouch for. The local process runner is none of them. */
export type Isolation = 'container' | 'vm' | 'actions';

/**
 * A runner the caller has marked as isolating, prepared on one commit's checkout. Base and head
 * need separate runners in separate sandboxes that share no writable state (no common
 * filesystem, cache or service): otherwise a command can leave a mark on base and pass on head,
 * forging `verified`.
 */
export interface IsolatedRunner {
  readonly runner: Runner;
  /** Working directory of the checkout inside the sandbox. */
  readonly cwd: string;
}

/** One command run on base and head. */
export interface ReproRun {
  /** The untrusted command, as extracted. */
  readonly command: string;
  readonly base: RunState;
  /** Missing when the base run already decided the outcome (it passed or could not run). */
  readonly head?: RunState;
  readonly verdict: ReproVerdict;
  /** The last line of output from the deciding run, cut. Untrusted. */
  readonly output?: string;
}

/** Outcome of {@link verifyRepro}. */
export interface ReproOutcome {
  readonly verdict: ReproVerdict;
  /** Why, in PRoof's own words. */
  readonly reason: string;
  readonly runs: readonly ReproRun[];
}

/** Options for {@link verifyRepro}. */
export interface VerifyReproOptions {
  readonly hints: ReproHints;
  readonly base: IsolatedRunner;
  readonly head: IsolatedRunner;
  /** Commands tried, in issue order. Defaults to {@link DEFAULT_MAX_COMMANDS}; at most {@link MAX_COMMANDS}. */
  readonly maxCommands?: number;
  /** Time limit per run in ms. Defaults to {@link DEFAULT_TIMEOUT_MS}; at most {@link MAX_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
}

export const DEFAULT_MAX_COMMANDS = 3;
export const MAX_COMMANDS = 10;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
/** Bytes of stdout and of stderr kept per run. */
export const MAX_RUN_OUTPUT_BYTES = 64 * 1024;
/** Characters of output shown on the card per run. */
export const MAX_OUTPUT_QUOTE = 160;

const isolated = new WeakMap<Runner, Isolation>();
const ISOLATIONS: ReadonlySet<string> = new Set(['container', 'vm', 'actions']);
/** Source text of forge-core's local runner `run`, the same for every instance: forge-core gives that runner no other mark. */
const LOCAL_RUN_SOURCE = createLocalRunner().run.toString();

/** True when `runner` is forge-core's local process runner (not a wrapper around it). */
export function isLocalRunner(runner: Runner): boolean {
  return typeof runner.run === 'function' && runner.run.toString() === LOCAL_RUN_SOURCE;
}

/**
 * Marks `runner` as isolating, so {@link verifyRepro} may run untrusted repro commands on it.
 * Call it only for a runner whose commands cannot reach the host, its secrets or the network
 * beyond what the sandbox allows, such as a container or an Actions dispatch runner, and that
 * inherits no host environment: `verifyRepro` passes `env: {}`, but forge-core adds a run's
 * `env` on top of the runner's own inherited variables, which this module cannot see.
 * Throws a `TypeError` (a programmer error) on an unknown kind or for forge-core's
 * `createLocalRunner`, which runs commands as host processes. A wrapper around the local runner
 * cannot be detected: never write one.
 */
export function markIsolated(runner: Runner, kind: Isolation): Runner {
  if (!ISOLATIONS.has(kind)) throw new TypeError('isolation must be container, vm or actions');
  if (isLocalRunner(runner)) throw new TypeError('the local process runner does not isolate; it cannot be marked');
  isolated.set(runner, kind);
  return runner;
}

/** The isolation `runner` was marked with, or `undefined`. */
export function isolationOf(runner: Runner): Isolation | undefined {
  return isolated.get(runner);
}

/**
 * Runs each repro command from the PR-017 hints on the base commit and then the head commit
 * and decides: `verified` when a command fails on base and passes on head; `not-verified` when
 * every command ran and none did; `inconclusive` when a run timed out, was killed, could not
 * start or hit a missing command (exit 126/127), or there is no command to run. Commands run
 * through `sh -c` with no added `env`, only on runners marked with {@link markIsolated}; an
 * unmarked runner, the local runner or one runner given as both base and head is refused before
 * anything runs. Failing test names are not run yet.
 * Throws a `RangeError` for out-of-range caps (a programmer error).
 */
export async function verifyRepro(options: VerifyReproOptions): Promise<ReproOutcome> {
  const maxCommands = cap(options.maxCommands, DEFAULT_MAX_COMMANDS, MAX_COMMANDS, 'maxCommands');
  const timeoutMs = cap(options.timeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, 'timeoutMs');
  const unmarked = (runner: Runner) => isolationOf(runner) === undefined || isLocalRunner(runner);
  if (unmarked(options.base.runner) || unmarked(options.head.runner)) {
    return { verdict: 'inconclusive', reason: 'refused: the runner is not marked as isolating', runs: [] };
  }
  if (options.base.runner === options.head.runner) {
    return { verdict: 'inconclusive', reason: 'refused: base and head need separate runners', runs: [] };
  }
  const commands = options.hints.commands.filter(runnable).slice(0, maxCommands);
  if (commands.length === 0) return { verdict: 'inconclusive', reason: 'no repro command to run', runs: [] };

  const runs: ReproRun[] = [];
  for (const command of commands) {
    const run = await runBoth(command, options, timeoutMs);
    runs.push(run);
    if (run.verdict === 'verified') return { verdict: 'verified', reason: 'a repro command fails on base and passes on head', runs };
  }
  if (runs.some((r) => r.verdict === 'inconclusive')) return { verdict: 'inconclusive', reason: 'a repro run did not finish cleanly', runs };
  return { verdict: 'not-verified', reason: 'no repro command fails on base and passes on head', runs };
}

async function runBoth(command: ReproCommand, options: VerifyReproOptions, timeoutMs: number): Promise<ReproRun> {
  const base = await runOne(options.base, command.command, timeoutMs);
  if (base.state === 'pass') return { command: command.command, base: base.state, verdict: 'not-verified', ...quote(base.output) };
  if (base.state !== 'fail') return { command: command.command, base: base.state, verdict: 'inconclusive', ...quote(base.output) };
  const head = await runOne(options.head, command.command, timeoutMs);
  const verdict: ReproVerdict = head.state === 'pass' ? 'verified' : head.state === 'fail' ? 'not-verified' : 'inconclusive';
  return { command: command.command, base: base.state, head: head.state, verdict, ...quote(verdict === 'verified' ? base.output : (head.output ?? base.output)) };
}

async function runOne(target: IsolatedRunner, command: string, timeoutMs: number): Promise<{ readonly state: RunState; readonly output?: string }> {
  let result;
  try {
    result = await target.runner.run('sh', ['-c', command], { cwd: target.cwd, env: {}, timeoutMs, maxOutputBytes: MAX_RUN_OUTPUT_BYTES });
  } catch {
    return { state: 'error' };
  }
  if (!result.ok) return { state: 'error' };
  const output = lastLine(result.value);
  return { state: stateOf(result.value), ...(output === undefined ? {} : { output }) };
}

/** How a finished run ended. Exit 126/127 is the shell saying the command could not be found or run. */
export function stateOf(output: RunOutput): RunState {
  if (output.timedOut) return 'timeout';
  if (output.exitCode === null) return 'killed';
  if (output.exitCode === 0) return 'pass';
  if (output.exitCode === 126 || output.exitCode === 127) return 'missing-command';
  return 'fail';
}

function lastLine(output: RunOutput): string | undefined {
  const text = output.stderr.trim() !== '' ? output.stderr : output.stdout;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  return lines.at(-1);
}

function quote(output: string | undefined): { output?: string } {
  if (output === undefined) return {};
  const chars = Array.from(output);
  return { output: chars.length > MAX_OUTPUT_QUOTE ? `${chars.slice(0, MAX_OUTPUT_QUOTE - 1).join('')}…` : output };
}

function runnable(command: ReproCommand): boolean {
  return command.command.trim() !== '' && command.command.length <= MAX_COMMAND_LENGTH && !command.command.includes('\0');
}

function cap(value: number | undefined, fallback: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RangeError(`${name} must be an integer from 1 to ${max}`);
  return value;
}

const STATE_TEXT: Readonly<Record<RunState, string>> = {
  pass: 'passes',
  fail: 'fails',
  timeout: 'timed out',
  killed: 'was killed',
  'missing-command': 'command not found',
  error: 'could not start',
};

/**
 * The score signals for an outcome: `reproVerified` is true only for `verified`, and the
 * evidence lists each run with the command and its last output line as quotes, which the
 * card escapes. Feed these into `signalChecks`; with the `reproduce` check off, they add nothing.
 */
export function reproSignals(outcome: ReproOutcome): Pick<ScoreSignals, 'reproVerified' | 'reproEvidence'> {
  const evidence: Evidence[] = outcome.runs.map((run) => ({
    note: `Base ${STATE_TEXT[run.base]}${run.head === undefined ? '' : `, head ${STATE_TEXT[run.head]}`}`,
    quote: run.command,
  }));
  for (const run of outcome.runs) if (run.output !== undefined) evidence.push({ note: 'Last output line', quote: run.output });
  if (outcome.verdict !== 'verified') evidence.unshift({ note: `Reproduction ${outcome.verdict}: ${outcome.reason}` });
  return { reproVerified: outcome.verdict === 'verified', reproEvidence: evidence };
}
