/** Where a repro command was found. */
export type ReproSource = 'shell-block' | 'steps';

/** A command that may reproduce the issue. Untrusted text: never run it outside a sandbox. */
export interface ReproCommand {
  /** The command with any `$ ` prompt removed. Continuation and heredoc lines are kept, joined by `\n`; a `> ` continuation prompt is removed. */
  readonly command: string;
  readonly source: ReproSource;
  /** 1-based line of the command's first line in the issue text. */
  readonly line: number;
}

/** Test framework guessed from the shape of a failing test reference. */
export type TestFramework = 'pytest' | 'go' | 'jest' | 'vitest' | 'junit' | 'tap';

/** A failing test named in the issue. Untrusted text. */
export interface FailingTestRef {
  readonly id: string;
  readonly framework: TestFramework;
  /** 1-based line in the issue text. */
  readonly line: number;
}

/** Repro hints found in one issue. */
export interface ReproHints {
  readonly commands: ReproCommand[];
  readonly tests: FailingTestRef[];
  /** True when input or results were cut by the limits below. */
  readonly truncated: boolean;
}

/** Issue text past this many characters is ignored (GitHub caps issue bodies at 65,536). */
export const MAX_REPRO_INPUT = 65_536;
export const MAX_REPRO_COMMANDS = 10;
export const MAX_FAILING_TESTS = 20;
/** Longer commands are dropped, not cut: a cut command is a different command. */
export const MAX_COMMAND_LENGTH = 500;
export const MAX_TEST_ID_LENGTH = 300;

const FENCE = /^ {0,8}(`{3,}|~{3,})(.*)$/;
const SHELL_LANGS = new Set(['sh', 'bash', 'zsh', 'shell', 'fish', 'console', 'shell-session', 'shellsession', 'terminal']);
const SESSION_LANGS = new Set(['console', 'shell-session', 'shellsession', 'terminal']);
/** Only `$ ` counts as a prompt: `> ` lines are output (npm echoes script names that way) or continuations. */
const PROMPT = /^\$[ \t]+/;
const ENV_ASSIGN = /^(?:[A-Za-z_]\w*=\S*\s+)+/;
const KNOWN_COMMANDS = new Set(
  ('npm npx yarn pnpm node deno bun tsx python python3 py pip pip3 pipx pytest tox nox uv poetry go cargo rustc '
    + 'make cmake git curl wget docker podman kubectl helm mvn gradle java javac dotnet ruby bundle rake rspec '
    + 'php composer phpunit swift xcodebuild flutter dart cd ls cat echo export env bash sh zsh touch mkdir cp mv').split(' '),
);
const STEPS_LABEL = /^ {0,3}(?:#{1,6}[ \t]+|\*\*|__)?[ \t]*(?:steps?[ \t]+to[ \t]+reproduce|to[ \t]+reproduce|how[ \t]+to[ \t]+reproduce|reproduction|repro)\b/i;
const HEADING_OR_LABEL = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|(\*\*|__)[^*_].*\1:?[ \t]*$|(?:\*\*|__)?(?:expected|actual)\b)/i;
const INLINE_CODE = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
/**
 * Controls (except tab and newline), format characters (bidi controls, zero-width and tag characters),
 * line and paragraph separators, and every other default-ignorable code point (variation selectors,
 * the combining grapheme joiner, Hangul fillers). They display as nothing, so a ref holding one is dropped.
 */
const UNSAFE = /(?![\t\n])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

const TEST_PATTERNS: ReadonlyArray<{ framework: TestFramework; re: RegExp; id: (m: RegExpExecArray) => string }> = [
  { framework: 'pytest', re: /(?<![\w./\\-])((?:[\w.-]+[/\\])*[\w.-]+\.py(?:::[A-Za-z_]\w*)+(?:\[[^\]\s]{1,100}\])?)/g, id: (m) => m[1]! },
  { framework: 'go', re: /^[ \t]*--- FAIL: (Test\w*(?:\/[^\s(]+)?)/g, id: (m) => m[1]! },
  { framework: 'jest', re: /^[ \t]*●[ \t]+(.*›.*)$/g, id: (m) => m[1]!.trim() },
  { framework: 'vitest', re: /^[ \t]*FAIL[ \t]+(\S+\.(?:test|spec)\.[cm]?[jt]sx?[ \t]+>[ \t]+.*)$/g, id: (m) => m[1]!.trim() },
  { framework: 'jest', re: /^[ \t]*FAIL[ \t]+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)(?:[ \t]+\([^)]*\))?[ \t]*$/g, id: (m) => m[1]! },
  { framework: 'junit', re: /(?<![\w.$#])((?:[a-z_][\w]*\.)*[A-Z][\w$]*(?:Test|Tests|IT))#([a-z_]\w*)\b/g, id: (m) => `${m[1]}#${m[2]}` },
  { framework: 'junit', re: /^[ \t]*((?:[\w$]+\.)*[A-Z][\w$]*) > ([a-zA-Z_]\w*)(?:\(\))? FAILED[ \t]*$/g, id: (m) => `${m[1]}#${m[2]}` },
  { framework: 'junit', re: /^\[ERROR\][ \t]+((?:[\w$]+\.)*[A-Z][\w$]*(?:Test|Tests|IT))\.([a-zA-Z_]\w*):\d+/g, id: (m) => `${m[1]}#${m[2]}` },
  { framework: 'tap', re: /^[ \t]*not ok \d+ - (.*)$/g, id: (m) => withoutDirective(m[1]!) },
];

