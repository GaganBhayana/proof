import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createLogger, type Clock, type Logger } from 'forge-core';
import { parseWebhookEvent } from 'forge-core/github';
import { createFetchClient, type HttpClient } from 'forge-core/http';
import { createTokenHandler, deliveryOutcome } from '../app.ts';

/** The login `GITHUB_TOKEN` comments as: it owns the card, and its comments never trigger a recheck. */
export const ACTIONS_BOT_LOGIN = 'github-actions[bot]';

/** Largest event payload file read, in bytes. */
export const MAX_EVENT_BYTES = 5 * 1024 * 1024;

/** Workflow events the action handles, and the webhook event each one carries. */
const EVENTS: Readonly<Record<string, string>> = Object.freeze({
  pull_request: 'pull_request',
  pull_request_target: 'pull_request',
  issue_comment: 'issue_comment',
});

/** Options for {@link runAction}. Everything with I/O can be replaced in tests. */
export interface ActionOptions {
  /** The step's environment: `GITHUB_*` variables plus `PROOF_TOKEN`, `PROOF_BOT_LOGIN` and `PROOF_CHECK_RUN` from `action.yml`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly http?: HttpClient;
  readonly clock?: Clock;
  readonly log?: Logger;
  /** Reads the event payload file. Defaults to `fs.readFile`. */
  readonly readEvent?: (path: string) => Promise<Uint8Array>;
}

/** What the action did. `exitCode` 1 means a step failed; `message` is PRoof's own words only. */
export interface ActionResult {
  readonly exitCode: 0 | 1;
  readonly status: 'triaged' | 'skipped' | 'ignored' | 'refused' | 'failed';
  readonly message: string;
}

/**
 * Runs PRoof once inside a repository's own workflow, on the event that started the job
 * (`pull_request`, `pull_request_target` or `issue_comment`), with the job's `GITHUB_TOKEN`.
 * The event file is treated like a webhook delivery: size-capped, parsed and validated by
 * forge-core. Other events are ignored. PRoof never checks out or runs the PR's code.
 */
export async function runAction(options: ActionOptions): Promise<ActionResult> {
  const { env } = options;
  const log = options.log ?? createLogger({ level: 'info' });
  const token = env['PROOF_TOKEN'] ?? env['GITHUB_TOKEN'] ?? '';
  if (token === '') return failed('no token: set the github-token input (defaults to the job token)');
  const name = env['GITHUB_EVENT_NAME'] ?? '';
  const webhookEvent = Object.hasOwn(EVENTS, name) ? EVENTS[name] : undefined;
  if (webhookEvent === undefined) return { exitCode: 0, status: 'ignored', message: 'this workflow event is not one PRoof handles' };
  const path = env['GITHUB_EVENT_PATH'] ?? '';
  if (path === '') return failed('GITHUB_EVENT_PATH is not set');

  let body: Uint8Array;
  try {
    body = await (options.readEvent ?? readFile)(path);
  } catch {
    return failed('could not read the event file');
  }
  if (body.byteLength > MAX_EVENT_BYTES) return failed('the event file is too large');
  const headers = { 'x-github-event': webhookEvent, 'x-github-delivery': deliveryId(env) };
  const event = parseWebhookEvent(headers, body, { maxBodyBytes: MAX_EVENT_BYTES });
  if (!event.ok) return failed(`the event payload is not valid (${String(event.error.details?.['reason'] ?? event.error.code)})`);

  const checkRun = env['PROOF_CHECK_RUN']?.trim().toLowerCase() !== 'false';
  const handle = createTokenHandler({
    http: options.http ?? createFetchClient(),
    token,
    botLogin: env['PROOF_BOT_LOGIN']?.trim() || ACTIONS_BOT_LOGIN,
    log,
    checkRun,
    ...(env['GITHUB_API_URL'] ? { baseUrl: env['GITHUB_API_URL'] } : {}),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  const result = await handle(event.value);
  const outcome = deliveryOutcome(result);
  if (!outcome.ok) return failed(outcome.error);
  if (result.status === 'triaged') {
    const run = result.result;
    if (run.status === 'skipped') return { exitCode: 0, status: 'skipped', message: 'the PR author is not external' };
    return { exitCode: 0, status: 'triaged', message: run.status === 'done' ? `priority ${run.report.score.priority}` : 'triaged' };
  }
  if (result.status === 'refused') return { exitCode: 0, status: 'refused', message: 'the commenter may not run /proof recheck' };
  return { exitCode: 0, status: 'ignored', message: result.status === 'ignored' ? `ignored (${result.reason})` : 'ignored' };
}

/** A delivery-style ID from the run, so logs can be matched to the workflow run. */
function deliveryId(env: Readonly<Record<string, string | undefined>>): string {
  const parts = ['actions', env['GITHUB_RUN_ID'], env['GITHUB_RUN_ATTEMPT']].filter((p): p is string => typeof p === 'string' && /^[0-9]{1,20}$/.test(p));
  return parts.join('-');
}

function failed(message: string): ActionResult {
  return { exitCode: 1, status: 'failed', message };
}

/** Entry point for `action.yml`. */
async function main(): Promise<void> {
  const result = await runAction({ env: process.env });
  const line = `PRoof: ${result.status}: ${result.message}`;
  if (result.exitCode === 0) console.log(line);
  else console.log(`::error::${line}`);
  process.exitCode = result.exitCode;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
