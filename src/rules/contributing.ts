import type { Evidence } from '../types.ts';
import { parseGitignore, type IgnorePattern } from './gitignore.ts';

/** A rule kind PRoof can check against a PR. */
export type RuleKind = 'issue-required' | 'tests-required' | 'dco-signoff' | 'changelog-entry' | 'no-build-output' | 'single-topic';

/** Kinds of PR a project may exempt from a rule: documentation-only changes and typo fixes. */
export type ExemptionKind = 'docs' | 'typo';

/** A project rule found in CONTRIBUTING.md or the PR template, with the lines that state it. */
export interface TextRule {
  readonly kind: RuleKind;
  /** The sentences that state the rule, first one first; at most {@link MAX_EVIDENCE}. */
  readonly evidence: readonly Evidence[];
  /**
   * PRs the project says the rule does not apply to ("typo fixes don't need an issue"), stated
   * next to the rule. Present only when not empty; see {@link extractContributingRules}.
   */
  readonly exempt?: readonly ExemptionKind[];
  /** The sentence stating each exemption, in the order of `exempt`. */
  readonly exemptEvidence?: readonly Evidence[];
  /**
   * `no-build-output` only: the directory names the rule is limited to ("do not commit `dist/`").
   * Absent when a sentence names build output in general ("never commit generated files").
   */
  readonly dirs?: readonly string[];
}

/** A section of the PR template that the author is expected to fill in. */
export interface TemplateSectionRule {
  readonly kind: 'template-section';
  /** Heading text, for example `Description`. */
  readonly section: string;
  /** The template's text under the heading, trimmed. A PR body that still has it was not filled in. */
  readonly placeholder: string;
  readonly evidence: readonly Evidence[];
}

/** The repository's root `.gitignore`, read at the base commit, as patterns. */
export interface IgnoreFileRule {
  readonly kind: 'ignore-file';
  readonly path: string;
  readonly patterns: readonly IgnorePattern[];
  /** Names the file; the patterns themselves are quoted only when one matches a committed file. */
  readonly evidence: readonly Evidence[];
}

/** Any rule returned by {@link extractContributingRules}. */
export type ContributingRule = TextRule | TemplateSectionRule | IgnoreFileRule;

/** A Markdown file and its repository path. */
export interface SourceDoc {
  readonly path: string;
  readonly text: string;
}

/** The files to read rules from. Any may be missing. */
export interface RuleSources {
  readonly contributing?: SourceDoc;
  readonly prTemplate?: SourceDoc;
  /** The root `.gitignore`, which says what build output the project does not track. */
  readonly gitignore?: SourceDoc;
}

/** Most evidence entries kept per rule. */
export const MAX_EVIDENCE = 3;
/** Quotes in evidence are cut to this many characters. */
export const MAX_QUOTE_LENGTH = 200;
/** Only this much of each file is read, so a huge file cannot slow the check down. */
export const MAX_SOURCE_LENGTH = 200_000;
/** Longer sentences are cut before matching, which keeps the patterns fast on hostile input. */
export const MAX_SENTENCE_LENGTH = 1_000;

/** Every text rule kind, in the order rules are returned. */
export const RULE_KINDS: readonly RuleKind[] = ['issue-required', 'tests-required', 'dco-signoff', 'changelog-entry', 'no-build-output', 'single-topic'];

const REQUIREMENT =
  /\b(?:must|required?|requires|need(?:s)? to|should|please|always|make sure|ensure|every|each|only (?:accept|merge|review)|mandatory|expected to)\b/i;
const NEGATION = new RegExp(
  [
    String.raw`\b(?:not|aren['’]?t|isn['’]?t) (?:required|necessary|needed|mandatory)\b`,
    String.raw`\b(?:do|does)(?: not|n['’]?t) (?:need|have to|require|ask for|expect|enforce)\b`,
    String.raw`\bnever (?:require|need|ask for)\b`,
    String.raw`\bno need\b`,
    String.raw`\boptional\b`,
    String.raw`\bmaintainers? (?:will|handle|update|write|take care|add)\b`,
  ].join('|'),
  'i',
);
/** Clause breaks: "X is optional, but Y must…" states a rule in its second clause. */
const CLAUSE_BREAK = /;|\b(?:but|however|except)\b/i;
/** A short gap of up to four words, so a verb only pairs with a nearby noun. */
const GAP = String.raw`(?:\s+[^\s.]+){0,4}?\s+`;
const PR_CONTEXT =
  /\b(?:pull requests?|PRs?|before (?:you )?(?:start|begin|work|submit|open|send)|link(?:ed)?|reference[sd]?|associated|corresponding|tracking|approved|fixes|closes)\b/i;