interface OpenFence {
  readonly run: string;
  readonly lang: string;
  readonly lines: Array<{ text: string; line: number }>;
}

/**
 * Finds repro commands and failing test names in untrusted issue Markdown, in order of appearance,
 * without duplicates. Commands come from shell code fences (an untagged fence only contributes lines
 * that look like commands; a `console` block, or any block using prompts, only its prompted lines) and
 * from inline code under a "Steps to reproduce" heading or label. Failing tests come from pytest node
 * ids, Go `--- FAIL:` lines, Jest and Vitest failure headers, JUnit/Gradle/Maven names and TAP
 * `not ok` lines anywhere in the text. HTML comments are ignored. Nothing is executed.
 */
export function extractRepro(text: string): ReproHints {
  const input = text.length > MAX_REPRO_INPUT ? withoutPartialLine(text.slice(0, MAX_REPRO_INPUT)) : text;
  const lines = input.replace(/<!--[\s\S]*?(?:-->|$)/g, (c) => c.replace(/[^\r\n]/g, ' ')).split(/\r?\n/);
  const commands: ReproCommand[] = [];
  const tests: FailingTestRef[] = [];
  let fence: OpenFence | undefined;
  let inSteps = false;

  lines.forEach((raw, index) => {
    const line = index + 1;
    findTests(raw.replace(/^ {0,3}(?:>[ \t]?)+/, ''), line, tests);
    if (fence !== undefined) {
      if (closesFence(raw, fence.run)) {
        commands.push(...blockCommands(fence));
        fence = undefined;
      } else fence.lines.push({ text: raw, line });
      return;
    }
    const open = FENCE.exec(raw);
    if (open !== null) {
      const lang = (open[2] ?? '').trim().split(/\s+/)[0]!.replace(/^[{.]+|}$/g, '').toLowerCase();
      fence = { run: open[1]!, lang, lines: [] };
      return;
    }
    if (STEPS_LABEL.test(raw)) inSteps = true;
    else if (HEADING_OR_LABEL.test(raw)) inSteps = false;
    if (inSteps) commands.push(...inlineCommands(raw, line));
  });
  if (fence !== undefined) commands.push(...blockCommands(fence));

  const keptCommands = dedupe(commands.filter((c) => c.command.length <= MAX_COMMAND_LENGTH && !UNSAFE.test(c.command)), (c) => c.command);
  const keptTests = dedupe(tests.filter((t) => t.id.length <= MAX_TEST_ID_LENGTH && !UNSAFE.test(t.id)), (t) => t.id);
  return {
    commands: keptCommands.slice(0, MAX_REPRO_COMMANDS),
    tests: keptTests.slice(0, MAX_FAILING_TESTS),
    truncated: input !== text || keptCommands.length > MAX_REPRO_COMMANDS || keptTests.length > MAX_FAILING_TESTS,
  };
}

