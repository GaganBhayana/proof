import { classifyPath } from '../checks/scope.ts';
import type { CheckResult, Evidence, PrFile } from '../types.ts';
import type { IgnoreFileRule, TextRule } from './contributing.ts';
import { ignoredBy, type MatchBudget } from './gitignore.ts';

/** Id of the committed-build-output rule result. */
export const BUILD_OUTPUT_ID = 'rules.no-build-output';
/** Most committed files listed as evidence. */
const MAX_FILES = 5;
/** Ignore lines are quoted up to this many characters. */
const MAX_QUOTE = 120;

/** Statuses of a path the base commit does not track; Git ignore rules never apply to tracked files. */
const NEW_PATH: ReadonlySet<PrFile['status']> = new Set(['added', 'renamed', 'copied']);

/** Points the rule removes before scoring replaces them with `weights.buildOutput`. */
const VIOLATION_POINTS = -5;

/**
 * Checks that the PR commits no build output the project does not track: changed or added files the
 * scope check calls `generated` (under `dist/`, `build/`, minified bundles, source maps and so on)
 * that the root `.gitignore` ignores, or that a CONTRIBUTING sentence forbids (`stated`, limited to
 * the directories it names, if any). Removing such files is fine. The `.gitignore` counts only for
 * paths the base commit does not track (added, renamed or copied): Git ignores untracked files only,
 * so a tracked file that matches an ignore line is one the project keeps. Evidence quotes the ignore
 * line or sentence, then lists the files.
 *
 * Returns a result whenever CONTRIBUTING states the rule; with only a `.gitignore`, only when the PR
 * breaks it, so a repository's ignore file alone adds no line to every card.
 */
export function checkBuildOutput(files: readonly PrFile[], stated?: TextRule, ignore?: IgnoreFileRule): CheckResult | undefined {
  if (stated === undefined && ignore === undefined) return undefined;
  const generated = files.filter((f) => f.status !== 'removed' && f.status !== 'unchanged' && classifyPath(f.path) === 'generated');
  const ruleEvidence: Evidence[] = [];
  const committed: string[] = [];
  const quoted = new Set<number>();
  const budget: MatchBudget = { steps: 0 };
  let byText = false;
  for (const file of generated) {
    const pattern = ignore === undefined || !NEW_PATH.has(file.status) ? undefined : ignoredBy(ignore.patterns, file.path, budget);
    if (pattern !== undefined && ignore !== undefined) {
      committed.push(file.path);
      if (!quoted.has(pattern.line)) {
        quoted.add(pattern.line);
        ruleEvidence.push({ note: `${ignore.path} line ${pattern.line} ignores this build output`, file: ignore.path, line: pattern.line, quote: cut(pattern.text) });
      }
    } else if (stated !== undefined && covers(stated, file.path)) {
      committed.push(file.path);
      byText = true;
    }
  }
  if (committed.length === 0) {
    if (stated === undefined) return undefined;
    return { id: BUILD_OUTPUT_ID, passed: true, points: 0, message: 'The PR commits no build output.', evidence: stated.evidence };
  }
  const evidence = [...(byText && stated ? stated.evidence : []), ...ruleEvidence.slice(0, MAX_FILES), ...fileEvidence(committed)];
  const count = `${committed.length} generated file${committed.length === 1 ? '' : 's'}`;
  return {
    id: BUILD_OUTPUT_ID,
    passed: false,
    points: VIOLATION_POINTS,
    message: `The project does not track build output, but the PR commits ${count}; leave them out and let the build make them.`,
    evidence,
  };
}

/** True when a CONTRIBUTING rule covers the path: any build output, or a directory it names. */
function covers(rule: TextRule, path: string): boolean {
  if (rule.dirs === undefined) return true;
  const dirs = path.split('/').slice(0, -1).map((d) => d.toLowerCase());
  return dirs.some((d) => rule.dirs?.includes(d) === true);
}

function fileEvidence(paths: readonly string[]): Evidence[] {
  const listed: Evidence[] = paths.slice(0, MAX_FILES).map((file) => ({ note: 'Build output committed', file }));
  if (paths.length > MAX_FILES) listed.push({ note: `and ${paths.length - MAX_FILES} more build output files` });
  return listed;
}

/** Cuts untrusted text to {@link MAX_QUOTE} characters without splitting a surrogate pair. */
function cut(text: string): string {
  if (text.length <= MAX_QUOTE) return text;
  let end = MAX_QUOTE;
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
  return `${text.slice(0, end)}…`;
}
