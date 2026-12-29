import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createLogger, err, ok, type Clock, type ForgeError, type Logger, type Result } from 'forge-core';
import { parseWebhookEvent, type WebhookEvent } from 'forge-core/github';
import { createFetchClient, type HttpClient } from 'forge-core/http';
import { createTokenHandler, deliveryOutcome } from '../app.ts';
import { createSummariser } from '../summarise/setup.ts';
import type { Summariser } from '../summarise/summary.ts';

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

/** The variable `action.yml` sets from the `llm-api-key` input. The key is read only from here. */
export const LLM_KEY_ENV = 'PROOF_LLM_API_KEY';

/** Options for {@link runAction}. Everything with I/O can be replaced in tests. */
export interface ActionOptions {
  /**
   * The step's environment: `GITHUB_*` variables plus `PROOF_TOKEN`, `PROOF_BOT_LOGIN`,
   * `PROOF_CHECK_RUN` and the optional `PROOF_LLM_PROVIDER`, `PROOF_LLM_MODEL`,
   * `PROOF_LLM_API_KEY` and `PROOF_LLM_BASE_URL` from `action.yml`.
   */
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

  const http = options.http ?? createFetchClient();
  const summary = actionSummariser(env, event.value, http, log, options.clock);
  if (!summary.ok) return failed(summary.error);
  const checkRun = env['PROOF_CHECK_RUN']?.trim().toLowerCase() !== 'false';
  const handle = createTokenHandler({
    http,
    token,
    botLogin: env['PROOF_BOT_LOGIN']?.trim() || ACTIONS_BOT_LOGIN,
    log,
    checkRun,
    ...(env['GITHUB_API_URL'] ? { baseUrl: env['GITHUB_API_URL'] } : {}),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(summary.value === undefined ? {} : { summarise: summary.value }),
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

/** The `llm-*` inputs as `action.yml` passes them, by input name. */
const LLM_INPUTS = { 'llm-provider': 'PROOF_LLM_PROVIDER', 'llm-model': 'PROOF_LLM_MODEL', 'llm-api-key': LLM_KEY_ENV, 'llm-base-url': 'PROOF_LLM_BASE_URL' } as const;

/**
 * The AI summariser for this run, from the maintainer's `llm-*` inputs. No inputs means no
 * summariser and no model call. `llm-provider`, `llm-model` and `llm-api-key` must be set
 * together; anything partial or invalid is an error naming the input, never quoting the key.
 * One exception: a `pull_request` run for a PR from a fork gets no secrets from GitHub, so an
 * empty key there means "triage without a summary", with a notice in the log.
 */
export function actionSummariser(
  env: Readonly<Record<string, string | undefined>>,
  event: WebhookEvent,
  http: HttpClient,
  log: Logger,
  clock?: Clock,
): Result<Summariser | undefined, string> {
  const value = (input: keyof typeof LLM_INPUTS) => env[LLM_INPUTS[input]]?.trim() ?? '';
  const set = (Object.keys(LLM_INPUTS) as (keyof typeof LLM_INPUTS)[]).filter((input) => value(input) !== '');
  if (set.length === 0) return ok(undefined);
  if (value('llm-api-key') === '' && isForkPullRequestRun(env, event)) {
    log.info('ai summary off: a pull_request run from a fork gets no secrets, so llm-api-key is empty');
    return ok(undefined);
  }
  const missing = (['llm-provider', 'llm-model', 'llm-api-key'] as const).filter((input) => value(input) === '');
  if (missing.length > 0) return err(`${missing.join(', ')} not set: the AI summary needs llm-provider, llm-model and llm-api-key together`);
  const baseUrl = value('llm-base-url');
  const config = { provider: value('llm-provider'), model: value('llm-model'), apiKeyEnv: LLM_KEY_ENV, ...(baseUrl === '' ? {} : { baseUrl }) };
  // Only the key is visible to the provider setup, so the config can never read another variable.
  const built = createSummariser(config, { http, env: { [LLM_KEY_ENV]: value('llm-api-key') }, ...(clock === undefined ? {} : { clock }) });
  return built.ok ? ok(built.value) : err(llmSetupError(built.error));
}

/** PRoof's own words for a provider setup error, naming the input at fault. */
function llmSetupError(error: ForgeError): string {
  if (error.code === 'NOT_FOUND') return 'llm-model has no known price, so its cost cannot be capped; pick a model in forge-core\'s price table';
  if (error.details?.['apiKeyEnv'] !== undefined) return 'llm-api-key does not hold a valid API key';
  const issues = error.details?.['issues'];
  const paths = Array.isArray(issues) ? issues.map((issue: { path?: unknown }) => issue.path) : [];
  if (paths.includes('provider')) return 'llm-provider must be anthropic or openai-compatible';
  if (paths.includes('model')) return 'llm-model is not a valid model ID';
  if (paths.includes('baseUrl')) return 'llm-base-url is not valid: it is required for openai-compatible and must be an https URL with no credentials, query or fragment';
  return 'the llm-* inputs are not valid';
}

/** True for a `pull_request` workflow run whose PR comes from another repository (a fork, or a deleted one). */
function isForkPullRequestRun(env: Readonly<Record<string, string | undefined>>, event: WebhookEvent): boolean {
  if (env['GITHUB_EVENT_NAME'] !== 'pull_request' || event.type !== 'pull_request') return false;
  return event.payload.pull_request.head.repo?.full_name !== event.payload.repository.full_name;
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