/** Commands in one fenced block, or none when the block is not shell. */
function blockCommands(fence: OpenFence): ReproCommand[] {
  const tagged = SHELL_LANGS.has(fence.lang);
  if (!tagged && fence.lang !== '') return [];
  const promptOnly = SESSION_LANGS.has(fence.lang) || fence.lines.some((l) => PROMPT.test(l.text.trim()));
  const out: ReproCommand[] = [];
  for (let i = 0; i < fence.lines.length; i++) {
    const first = fence.lines[i]!;
    const trimmed = first.text.trim();
    const prompted = PROMPT.test(trimmed);
    if (promptOnly && !prompted) continue;
    const head = trimmed.replace(PROMPT, '');
    if (head === '' || head.startsWith('#')) continue;
    if (!tagged && !prompted && !looksLikeCommand(head)) continue;
    const parts = [head];
    const heredoc = /<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/.exec(head)?.[2];
    while (i + 1 < fence.lines.length && continues(parts[parts.length - 1]!, heredoc, parts.length)) {
      const next = fence.lines[++i]!.text.trim();
      parts.push(heredoc === undefined ? next.replace(/^>[ \t]+/, '') : next);
    }
    // A heredoc cut off by the end of the block is an incomplete command: drop it rather than run half a file.
    if (heredoc !== undefined && (parts.length === 1 || parts[parts.length - 1] !== heredoc)) continue;
    out.push({ command: parts.join('\n'), source: 'shell-block', line: first.line });
  }
  return out;
}

/** True while the next line belongs to the same command: a trailing backslash or an open heredoc. */
function continues(last: string, heredoc: string | undefined, count: number): boolean {
  if (heredoc !== undefined) return count === 1 || last !== heredoc;
  return /(?<!\\)\\$/.test(last);
}

/** Inline code spans on a "steps to reproduce" line that look like commands. */
function inlineCommands(raw: string, line: number): ReproCommand[] {
  const out: ReproCommand[] = [];
  for (const m of raw.matchAll(INLINE_CODE)) {
    const command = m[2]!.trim().replace(PROMPT, '');
    if (looksLikeCommand(command)) out.push({ command, source: 'steps', line });
  }
  return out;
}

/** True when the first word (after `VAR=value` prefixes) is a common CLI or a relative path. */
function looksLikeCommand(text: string): boolean {
  const word = text.replace(ENV_ASSIGN, '').split(/\s/)[0] ?? '';
  return KNOWN_COMMANDS.has(word) || /^\.{1,2}\/\S/.test(word);
}

/** Adds every failing test reference on one line, in column order. */
function findTests(raw: string, line: number, out: FailingTestRef[]): void {
  const found: Array<FailingTestRef & { column: number }> = [];
  for (const { framework, re, id } of TEST_PATTERNS) {
    for (const m of raw.matchAll(re)) {
      const testId = id(m);
      if (testId !== '') found.push({ id: testId, framework, line, column: m.index });
    }
  }
  found.sort((a, b) => a.column - b.column);
  out.push(...found.map(({ id, framework }) => ({ id, framework, line })));
}

/** A TAP test name without its trailing `# SKIP`/`# TODO` directive. */
function withoutDirective(name: string): string {
  const hash = name.indexOf(' #');
  return (hash === -1 ? name : name.slice(0, hash)).trim();
}

/** True when `raw` closes a fence opened with `run`: same character, at least as long, nothing else. */
function closesFence(raw: string, run: string): boolean {
  const close = FENCE.exec(raw);
  return close !== null && close[1]![0] === run[0] && close[1]!.length >= run.length && close[2]!.trim() === '';
}

/** Drops the text after the last line break: when input is cut at the cap, its last line is incomplete. */
function withoutPartialLine(text: string): string {
  return text.slice(0, text.lastIndexOf('\n') + 1);
}

/** Keeps the first item for each key. */
function dedupe<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => !seen.has(key(item)) && (seen.add(key(item)), true));
}
