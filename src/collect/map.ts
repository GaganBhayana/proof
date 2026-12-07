import { err, ok } from 'forge-core';
import { extractLinkedIssues } from '../extract/links.ts';
import type { StepResult } from '../pipeline.ts';
import type { SourceDoc } from '../rules/contributing.ts';
import type { AuthorAssociation, CheckOutcome, IssueSnapshot, LinkedIssueRef, PrAuthor, PrFile, PrSnapshot } from '../types.ts';

/**
 * Pure mapping from GitHub REST responses to PRoof snapshots. The fetching lives elsewhere;
 * these functions only check the shape of what came back. Every string in a payload is
 * untrusted (titles, bodies, file names, patches, check names), so error messages name the
 * field and the type found, never the value.
 */

/** The repository a PR or issue belongs to. */
export interface RepoRef {
  readonly owner: string;
  readonly repo: string;
}

/** Raw responses for one PR. Paged endpoints are passed as the list of pages, in order. */
export interface PullPayloads {
  /** The repository the event came from; the PR's base repository must match it. */
  readonly repo: RepoRef;
  /** The PR number that was requested; the payload's number must match it. */
  readonly number: number;
  /** `GET /repos/{owner}/{repo}/pulls/{number}`. */
  readonly pull: unknown;
  /** Pages of `GET .../pulls/{number}/files`; each page is an array. */
  readonly filePages: readonly unknown[];
  /** Pages of `GET .../pulls/{number}/commits`; each page is an array, oldest commit first. */
  readonly commitPages: readonly unknown[];
  /** Pages of `GET .../commits/{head_sha}/check-runs`; each page has a `check_runs` array. */
  readonly checkRunPages: readonly unknown[];
  /**
   * Pages of `GET .../commits/{head_sha}/status` (combined commit status), when fetched; each
   * page has a `statuses` array. GitHub pages the statuses like the other list endpoints.
   */
  readonly statusPages?: readonly unknown[];
  /**
   * How many PRs the author has opened in this repository, this one included, when known
   * (for example from a search). Without it, first-time status falls back to `author_association`.
   */
  readonly authorPrCount?: number;
}

/** Most files kept, matching the most GitHub's files endpoint returns for one PR. */
export const MAX_FILES = 3000;
/** Most commit messages kept, matching the most GitHub's commits endpoint returns for one PR. */
export const MAX_COMMITS = 250;
/** Most check outcomes kept (check runs and statuses together). */
export const MAX_CHECKS = 1000;
/** Largest repository file decoded, in bytes; GitHub only inlines content up to 1 MB. */
export const MAX_CONTENT_BYTES = 1_000_000;

const ASSOCIATIONS: readonly AuthorAssociation[] = ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE'];
const FILE_STATUSES: readonly PrFile['status'][] = ['added', 'modified', 'removed', 'renamed', 'copied', 'changed', 'unchanged'];
const CONCLUSIONS: readonly CheckOutcome['conclusion'][] = ['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required'];
const STATUS_STATES: Readonly<Record<string, CheckOutcome['conclusion']>> = { success: 'success', failure: 'failure', error: 'failure', pending: 'pending' };
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Base64 with optional line breaks; padding only at the end, since Node stops decoding at the first `=`. */
const BASE64 = /^[A-Za-z0-9+/\r\n]*(?:=[\r\n]*){0,2}$/;

/**
 * Builds a {@link PrSnapshot} from the PR, its files, commits and CI results.
 * - Linked issues are extracted from the title and body (see `extractLinkedIssues`).
 * - The author is a bot when GitHub says `type: "Bot"` or the login ends in `[bot]`.
 * - An `author_association` GitHub adds later (such as `MANNEQUIN`) is read as `NONE`.
 * - First-time status comes from `authorPrCount` when given (at most one PR, or none yet
 *   indexed), otherwise from `FIRST_TIME_CONTRIBUTOR` or `FIRST_TIMER`.
 * - Files and commits beyond {@link MAX_FILES} and {@link MAX_COMMITS} are dropped.
 */