const ISSUE = /\bissues?\b|#\d+/i;
const SECURITY = /\b(?:security|vulnerabilit)/i;
const TESTS = new RegExp(
  [
    String.raw`\b(?:add|adds|added|adding|include[sd]?|including|write|writing|written|cover(?:s|ed)?|accompan\w*|come with|update[sd]?)\b${GAP}(?:tests?|test cases?|specs?|coverage)\b`,
    String.raw`\b(?:tests?|test cases?) (?:for|covering)\b`,
    String.raw`\btests? (?:are|is) (?:required|mandatory|expected)\b`,
  ].join('|'),
  'i',
);
const DCO = new RegExp(
  [
    String.raw`\b(?:DCO|Developer Certificate of Origin|Signed-off-by)\b`,
    String.raw`--signoff\b`,
    String.raw`\bgit commit -s\b`,
    String.raw`\bsign(?:ed)?[- ]?off\b${GAP}commits?\b`,
    String.raw`\bcommits?\b${GAP}sign(?:ed)?[- ]?off\b`,
  ].join('|'),
  'i',
);
const CHANGELOG = /\b(?:change ?log|release notes?|changesets?|news (?:entry|fragment)|towncrier)\b/i;
/** `CHANGES.md` and friends; case-sensitive so the word "changes" does not count. */
const CHANGES_FILE = /\bCHANGES(?:\.md|\.rst|\.txt)?\b/;
const CHANGELOG_ACTION = /\b(?:add|update|run|include|create|write|commit)\b/i;
/** Build output named in general: "build artifacts", "generated files", "compiled code". */
const BUILD_OUTPUT_GENERAL =
  /\b(?:build (?:output|outputs|artifacts?|artefacts?|files|products|results?)|(?:generated|compiled|built|bundled|minified|transpiled) (?:files?|code|output|assets|bundles?|javascript|js|css))\b/i;
