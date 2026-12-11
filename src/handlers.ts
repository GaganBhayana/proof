import { err, type Logger } from 'forge-core';
import type { IssueCommentEvent, PullRequestEvent, WebhookEvent } from 'forge-core/github';
import { canRecheck, parseCommand } from './commands.ts';
import type { PipelineResult, StepResult } from './pipeline.ts';

/** The `pull_request` actions that (re)run the triage. Others, such as `closed` or `labeled`, are ignored. */
export const TRIAGE_ACTIONS: readonly string[] = Object.freeze(['opened', 'synchronize', 'reopened', 'edited']);

/** One PR to triage, taken from a verified webhook delivery. */
export interface TriageTarget {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  /** The App installation that sent the delivery; `undefined` for a plain repository webhook. */
  readonly installationId: number | undefined;
  /** What asked for the run: a PR event or a `/proof recheck` comment. */
  readonly trigger: 'pull_request' | 'recheck';
  /** The delivery ID (`x-github-delivery`), for logs. */
  readonly deliveryId: string;
}

/** Whose permission to look up before a recheck. */
export interface PermissionQuery {
  readonly owner: string;
  readonly repo: string;
  readonly login: string;
  readonly installationId: number | undefined;
}

/** What the event handler needs. Everything that does I/O is injected, so it is tested with fakes. */
export interface EventHandlerOptions {
  /** The App's own login, such as `proof[bot]`. Its comments never trigger a recheck. */
  readonly botLogin: string;
  /** Builds the collectors and actions for the target and runs the pipeline. A rejection is passed on to the caller. */
  triage(target: TriageTarget): Promise<PipelineResult>;
  /** The commenter's repository permission, such as `readPermission` returns. A rejection counts as a failed lookup. */
  permission(query: PermissionQuery): Promise<StepResult<string>>;
  readonly log?: Logger;
}

/** Why a delivery did not start a triage. */
export type IgnoreReason = 'event' | 'action' | 'closed' | 'not-pull-request' | 'bot' | 'no-command';

/** Outcome of handling one delivery. A failed lookup's `error` is untrusted text. */
export type HandleResult =
  | { readonly status: 'triaged'; readonly target: TriageTarget; readonly result: PipelineResult }
  | { readonly status: 'ignored'; readonly reason: IgnoreReason }
  | { readonly status: 'refused'; readonly reason: 'permission' }
  | { readonly status: 'failed'; readonly stage: 'permission'; readonly error: string };

/** Handles one verified, parsed delivery. */
export type EventHandler = (event: WebhookEvent) => Promise<HandleResult>;

/**
 * Returns the handler that decides what a webhook delivery asks PRoof to do. Verify the
 * signature and parse the delivery first (forge-core's `verifySignature` and
 * `parseWebhookEvent`, or its app server); dropping redeliveries is also the caller's job.
 * - `pull_request` with a {@link TRIAGE_ACTIONS} action on an open PR runs the triage.
 * - `issue_comment` `created` on an open PR, by a user who is not a bot or the App itself, whose
 *   body holds `/proof recheck` (see `parseCommand`) runs the triage when the commenter's
 *   permission passes `canRecheck`; otherwise the comment is refused without a reply.
 * - Everything else is ignored with a reason.
 * Throws a `TypeError` when `botLogin` is empty (a programmer error).
 */
export function createEventHandler(options: EventHandlerOptions): EventHandler {
  const botLogin = typeof options.botLogin === 'string' ? options.botLogin.trim().toLowerCase() : '';
  if (botLogin === '') throw new TypeError('botLogin must be the App login whose comments are ignored');
  return async (event) => {
    const result = await route(event, options, botLogin);
    if (result.status !== 'triaged') logOutcome(options.log, event, result);
    return result;
  };
}

async function route(event: WebhookEvent, options: EventHandlerOptions, botLogin: string): Promise<HandleResult> {
  if (event.type === 'pull_request') return onPullRequest(event, options);
  if (event.type === 'issue_comment') return onComment(event, options, botLogin);
  return ignored('event');
}

async function onPullRequest(event: PullRequestEvent, options: EventHandlerOptions): Promise<HandleResult> {
  const { payload } = event;
  if (!TRIAGE_ACTIONS.includes(payload.action)) return ignored('action');
  if (payload.pull_request.state !== 'open') return ignored('closed');
  return triage(options, targetOf(event, payload.pull_request.number, 'pull_request'));
}

async function onComment(event: IssueCommentEvent, options: EventHandlerOptions, botLogin: string): Promise<HandleResult> {
  const { payload } = event;
  if (payload.action !== 'created') return ignored('action');
  if (payload.issue.pull_request === undefined) return ignored('not-pull-request');
  if (payload.issue.state !== 'open') return ignored('closed');
  const author = payload.comment.user;
  if (author.type === 'Bot' || author.login.toLowerCase() === botLogin || author.login.endsWith('[bot]')) return ignored('bot');
  if (parseCommand(payload.comment.body) === null) return ignored('no-command');

  const target = targetOf(event, payload.issue.number, 'recheck');
  const query = { owner: target.owner, repo: target.repo, login: author.login, installationId: target.installationId };
  const permission = await lookup(options, query);
  if (!permission.ok) return { status: 'failed', stage: 'permission', error: permission.error };
  if (!canRecheck(permission.value)) return { status: 'refused', reason: 'permission' };
  return triage(options, target);
}

async function triage(options: EventHandlerOptions, target: TriageTarget): Promise<HandleResult> {
  const result = await options.triage(target);
  options.log?.info('triage finished', { delivery: target.deliveryId, trigger: target.trigger, number: target.number, status: result.status });
  return { status: 'triaged', target, result };
}

async function lookup(options: EventHandlerOptions, query: PermissionQuery): Promise<StepResult<string>> {
  try {
    return await options.permission(query);
  } catch (cause) {
    return err(cause instanceof Error ? cause.message : 'permission lookup failed');
  }
}

function targetOf(event: PullRequestEvent | IssueCommentEvent, number: number, trigger: TriageTarget['trigger']): TriageTarget {
  const { repository, installation } = event.payload;
  return { owner: repository.owner.login, repo: repository.name, number, installationId: installation?.id, trigger, deliveryId: event.deliveryId };
}

function ignored(reason: IgnoreReason): HandleResult {
  return { status: 'ignored', reason };
}

/** The `CODE` of a `CODE: message` error, as `describeError` writes them. Never the message, which may quote a response. */
const ERROR_CODE = /^([A-Z][A-Z_]{1,31}):/;

/** Logs why nothing ran. Only the event name, delivery ID, our own reason and error code, never payload text. */
function logOutcome(log: Logger | undefined, event: WebhookEvent, result: Exclude<HandleResult, { status: 'triaged' }>): void {
  if (log === undefined) return;
  const fields = { event: event.name, delivery: event.deliveryId };
  if (result.status === 'ignored') log.debug('delivery ignored', { ...fields, reason: result.reason });
  else if (result.status === 'refused') log.info('recheck refused', { ...fields, reason: result.reason });
  else log.warn('permission lookup failed', { ...fields, code: ERROR_CODE.exec(result.error)?.[1] });
}