export function mapPullRequest(payloads: PullPayloads): StepResult<PrSnapshot> {
  return attempt(() => {
    const pull = record(payloads.pull, 'pull');
    const baseRepo = text(record(record(pull['base'], 'pull.base')['repo'], 'pull.base.repo')['full_name'], 'pull.base.repo.full_name');
    const { owner, repo } = payloads.repo;
    if (baseRepo.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) invalid('pull.base.repo.full_name', 'does not match the repository the event came from');
    const title = text(pull['title'], 'pull.title');
    const body = optionalText(pull['body'], 'pull.body');
    const labels = list(pull['labels'], 'pull.labels').map((label, i) => labelName(label, `pull.labels[${i}]`));
    const number = issueNumber(pull['number'], 'pull.number');
    if (number !== payloads.number) invalid('pull.number', 'is not the pull request that was asked for');
    const linkedIssues: LinkedIssueRef[] = extractLinkedIssues({ title, body }, { owner, repo });
    return {
      owner,
      repo,
      number,
      title,
      body,
      author: author(pull, payloads.authorPrCount),
      baseSha: sha(record(pull['base'], 'pull.base')['sha'], 'pull.base.sha'),
      headSha: sha(record(pull['head'], 'pull.head')['sha'], 'pull.head.sha'),
      files: pages(payloads.filePages, 'files', (page, path) => list(page, path)).slice(0, MAX_FILES).map((f, i) => file(f, `files[${i}]`)),
      labels,
      linkedIssues,
      checks: checkOutcomes(payloads.checkRunPages, payloads.statusPages),
      commitMessages: pages(payloads.commitPages, 'commits', (page, path) => list(page, path))
        .slice(0, MAX_COMMITS)
        .map((c, i) => text(record(record(c, `commits[${i}]`)['commit'], `commits[${i}].commit`)['message'], `commits[${i}].commit.message`)),
    };
  });
}

/**
 * Builds an {@link IssueSnapshot} from `GET /repos/{owner}/{repo}/issues/{number}`.
 * The payload's number must be the one asked for, so a mixed-up response is never scored
 * against the wrong issue. Pull requests come back from this endpoint too and are kept.
 */
export function mapIssue(payload: unknown, ref: RepoRef & { readonly number: number }): StepResult<IssueSnapshot> {
  return attempt(() => {
    const issue = record(payload, 'issue');
    const number = issueNumber(issue['number'], 'issue.number');
    if (number !== ref.number) invalid('issue.number', 'is not the issue that was asked for');
    const state = issue['state'];
    if (state !== 'open' && state !== 'closed') invalid('issue.state', 'must be "open" or "closed"');
    return {
      owner: ref.owner,
      repo: ref.repo,
      number,
      title: text(issue['title'], 'issue.title'),
      body: optionalText(issue['body'], 'issue.body'),
      state,
      labels: list(issue['labels'], 'issue.labels').map((label, i) => labelName(label, `issue.labels[${i}]`)),
    };
  });
}

/**
 * Decodes a file from `GET /repos/{owner}/{repo}/contents/{path}` (for CONTRIBUTING.md or the
 * PR template). Directories, symlinks, submodules and files too large for GitHub to inline are
 * errors. Bytes that are not valid UTF-8 become U+FFFD; a leading byte-order mark is dropped.
 */
export function mapFileContent(payload: unknown): StepResult<SourceDoc> {
  return attempt(() => {
    if (Array.isArray(payload)) invalid('content', 'is a directory, not a file');
    const content = record(payload, 'content');
    if (content['type'] !== 'file') invalid('content.type', 'must be "file"');
    const path = text(content['path'], 'content.path');
    if (content['encoding'] !== 'base64') invalid('content.encoding', 'must be "base64"; the file may be too large to inline');
    const encoded = text(content['content'], 'content.content');
    // Base64 with GitHub's line breaks is under twice the decoded size; reject far larger text before decoding.
    if (encoded.length > 2 * MAX_CONTENT_BYTES) invalid('content.content', `is over ${MAX_CONTENT_BYTES} bytes`);
    if (!BASE64.test(encoded) || encoded.replace(/[\r\n]/g, '').length % 4 !== 0) invalid('content.content', 'is not base64');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > MAX_CONTENT_BYTES) invalid('content.content', `is over ${MAX_CONTENT_BYTES} bytes`);
    const decoded = new TextDecoder('utf-8').decode(bytes);
    return { path, text: decoded };
  });
}

/**
 * Maps check runs and the combined commit status pages to {@link CheckOutcome}s, check runs first.
 * A check run that has not completed, or has no conclusion yet, is `pending`; GitHub's
 * `stale` and any conclusion it adds later are `neutral`. Status `error` counts as `failure`.
 * At most {@link MAX_CHECKS} outcomes are kept.
 */
