import { err, ok, type Clock, type Logger, type Result } from 'forge-core';
import { createApp, type AppRequestHandler, type InstallationTokenCache, type WebhookContext, type WebhookDedupStore, type WebhookScheduler } from 'forge-core/github';
import type { HttpClient } from 'forge-core/http';
import { createGitHubActions } from './act/actions.ts';
import { createGitHubCollectors } from './collect/collectors.ts';
import { createGitHubReader, type GitHubReaderOptions } from './collect/github.ts';
import { readPermission } from './collect/permission.ts';
import { createEventHandler, type EventHandler, type HandleResult } from './handlers.ts';
import { runPipeline, type PipelineResult } from './pipeline.ts';
import type { Summariser } from './summarise/summary.ts';

/** Options for {@link createProofApp}. */
export interface ProofAppOptions {
  /** The webhook secret set in the GitHub App settings. */
  readonly secret: string | Uint8Array;
  /** The App's own login, such as `proof[bot]`: it owns the card, and its comments never trigger a recheck. */
  readonly botLogin: string;
  /** HTTP client for GitHub REST calls. */
  readonly http: HttpClient;
  /** Installation tokens, usually forge-core's `createInstallationTokenCache`. */
  readonly tokens: Pick<InstallationTokenCache, 'tokenSource'>;
  /** API root. Defaults to `https://api.github.com`. */
  readonly baseUrl?: string;
  readonly clock?: Clock;
  /** Create the neutral check run. Defaults to true. */
  readonly checkRun?: boolean;
  /**
   * The card's AI summary, usually `createSummariser(config, { http })` with the operator's
   * provider config. Without it no model is called.
   */
  readonly summarise?: Summariser;
  /** Webhook path, as for forge-core's `createApp`. Defaults to `/`. */
  readonly path?: string;
  readonly maxBodyBytes?: number;
  readonly dedup?: WebhookDedupStore;
  readonly schedule?: WebhookScheduler;
  readonly log?: Logger;
  /** Called with each delivery's outcome, for tests and metrics. */
  readonly onHandled?: (result: HandleResult) => void;
}

/** Webhook events PRoof subscribes to. */
export const APP_EVENTS: readonly string[] = Object.freeze(['pull_request', 'issue_comment']);

/**
 * PRoof as a GitHub App: a `node:http` request handler (for `http.createServer`) built on
 * forge-core's `createApp`, which verifies signatures, parses deliveries and drops redeliveries.
 * Each `pull_request` or `issue_comment` delivery gets its own event handler (`createEventHandler`)
 * whose collectors, actions and permission lookup use a token for the delivery's installation.
 * A delivery with no installation is ignored. A failed permission lookup, a failed pipeline or a
 * failed action returns an error, so forge-core logs it and a redelivery runs again; the error
 * holds only PRoof's own words and error codes, never payload or response text.
 */
export function createProofApp(options: ProofAppOptions): AppRequestHandler {
  const handler = (context: WebhookContext) => handleDelivery(options, context);
  const handlers = Object.fromEntries(APP_EVENTS.map((name) => [name, handler]));
  return createApp({
    secret: options.secret,
    handlers,
    ...(options.path === undefined ? {} : { path: options.path }),
    ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
    ...(options.dedup === undefined ? {} : { dedup: options.dedup }),
    ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
    ...(options.log === undefined ? {} : { log: options.log }),
  });
}

async function handleDelivery(options: ProofAppOptions, context: WebhookContext): Promise<Result<void, string>> {
  const { installationId, log } = context;
  if (installationId === undefined) {
    log.warn('delivery without an installation ignored');
    return ok(undefined);
  }
  const handle = createTokenHandler({
    http: options.http,
    token: options.tokens.tokenSource(installationId),
    botLogin: options.botLogin,
    log,
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.checkRun === undefined ? {} : { checkRun: options.checkRun }),
    ...(options.summarise === undefined ? {} : { summarise: options.summarise }),
  });
  const result = await handle(context.event);
  options.onHandled?.(result);
  return deliveryOutcome(result);
}

/** Options for {@link createTokenHandler}. */
export interface TokenHandlerOptions extends GitHubReaderOptions {
  readonly botLogin: string;
  readonly log: Logger;
  /** Create the neutral check run. Defaults to true. */
  readonly checkRun?: boolean;
  /** The card's AI summary; see {@link ProofAppOptions.summarise}. */
  readonly summarise?: Summariser;
}

/**
 * The event handler for one GitHub token: collectors, actions and the permission lookup all use
 * it. The App uses an installation token per delivery; the GitHub Action uses `GITHUB_TOKEN`.
 */
export function createTokenHandler(options: TokenHandlerOptions): EventHandler {
  const { botLogin, log, checkRun, summarise, ...rest } = options;
  const reader = createGitHubReader(rest);
  return createEventHandler({
    botLogin,
    log,
    permission: (query) => readPermission(reader, { owner: query.owner, repo: query.repo }, query.login),
    triage: (target) => {
      const repo = { owner: target.owner, repo: target.repo };
      const collectors = createGitHubCollectors({ reader, repo, number: target.number, log });
      const actions = createGitHubActions({ ...rest, botLogin, log, ...(checkRun === undefined ? {} : { checkRun }) });
      return runPipeline(collectors, actions, summarise === undefined ? {} : { summarise }).then((run) => logSummary(log, run));
    },
  });
}

/** Logs how the AI summary went: status, reason, attempts and cost only, never model or PR text. */
function logSummary(log: Logger, run: PipelineResult): PipelineResult {
  const outcome = run.status === 'done' ? run.report.summary : undefined;
  if (outcome === undefined || outcome.status === 'off') return run;
  if (outcome.status === 'ok') log.info('ai summary', { status: 'ok', attempts: outcome.attempts, costUsd: outcome.costUsd });
  else if (outcome.status === 'skipped') log.info('ai summary', { status: 'skipped', reason: outcome.reason });
  else {
    const spent = { ...(outcome.attempts === undefined ? {} : { attempts: outcome.attempts }), ...(outcome.costUsd === undefined ? {} : { costUsd: outcome.costUsd }) };
    log.warn('ai summary failed', { reason: outcome.reason, ...spent });
  }
  return run;
}

/** Turns a delivery's outcome into an error only when something failed; the error holds only PRoof's own words. */
export function deliveryOutcome(result: HandleResult): Result<void, string> {
  if (result.status === 'failed') return err('permission lookup failed');
  if (result.status !== 'triaged') return ok(undefined);
  const run = result.result;
  if (run.status === 'failed') return err(run.stage === 'collect' ? `collector ${run.collector} failed` : 'invalid .proof.yml');
  if (run.status === 'done') {
    const failed = run.actions.filter((a) => !a.ok).map((a) => a.name);
    if (failed.length > 0) return err(`actions failed: ${failed.join(', ')}`);
  }
  return ok(undefined);
}
