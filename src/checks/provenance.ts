/**
 * Provenance signals: which known coding agents a PR's commit trailers name.
 *
 * Informational only. PRoof never judges a PR by being AI-written alone, so this check
 * scores 0 points and is shown on the card for context. Only the trailer block at the end
 * of each commit message counts (git's own rules, see {@link trailersOf}), so a
 * `Co-authored-by:` line quoted in the body is ignored.
 */

/** One known coding agent and the identities it signs commits with. Matching is case-insensitive. */
export interface KnownAgent {
  /** Display name, the only agent text ever shown on the card. */
  readonly name: string;
  /** Exact e-mail addresses used in `Co-authored-by:` trailers. */
  readonly emails: readonly string[];
  /**
   * GitHub logins, matched against a `<id>+<login>@users.noreply.github.com` address or a
   * trailer name that is exactly the login. Only accounts owned by the agent's vendor.
   */
  readonly logins: readonly string[];
  /** Matches the value of a tool trailer such as `Generated-by: Claude Code` or `Assisted-by: Claude:claude-3-opus`. */
  readonly tool: RegExp;
}

/**
 * Every agent PRoof recognises, in the order they are reported. Identities are matched
 * exactly (e-mail address or vendor-owned bot login), never by a first name, so a human
 * co-author called Claude or Devin is not reported.
 */
export const KNOWN_AGENTS: readonly KnownAgent[] = Object.freeze([
  { name: 'Claude Code', emails: ['noreply@anthropic.com'], logins: ['claude[bot]'], tool: /^claude\b/i },
  { name: 'GitHub Copilot', emails: [], logins: ['copilot', 'copilot-swe-agent[bot]'], tool: /^(?:github )?copilot\b/i },
  { name: 'OpenAI Codex', emails: [], logins: ['chatgpt-codex-connector[bot]'], tool: /^(?:openai )?codex\b/i },
  { name: 'Cursor', emails: ['cursoragent@cursor.com'], logins: ['cursor[bot]'], tool: /^cursor\b/i },
  { name: 'Devin', emails: [], logins: ['devin-ai-integration[bot]'], tool: /^devin\b/i },
  { name: 'Google Jules', emails: [], logins: ['google-labs-jules[bot]'], tool: /^(?:google )?jules\b/i },
  { name: 'Gemini', emails: [], logins: ['gemini-code-assist[bot]'], tool: /^(?:google )?gemini\b/i },
  { name: 'Aider', emails: ['noreply@aider.chat'], logins: [], tool: /^aider\b/i },
  { name: 'OpenHands', emails: ['openhands@all-hands.dev'], logins: ['openhands-agent'], tool: /^openhands\b/i },
  { name: 'Amazon Q Developer', emails: [], logins: ['amazon-q-developer[bot]'], tool: /^amazon q\b/i },
].map((agent) => Object.freeze(agent)));

/** Trailer keys whose value is a person or bot identity, `Name <email>`. */
const IDENTITY_KEYS: ReadonlySet<string> = new Set(['co-authored-by', 'co-developed-by']);
/** Trailer keys whose value names the tool that produced the change. */
const TOOL_KEYS: ReadonlySet<string> = new Set(['generated-by', 'assisted-by', 'ai-assisted-by']);

/**
 * Only this many trailing characters of a commit message are read. Trailers sit at the end,
 * and commit messages are untrusted, so a huge one cannot slow the check down.
 */
export const MAX_MESSAGE_CHARS = 64 * 1024;
/** Trailer values longer than this are ignored; no real identity or tool name is this long. */
const MAX_VALUE_CHARS = 320;

/** One `key: value` trailer, with the key lower-cased and continuation lines joined. */
export interface Trailer {
  readonly key: string;
  readonly value: string;
}

/** An agent named by at least one commit. */
export interface AgentMention {
  /** {@link KnownAgent.name}. */
  readonly agent: string;
  /** How many commits name it. */
  readonly commits: number;
}

/** Outcome of {@link analyzeProvenance}. */
export interface ProvenanceReport {
  /** Agents named in trailer blocks, in {@link KNOWN_AGENTS} order. Empty when none is named. */
  readonly agents: readonly AgentMention[];
  /** Commit messages read. */
  readonly commitsChecked: number;
  /** Commits whose trailers name at least one agent. */
  readonly commitsNamingAgent: number;
}

/**
 * Finds which {@link KNOWN_AGENTS} the PR's commit trailers name. Each commit counts once
 * per agent however many trailers name it. Human co-authors and unknown tools are not
 * reported, and nothing from the messages is kept besides the agent names.
 */