function checkOutcomes(checkRunPages: readonly unknown[], statusPages: readonly unknown[] = []): CheckOutcome[] {
  const runs = pages(checkRunPages, 'checkRuns', (page, path) => list(record(page, path)['check_runs'], `${path}.check_runs`));
  const out: CheckOutcome[] = runs.map((r, i) => {
    const run = record(r, `checkRuns[${i}]`);
    const name = text(run['name'], `checkRuns[${i}].name`);
    const conclusion = run['conclusion'];
    if (run['status'] !== 'completed' || conclusion === null || conclusion === undefined) return { name, conclusion: 'pending' };
    if (typeof conclusion !== 'string') invalid(`checkRuns[${i}].conclusion`, `must be a string or null, got ${kind(conclusion)}`);
    return { name, conclusion: CONCLUSIONS.find((c) => c === conclusion) ?? 'neutral' };
  });
  const statuses = pages(statusPages, 'status', (page, path) => list(record(page, path)['statuses'], `${path}.statuses`));
  statuses.forEach((s, i) => {
    const status = record(s, `statuses[${i}]`);
    const state = text(status['state'], `statuses[${i}].state`);
    const conclusion = Object.hasOwn(STATUS_STATES, state) ? STATUS_STATES[state] : undefined;
    if (conclusion === undefined) invalid(`statuses[${i}].state`, 'must be one of success, failure, error, pending');
    out.push({ name: text(status['context'], `statuses[${i}].context`), conclusion });
  });
  return out.slice(0, MAX_CHECKS);
}

function author(pull: Record<string, unknown>, prCount: number | undefined): PrAuthor {
  const user = record(pull['user'], 'pull.user');
  const login = text(user['login'], 'pull.user.login');
  if (login === '') invalid('pull.user.login', 'must not be empty');
  const reported = pull['author_association'];
  if (typeof reported !== 'string') invalid('pull.author_association', `must be a string, got ${kind(reported)}`);
  const association = ASSOCIATIONS.find((a) => a === reported) ?? 'NONE';
  if (prCount !== undefined && (!Number.isSafeInteger(prCount) || prCount < 0)) invalid('authorPrCount', 'must be a whole number, 0 or more');
  const isFirstTime = prCount !== undefined ? prCount <= 1 : association === 'FIRST_TIME_CONTRIBUTOR' || association === 'FIRST_TIMER';
  return { login, association, isFirstTime, isBot: user['type'] === 'Bot' || login.endsWith('[bot]') };
}

function file(value: unknown, path: string): PrFile {
  const f = record(value, path);
  const status = text(f['status'], `${path}.status`);
  const mapped: PrFile = {
    path: text(f['filename'], `${path}.filename`),
    status: FILE_STATUSES.find((s) => s === status) ?? 'changed',
    additions: count(f['additions'], `${path}.additions`),
    deletions: count(f['deletions'], `${path}.deletions`),
  };
  if (mapped.path === '') invalid(`${path}.filename`, 'must not be empty');
  const patch = f['patch'];
  const previous = f['previous_filename'];
  return {
    ...mapped,
    ...(patch === undefined || patch === null ? {} : { patch: text(patch, `${path}.patch`) }),
    ...(previous === undefined || previous === null ? {} : { previousPath: text(previous, `${path}.previous_filename`) }),
  };
}

/** Issue labels may be strings or objects with a `name`; PR labels are objects. */
function labelName(value: unknown, path: string): string {
  return typeof value === 'string' ? value : text(record(value, path)['name'], `${path}.name`);
}

/** Flattens a paged response, reading each page with `read`. */
function pages(values: readonly unknown[], name: string, read: (page: unknown, path: string) => readonly unknown[]): unknown[] {
  return values.flatMap((page, i) => read(page, `${name} page ${i + 1}`));
}

/** Marks a payload as malformed. Only {@link attempt} catches it. */
class Invalid extends Error {}

function invalid(path: string, message: string): never {
  throw new Invalid(`${path} ${message}`);
}

/** Runs a mapping, turning a malformed payload into an error result. Other errors are bugs and propagate. */
function attempt<T>(map: () => T): StepResult<T> {
  try {
    return ok(map());
  } catch (error) {
    if (error instanceof Invalid) return err(`Unexpected GitHub response: ${error.message}`);
    throw error;
  }
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(path, `must be an object, got ${kind(value)}`);
  return value as Record<string, unknown>;
}

function list(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) invalid(path, `must be an array, got ${kind(value)}`);
  return value;
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string') invalid(path, `must be a string, got ${kind(value)}`);
  return value;
}

/** GitHub sends `null` for an empty PR or issue body. */
function optionalText(value: unknown, path: string): string {
  return value === null || value === undefined ? '' : text(value, path);
}

function count(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(path, `must be a whole number, 0 or more, got ${kind(value)}`);
  return value;
}

function issueNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalid(path, `must be a positive whole number, got ${kind(value)}`);
  return value;
}

function sha(value: unknown, path: string): string {
  if (typeof value !== 'string' || !SHA.test(value)) invalid(path, 'must be a 40- or 64-character lowercase hex commit id');
  return value;
}

/** Names a value's type for an error message without echoing untrusted content. */
function kind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'number' && !Number.isSafeInteger(value) ? 'a non-integer number' : typeof value;
}
