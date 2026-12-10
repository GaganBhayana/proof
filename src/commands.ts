import { stripNonProse } from './extract/links.ts';

/** A PRoof command found in a comment. `recheck` reruns the triage on the PR's current head. */
export interface ProofCommand {
  readonly name: 'recheck';
}

/** GitHub's limit on a comment body, in characters. Longer bodies are not parsed. */
export const MAX_COMMENT_LENGTH = 65_536;

const RECHECK_LINE = /^ {0,3}\/proof[ \t]+recheck[ \t]*$/i;
const QUOTE = /^( {0,3})>/;
const RECHECK_PERMISSIONS: ReadonlySet<string> = new Set(['admin', 'maintain', 'write']);

/**
 * Finds the `/proof recheck` command in a comment body, or returns `null`.
 * The command must be alone on its line (case-insensitive, up to three leading spaces, any
 * trailing spaces or tabs) and outside fenced or indented code, inline code, block quotes
 * (including lazy continuation lines) and HTML comments. Anything else, such as
 * `/proof recheck-all` or `/proof recheck now`, is not a command. The body is untrusted:
 * bodies over {@link MAX_COMMENT_LENGTH} characters are ignored and the scan is linear.
 */
export function parseCommand(commentBody: string): ProofCommand | null {
  if (typeof commentBody !== 'string' || commentBody.length > MAX_COMMENT_LENGTH) return null;
  const lines = commentBody.split(/\r?\n/);
  // `stripNonProse` blanks lines inside code fences, indented code and HTML comments, and quote
  // lines too. Swapping each quote marker for a letter keeps real quote lines visible, so a `>`
  // line it still blanks is code or a comment (such as pasted `npm run` output), not a quote.
  const prose = stripNonProse(lines.map((line) => line.replace(QUOTE, '$1q')).join('\n')).split('\n');
  let inQuote = false;
  for (const [index, line] of lines.entries()) {
    const text = withoutCr(line);
    const stripped = withoutCr(prose[index] ?? '');
    if (text.trim() === '') {
      inQuote = false;
      continue;
    }
    if (QUOTE.test(text) && stripped.trim() !== '') {
      inQuote = true;
      continue;
    }
    // A non-blank line right after a quote is a lazy continuation of that quote.
    if (inQuote) continue;
    if (RECHECK_LINE.test(text) && RECHECK_LINE.test(stripped)) return { name: 'recheck' };
  }
  return null;
}

/** Drops the carriage return a body ending in a lone `\r` leaves on its last line. */
function withoutCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/**
 * True when a commenter with this repository permission may run `/proof recheck`:
 * `admin`, `maintain` or `write`, exactly as GitHub spells them. Pass the `permission` or
 * `role_name` field of GitHub's collaborator permission response; any other value,
 * including custom role names and non-strings, is refused.
 */
export function canRecheck(permission: unknown): boolean {
  return typeof permission === 'string' && RECHECK_PERMISSIONS.has(permission);
}