export function analyzeProvenance(commitMessages: readonly string[]): ProvenanceReport {
  const counts = new Map<string, number>();
  let commitsNamingAgent = 0;
  for (const message of commitMessages) {
    const named = new Set<string>();
    for (const trailer of trailersOf(message)) {
      const agent = agentFor(trailer);
      if (agent !== undefined) named.add(agent.name);
    }
    if (named.size > 0) commitsNamingAgent++;
    for (const name of named) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const agents = KNOWN_AGENTS.filter((a) => counts.has(a.name)).map((a) => ({ agent: a.name, commits: counts.get(a.name) ?? 0 }));
  return { agents, commitsChecked: commitMessages.length, commitsNamingAgent };
}

/** A trailer line: a token key, optional blanks, a colon. Git accepts the same shape. */
const TRAILER_LINE = /^([A-Za-z0-9][A-Za-z0-9-]{0,99})[ \t]*:[ \t]*(.*)$/;

/**
 * Returns the trailers in the last paragraph of a commit message, following
 * `git interpret-trailers`: the subject paragraph is never a trailer block; lines that start
 * with blanks continue the trailer above; the block counts when every line is a trailer,
 * or when it has a `Signed-off-by:` or `(cherry picked from commit` line and at least a
 * quarter of its lines are trailers. Otherwise there are no trailers.
 */
export function trailersOf(message: string): Trailer[] {
  const text = message.length > MAX_MESSAGE_CHARS ? message.slice(-MAX_MESSAGE_CHARS) : message;
  const lines = text.split(/\r\n|\r|\n/);
  while (lines.length > 0 && isBlank(lines[lines.length - 1] ?? '')) lines.pop();
  let start = lines.length;
  while (start > 0 && !isBlank(lines[start - 1] ?? '')) start--;
  // The subject paragraph is never trailers; a message cut to its tail has lost its subject, though.
  if (start === 0 && text === message) return [];
  const trailers: { key: string; value: string }[] = [];
  let trailerLines = 0;
  let otherLines = 0;
  let recognised = false;
  let previous: { key: string; value: string } | 'other' | undefined;
  for (const line of lines.slice(start)) {
    if (/^[ \t]/.test(line)) {
      // A continuation belongs to the line above: joined to a trailer, or part of a non-trailer line.
      if (previous === undefined || previous === 'other') otherLines++;
      else previous.value += ` ${line}`;
      continue;
    }
    if (line.startsWith('(cherry picked from commit ')) {
      // Git counts its own cherry-pick note as a trailer line, though it has no key.
      recognised = true;
      trailerLines++;
      previous = 'other';
      continue;
    }
    const match = TRAILER_LINE.exec(line);
    if (match === null) {
      otherLines++;
      previous = 'other';
      continue;
    }
    const key = (match[1] ?? '').toLowerCase();
    if (key === 'signed-off-by') recognised = true;
    previous = { key, value: match[2] ?? '' };
    trailers.push(previous);
    trailerLines++;
  }
  const isBlock = trailerLines > 0 && (otherLines === 0 || (recognised && trailerLines * 3 >= otherLines));
  return isBlock ? trailers.map(({ key, value }) => ({ key, value: value.replace(/\s+/g, ' ').trim() })) : [];
}

function isBlank(line: string): boolean {
  return line.trim() === '';
}

/**
 * The agent a trailer names, if any. A tool trailer whose value carries an e-mail address,
 * such as `Assisted-by: Claude Shannon <claude@example.org>`, credits a person or bot, so it is
 * matched like an identity trailer, never by the first word of the name.
 */
function agentFor(trailer: Trailer): KnownAgent | undefined {
  if (trailer.value.length > MAX_VALUE_CHARS) return undefined;
  const isTool = TOOL_KEYS.has(trailer.key);
  if (!isTool && !IDENTITY_KEYS.has(trailer.key)) return undefined;
  const { name, email } = splitIdentity(trailer.value);
  if (isTool && !email.includes('@')) return KNOWN_AGENTS.find((a) => a.tool.test(trailer.value));
  const login = noreplyLogin(email);
  return KNOWN_AGENTS.find(
    (a) =>
      (email !== '' && a.emails.includes(email)) ||
      (login !== undefined && a.logins.includes(login)) ||
      a.logins.includes(name),
  );
}

/** Splits `Name <email>` into a lower-cased name and e-mail address; the address is empty when there is none. */
function splitIdentity(value: string): { name: string; email: string } {
  const open = value.lastIndexOf('<');
  const close = value.indexOf('>', open);
  if (open < 0 || close < 0) return { name: value.trim().toLowerCase(), email: '' };
  return { name: value.slice(0, open).trim().toLowerCase(), email: value.slice(open + 1, close).trim().toLowerCase() };
}

/** The login in a GitHub no-reply address such as `123+octocat@users.noreply.github.com`, lower-cased. */
function noreplyLogin(email: string): string | undefined {
  const match = /^(?:\d+\+)?([^@+\s]+)@users\.noreply\.github\.com$/.exec(email);
  return match?.[1];
}