/** A build directory named as a path (`dist/`) or as "the dist folder". */
const BUILD_DIR = /(?:^|[\s("'“‘])\/?(dist|build|out|lib|bundle|generated|__generated__)\/|\bthe (dist|build|out|lib|bundle|generated) (?:folder|directory|dir)\b/gi;
/** Words that turn "don't … commit" into a request to commit ("don't forget to commit", "never hesitate to include"). */
const REVERSING = String.raw`(?:forget(?:ting)?|hesitate|fail(?:ing)?|neglect(?:ing)?|omit(?:ting)?|skip(?:ping)?|miss(?:ing)?)`;
/**
 * Splits a clause where a new instruction starts (", and", ", then", "and always"), so the wording
 * that forbids committing must name build output in the same part: "do not commit secrets, and
 * always commit the generated files" states no build-output rule.
 */
const BUILD_PART_BREAK = /,\s*(?:and|then|so|or|while)\b|\b(?:and|then)\s+(?:always|please|remember|make sure|be sure|do)\b/i;
/** Wording that forbids adding something to the repository, before or after what it names. */
const DONT_COMMIT = new RegExp(
  [
    String.raw`\b(?:do not|don['’]t|never|must not|mustn['’]t|should not|shouldn['’]t|avoid|refrain from)\s+(?:(?!${REVERSING}\b)[\w'’]+\s+){0,2}?(?:commit|committing|check(?:ing)? in|push|pushing|includ(?:e|ing))\b`,
    String.raw`\b(?:is|are|be)\s+(?:not|never)\s+(?:to be\s+)?(?:committed|checked in|tracked)\b`,
    String.raw`\b(?:must|should|shall|will|can)\s*(?:not|never|n['’]t)\s+be\s+(?:committed|checked in|tracked)\b`,
    String.raw`\b(?:shouldn['’]t|mustn['’]t|won['’]t|can['’]t)\s+be\s+(?:committed|checked in|tracked)\b`,
  ].join('|'),
  'i',
);

/** The parts of a clause that forbid committing build output, in general or by directory. */
function buildParts(clause: string): string[] {
  return clause.split(BUILD_PART_BREAK).filter((p) => DONT_COMMIT.test(p) && (BUILD_OUTPUT_GENERAL.test(p) || buildDirs(p).length > 0));
}

/** The build directories a sentence names, lowercased and without duplicates. */
function buildDirs(sentence: string): string[] {
  const dirs = [...sentence.matchAll(BUILD_DIR)].map((m) => (m[1] ?? m[2] ?? '').toLowerCase());
  return [...new Set(dirs.filter((d) => d !== ''))];
}

const SINGLE_TOPIC = new RegExp(
  [
    String.raw`\bone (?:thing|change|topic|feature|fix|concern|issue|logical change) (?:per|in each|at a time)\b`,
    String.raw`\bsingle (?:topic|purpose|concern|logical change|feature|change)\b`,
    String.raw`\bunrelated changes\b`,
    String.raw`\bfocused\b`,
    String.raw`\bseparate (?:PRs|pull requests)\b`,
    String.raw`\bsplit (?:\w+ )?(?:changes|PRs|pull requests)\b`,
  ].join('|'),
  'i',
);

/** Rule kinds a project may exempt docs or typo PRs from. Sign-off is a legal statement, so never. */
const EXEMPTABLE: ReadonlySet<RuleKind> = new Set(['issue-required', 'tests-required', 'changelog-entry']);
/** How far, in sentences of the same section, an exemption may sit from a sentence stating the rule. */
export const EXEMPTION_DISTANCE = 3;

/** What each exemption kind covers, as written in CONTRIBUTING files. */
const EXEMPTION_SUBJECT: Readonly<Record<ExemptionKind, RegExp>> = {
  typo: /\b(?:typos?|misspell\w*|spelling (?:mistakes?|errors?|fix(?:es)?))\b/i,
  docs: new RegExp(
    [
      String.raw`\b(?:docs?|documentation)(?:[- ]only)?\s+(?:changes?|fix(?:es)?|updates?|edits?|improvements?|PRs?|pull requests?|contributions?)\b`,
      String.raw`\bchanges?\s+(?:to|in)\s+(?:the\s+)?(?:docs|documentation)\b`,
      String.raw`\b(?:docs?|documentation)[- ]only\b`,
    ].join('|'),
    'i',
  ),
};
/** The thing a rule asks for, which an exemption sentence must name. */
const RULE_SUBJECT: Readonly<Partial<Record<RuleKind, (sentence: string) => boolean>>> = {
  'issue-required': (s) => ISSUE.test(s),
  'tests-required': (s) => /\b(?:tests?|test cases?|specs?|coverage)\b/i.test(s),
  'changelog-entry': (s) => CHANGELOG.test(s) || CHANGES_FILE.test(s),
};
/** Wording that lifts a requirement wherever it sits: "welcome without an issue", "exempt", "does not apply to typo fixes". */
const EXEMPTION_FORM = new RegExp(
  [
    String.raw`\bwithout\b`,
    String.raw`\bexempt\b`,
    String.raw`\b(?:do|does)(?: not|n['’]?t) apply\b`,
    String.raw`\b(?:need|needs|require|requires)\s+no\b`,
  ].join('|'),
  'i',
);
/**
 * Wording that sets an exception, which must name the typo or docs PRs after it: "except typo fixes",
 * "unless they only fix typos", "anything larger than a typo". "Typo fixes need an issue unless a
 * maintainer says otherwise" names no exception for typo fixes, so it lifts nothing.
 */
const EXCEPTION_CLAUSE = new RegExp(
  [
    String.raw`\bexcept\b`,
    String.raw`\bunless\b`,
    String.raw`\bother than\b`,
    String.raw`\bapart from\b`,
    String.raw`\bexcluding\b`,
    String.raw`\b(?:larger|bigger|more)\b[^.]{0,20}?\bthan\b`,
    String.raw`\bbeyond\b`,
  ].join('|'),
  'gi',
);
/**
 * Wording that keeps the rule for typo or docs PRs: "even typo fixes", "typo fixes included",
 * "not … without an issue", "typo fixes without an issue will be closed" or "… will not be merged",
 * "without exception".
 */
const NOT_EXEMPT = new RegExp(
  [
    String.raw`\b(?:even|too|also|as well|still|regardless|includ(?:e|es|ed|ing)|no exceptions?|without (?:any )?exceptions?|not exempt|closed|rejected|declined|refused|ignored)\b`,
    String.raw`\bwithout\b[^.,;:]{0,60}?(?:\b(?:not|never|cannot)\b|n['’]t\b)`,
    String.raw`\b(?:not|never|no longer)\s+(?:[\w'’]+\s+){0,4}without\b`,
    String.raw`n['’]t\s+(?:[\w'’]+\s+){0,4}without\b`,
  ].join('|'),
  'i',
);

/**
 * How each rule kind is recognised in one sentence. `implied` is true for PR template
 * checklist items, which state a requirement without words like "must".
 */
const MATCHERS: Readonly<Record<RuleKind, (sentence: string, implied: boolean) => boolean>> = {
  'issue-required': (s, implied) =>
    ISSUE.test(s) && PR_CONTEXT.test(s) && !SECURITY.test(s) && (implied || REQUIREMENT.test(s)),
  'tests-required': (s, implied) => TESTS.test(s) && (implied || REQUIREMENT.test(s)),
  'dco-signoff': (s) => DCO.test(s),
  'changelog-entry': (s, implied) =>
    (CHANGELOG.test(s) || CHANGES_FILE.test(s)) && (implied || REQUIREMENT.test(s) || CHANGELOG_ACTION.test(s)),
  'no-build-output': (s) => buildParts(s).length > 0,
  'single-topic': (s) => SINGLE_TOPIC.test(s),
};

/**
 * Reads CONTRIBUTING.md and the PR template and returns the rules PRoof can check:
 * issue required, tests required, DCO sign-off, changelog entry, no committed build output
 * ("do not commit `dist/`", "never commit generated files"), one topic per PR, and one
 * `template-section` rule per template heading (headings marked optional are skipped).
 * A root `.gitignore` with at least one usable pattern adds an `ignore-file` rule last.
 * Detection is by pattern, clause by clause (clauses split at `;`, "but", "however" and
 * "except"); negated clauses ("tests are not required") do not count, and evidence quotes the
 * whole sentence. Code blocks and, in CONTRIBUTING.md, HTML comments are ignored. In the PR
 * template, comments and checklist items count, since authors see them while filling it in,
 * and a checklist item implies the requirement. Text rules come first, in {@link RULE_KINDS} order.
 */
export function extractContributingRules(sources: RuleSources): ContributingRule[] {
  const sentences = [
    ...(sources.contributing ? readSentences(sources.contributing, false) : []),
    ...(sources.prTemplate ? readSentences(sources.prTemplate, true) : []),
  ];
  const rules: ContributingRule[] = [];
  for (const kind of RULE_KINDS) {
    const stating = sentences.filter((s) => states(kind, s));
    const evidence = stating.slice(0, MAX_EVIDENCE).map((s) => toEvidence(s, `states the ${kind} rule`));
    if (evidence.length > 0) rules.push({ kind, evidence, ...exemptions(kind, stating, sentences), ...(kind === 'no-build-output' ? scopeOf(stating) : {}) });
  }
  if (sources.prTemplate) rules.push(...templateSections(sources.prTemplate));
  if (sources.gitignore) {
    const patterns = parseGitignore(sources.gitignore.text.slice(0, MAX_SOURCE_LENGTH));
    const { path } = sources.gitignore;
    const evidence = [{ note: `${path} lists ${patterns.length} ignore pattern${patterns.length === 1 ? '' : 's'}`, file: path }];
    if (patterns.length > 0) rules.push({ kind: 'ignore-file', path, patterns, evidence });
  }
  return rules;
}

/**
 * The directories a `no-build-output` rule covers: none (all build output) when any sentence names
 * build output in general, else the build directories the sentences name in the clauses that forbid it.
 */
function scopeOf(stating: readonly Sentence[]): { dirs?: string[] } {
  const clauses = stating.flatMap((s) => s.text.split(CLAUSE_BREAK).filter((c) => !NEGATION.test(c)).flatMap(buildParts));
  if (clauses.some((c) => BUILD_OUTPUT_GENERAL.test(c))) return {};
  const dirs = [...new Set(clauses.flatMap(buildDirs))];
  return dirs.length > 0 ? { dirs } : {};
}

/**
 * Exemptions for a rule: a sentence in the same file and section, at most {@link EXEMPTION_DISTANCE}
 * sentences from one that states the rule (or that sentence itself), which names typo fixes or
 * documentation changes, names what the rule asks for and lifts it ("small typo fixes are welcome
 * without an issue", "open an issue for anything larger than a typo", "documentation changes do not
 * require tests"); an exception word ("except", "unless", "larger than") must come before the typo or
 * docs wording it excepts. A nearby sentence that keeps the rule for them ("even typo fixes need an
 * issue", "typo fixes without an issue will not be merged") cancels that kind. Other wording keeps
 * the rule.
 */
function exemptions(
  kind: RuleKind,
  stating: readonly Sentence[],
  sentences: readonly Sentence[],
): { exempt?: ExemptionKind[]; exemptEvidence?: Evidence[] } {
  const subject = RULE_SUBJECT[kind];
  if (!EXEMPTABLE.has(kind) || subject === undefined) return {};
  const near = sentences.filter((s) =>
    stating.some((r) => r.path === s.path && r.section === s.section && Math.abs(r.index - s.index) <= EXEMPTION_DISTANCE),
  );
  const exempt: ExemptionKind[] = [];
  const exemptEvidence: Evidence[] = [];
  for (const what of ['typo', 'docs'] as const) {
    const about = near.filter((s) => EXEMPTION_SUBJECT[what].test(s.text) && subject(s.text));
    if (about.some((s) => NOT_EXEMPT.test(s.text))) continue;
    const found = about.find((s) => EXEMPTION_FORM.test(s.text) || NEGATION.test(s.text) || namesException(s.text, EXEMPTION_SUBJECT[what]));
    if (found === undefined) continue;
    exempt.push(what);
    exemptEvidence.push(toEvidence(found, `exempts ${what === 'typo' ? 'typo fixes' : 'documentation changes'} from the ${kind} rule`));
  }
  return exempt.length > 0 ? { exempt, exemptEvidence } : {};
}

/** True when an exception clause ("except", "unless", "larger than") names the subject after it. */
function namesException(text: string, subject: RegExp): boolean {
  for (const match of text.matchAll(EXCEPTION_CLAUSE)) {
    if (subject.test(text.slice(match.index + match[0].length))) return true;
  }
  return false;
}

/** True when one clause of the sentence states the rule and is not negated. */
function states(kind: RuleKind, sentence: Sentence): boolean {
  return sentence.text
    .split(CLAUSE_BREAK)
    .some((clause) => !NEGATION.test(clause) && MATCHERS[kind](clause, sentence.implied));
}

interface Sentence {
  readonly path: string;
  readonly line: number;
  /** Position among the file's sentences, and the number of headings before it. */
  readonly index: number;
  readonly section: number;
  readonly text: string;
  /** True for PR template checklist items, which imply a requirement. */
  readonly implied: boolean;
}

interface Part {
  readonly text: string;
  readonly line: number;
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t#]*$/;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const TASK_ITEM = /^ {0,3}[-*+][ \t]+\[[ xX]\][ \t]+/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** A setext heading underline or a thematic break: ends the current block. */
const UNDERLINE = /^ {0,3}(?:=+|-+|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})[ \t]*$/;

/**
 * Splits a Markdown file into sentences with their 1-based line numbers.
 * Paragraph lines are joined first, so a sentence wrapped over lines is still one sentence.
 */
function readSentences(doc: SourceDoc, isTemplate: boolean): Sentence[] {
  const lines = proseLines(doc.text, isTemplate);
  const out: Sentence[] = [];
  let block: Part[] = [];
  let implied = false;
  let section = 0;
  const flush = (): void => {
    if (block.length > 0) {
      for (const s of splitSentences(doc.path, block, implied)) out.push({ ...s, index: out.length, section });
    }
    block = [];
    implied = false;
  };
  lines.forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === '' || UNDERLINE.test(raw)) return flush();
    const heading = HEADING.exec(raw);
    if (heading) {
      flush();
      section += 1;
      block = [{ text: heading[2] ?? '', line }];
      return flush();
    }
    if (LIST_ITEM.test(raw)) {
      flush();
      implied = isTemplate && TASK_ITEM.test(raw);
      block.push({ text: raw.replace(TASK_ITEM, '').replace(LIST_ITEM, ''), line });
      return;
    }
    block.push({ text: raw.trim(), line });
  });
  flush();
  return out;
}

/**
 * Splits one joined block at sentence ends: `.`, `!` or `?` followed by space and a capital,
 * except after `e.g.`, `i.e.`, `etc.`, `vs.` and `cf.`.
 */
function splitSentences(path: string, parts: readonly Part[], implied: boolean): Omit<Sentence, 'index' | 'section'>[] {
  const starts: number[] = [];
  let joined = '';
  for (const part of parts) {
    if (joined !== '') joined += ' ';
    starts.push(joined.length);
    joined += part.text.trim();
  }
  const out: Omit<Sentence, 'index' | 'section'>[] = [];
  for (const match of joined.matchAll(/\S.*?(?:(?<!\b(?:e\.g|i\.e|etc|vs|cf))[.!?](?=\s+["'(`[]?[A-Z])|$)/g)) {
    const text = match[0].replace(/`/g, '').trim().slice(0, MAX_SENTENCE_LENGTH);
    if (text === '') continue;
    let partIndex = 0;
    while (partIndex + 1 < starts.length && (starts[partIndex + 1] ?? Infinity) <= match.index) partIndex += 1;
    out.push({ path, line: parts[partIndex]?.line ?? 1, text, implied });
  }
  return out;
}

/**
 * Returns the file's lines with fenced code blanked. HTML comments are blanked too,
 * unless `keepComments`, in which case only the comment markers are removed.
 * Line count is kept, so line numbers stay right.
 */
function proseLines(text: string, keepComments: boolean): string[] {
  const capped = text.length > MAX_SOURCE_LENGTH ? text.slice(0, MAX_SOURCE_LENGTH) : text;
  const uncommented = capped.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) =>
    keepComments ? comment.replace(/<!--|-->/g, (m) => ' '.repeat(m.length)) : comment.replace(/[^\n]/g, ' '),
  );
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of uncommented.split(/\r?\n/)) {
    const run = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (run !== undefined && run[0] === fence[0] && run.length >= fence.length && line.trim() === run) fence = undefined;
      out.push('');
    } else if (run !== undefined) {
      fence = run;
      out.push('');
    } else out.push(line);
  }
  return out;
}

/** One `template-section` rule per ATX heading in the PR template, except headings marked optional. */
function templateSections(doc: SourceDoc): TemplateSectionRule[] {
  const original = doc.text.slice(0, MAX_SOURCE_LENGTH).split(/\r?\n/);
  const visible = proseLines(doc.text, false);
  const headings: { line: number; title: string }[] = [];
  visible.forEach((raw, index) => {
    const match = HEADING.exec(raw);
    if (match && (match[2] ?? '').trim() !== '') headings.push({ line: index + 1, title: (match[2] ?? '').trim() });
  });
  return headings
    .map((heading, i) => {
      const end = headings[i + 1]?.line ?? original.length + 1;
      return { ...heading, placeholder: original.slice(heading.line, end - 1).join('\n').trim() };
    })
    .filter((heading) => !/\boptional\b/i.test(heading.title))
    .map((heading) => ({
      kind: 'template-section' as const,
      section: heading.title,
      placeholder: heading.placeholder,
      evidence: [
        toEvidence({ path: doc.path, line: heading.line, text: heading.title }, 'has a section to fill in'),
      ],
    }));
}

function toEvidence(sentence: Pick<Sentence, 'path' | 'line' | 'text'>, what: string): Evidence {
  return {
    note: `${sentence.path} line ${sentence.line} ${what}`,
    file: sentence.path,
    line: sentence.line,
    quote: cut(sentence.text),
  };
}

/** Cuts text to {@link MAX_QUOTE_LENGTH} without splitting a surrogate pair. */
function cut(text: string): string {
  if (text.length <= MAX_QUOTE_LENGTH) return text;
  const chars = Array.from(text.slice(0, MAX_QUOTE_LENGTH));
  if (chars.length > 0 && /[\uD800-\uDBFF]$/.test(chars[chars.length - 1] ?? '')) chars.pop();
  return `${chars.join('')}…`;
}
