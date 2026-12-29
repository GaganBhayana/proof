import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createLogger, FakeClock } from 'forge-core';
import { jsonResponse } from 'forge-core/http';
import { ACTIONS_BOT_LOGIN, LLM_KEY_ENV, MAX_EVENT_BYTES, runAction } from './main.ts';
import { commentEvent, pullRequestEvent } from '../../test/fixtures/events.ts';
import { fakeGitHub, recordedRoutes, type Route } from '../../test/fixtures/github.ts';

const ISSUE = '/repos/acme/widgets/issues/42';
const EVENT_PATH = '/home/runner/work/_temp/_github_workflow/event.json';

function github(overrides: Readonly<Record<string, Route>> = {}) {
  const card = { id: 9, body: '', html_url: 'https://github.com/acme/widgets/pull/42#issuecomment-9', user: { login: ACTIONS_BOT_LOGIN, type: 'Bot' } };
  return fakeGitHub(
    recordedRoutes({
      [`GET ${ISSUE}/comments`]: jsonResponse(200, []),
      [`POST ${ISSUE}/comments`]: jsonResponse(201, card),
      [`POST ${ISSUE}/labels`]: jsonResponse(200, [{ name: 'proof: review-now' }]),
      'POST /repos/acme/widgets/check-runs': jsonResponse(201, { id: 3 }),
      '/repos/acme/widgets/collaborators/maintainer-mo/permission': jsonResponse(200, { permission: 'write' }),
      '/repos/acme/widgets/collaborators/reader-rae/permission': jsonResponse(200, { permission: 'read' }),
      ...overrides,
    }),
  );
}

function env(event: string, extra: Record<string, string> = {}): Record<string, string> {
  return { GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: EVENT_PATH, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_API_URL: 'https://api.github.com', PROOF_TOKEN: 'ghs_jobtoken', ...extra };
}

async function run(eventName: string, payload: unknown, options: { overrides?: Record<string, Route>; env?: Record<string, string> } = {}) {
  const http = github(options.overrides);
  const lines: string[] = [];
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const result = await runAction({
    env: env(eventName, options.env),
    http,
    clock: new FakeClock({ autoAdvance: true }),
    log: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    readEvent: async (path) => {
      assert.equal(path, EVENT_PATH);
      return new TextEncoder().encode(body);
    },
  });
  return { result, http, lines };
}

const posted = (http: ReturnType<typeof github>, path: string) => http.requests.some((r) => r.method === 'POST' && new URL(r.url).pathname === path);

describe('runAction', () => {
  it('triages a pull_request event with the job token and posts the card', async () => {
    const { result, http } = await run('pull_request', pullRequestEvent('opened'));
    assert.equal(result.exitCode, 0);
    assert.equal(result.status, 'triaged');
    assert.match(result.message, /^priority /);
    assert.ok(http.requests.every((r) => r.headers?.['authorization'] === 'Bearer ghs_jobtoken'));
    assert.ok(posted(http, `${ISSUE}/comments`), 'card posted');
    assert.ok(posted(http, '/repos/acme/widgets/check-runs'), 'check run created');
  });

  it('treats pull_request_target like pull_request', async () => {
    const { result, http } = await run('pull_request_target', pullRequestEvent('synchronize'));
    assert.equal(result.status, 'triaged');
    assert.ok(posted(http, `${ISSUE}/comments`));
  });

  it('skips the check run when PROOF_CHECK_RUN is false', async () => {
    const { result, http } = await run('pull_request', pullRequestEvent('opened'), { env: { PROOF_CHECK_RUN: 'false' } });
    assert.equal(result.status, 'triaged');
    assert.equal(posted(http, '/repos/acme/widgets/check-runs'), false);
  });

  it('runs /proof recheck for a writer and refuses a reader', async () => {
    const writer = await run('issue_comment', commentEvent('/proof recheck'));
    assert.equal(writer.result.status, 'triaged');
    const reader = await run('issue_comment', commentEvent('/proof recheck', { login: 'reader-rae' }));
    assert.deepEqual([reader.result.exitCode, reader.result.status], [0, 'refused']);
    assert.equal(posted(reader.http, `${ISSUE}/comments`), false);
  });

  it('ignores the card comment posted by github-actions[bot]', async () => {
    const { result, http } = await run('issue_comment', commentEvent('/proof recheck', { login: ACTIONS_BOT_LOGIN, type: 'Bot' }));
    assert.equal(result.status, 'ignored');
    assert.equal(http.requests.length, 0);
  });

  it('ignores other workflow events without reading the event file', async () => {
    let read = false;
    const result = await runAction({ env: env('push'), http: github(), readEvent: async () => ((read = true), new Uint8Array()) });
    assert.deepEqual([result.exitCode, result.status], [0, 'ignored']);
    assert.equal(read, false);
  });

  it('fails without a token', async () => {
    const result = await runAction({ env: { ...env('pull_request'), PROOF_TOKEN: '' }, http: github() });
    assert.deepEqual([result.exitCode, result.status], [1, 'failed']);
  });

  it('fails on an invalid payload without quoting it', async () => {
    const { result, http } = await run('pull_request', '{"action": "opened", "secret-ish <script>"');
    assert.deepEqual([result.exitCode, result.status], [1, 'failed']);
    assert.doesNotMatch(result.message, /script|secret/);
    assert.equal(http.requests.length, 0);
    const wrongShape = await run('pull_request', { action: 'opened' });
    assert.equal(wrongShape.result.status, 'failed');
  });

  it('fails on an event file over the size cap', async () => {
    const result = await runAction({ env: env('pull_request'), http: github(), readEvent: async () => new Uint8Array(MAX_EVENT_BYTES + 1) });
    assert.equal(result.status, 'failed');
    assert.match(result.message, /too large/);
  });

  it('fails when the event file cannot be read', async () => {
    const result = await runAction({ env: env('pull_request'), http: github(), readEvent: async () => Promise.reject(new Error('ENOENT /secret/path')) });
    assert.equal(result.status, 'failed');
    assert.doesNotMatch(result.message, /secret/);
  });

  it('exits 1 when an action fails, such as a read-only token on a fork PR', async () => {
    const forbidden = jsonResponse(403, { message: 'Resource not accessible by integration' });
    const { result } = await run('pull_request', pullRequestEvent('opened'), { overrides: { [`POST ${ISSUE}/comments`]: forbidden, 'POST /repos/acme/widgets/check-runs': forbidden } });
    assert.equal(result.exitCode, 1);
    assert.match(result.message, /^actions failed: /);
    assert.doesNotMatch(result.message, /Resource not accessible/);
  });
});

const KEY = 'sk-ant-ACTIONKEY0123456789abcdefghijklmnop';
const LLM = { PROOF_LLM_PROVIDER: 'anthropic', PROOF_LLM_MODEL: 'claude-sonnet-5-5', [LLM_KEY_ENV]: KEY };
const MODEL_ANSWER = {
  doesWhat: 'SUMMARY-TEXT-A returns the defaults for an empty config.',
  claimsVsReality: 'Matches the description.',
  evidence: [{ file: 'src/config.ts', line: 10, quote: "if (text.trim() === '') return DEFAULTS;" }],
};
const anthropicReply = jsonResponse(200, { content: [{ type: 'text', text: JSON.stringify(MODEL_ANSWER) }], stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 60 } });
const modelCalls = (http: ReturnType<typeof github>) => http.requests.filter((r) => new URL(r.url).hostname !== 'api.github.com');
const cardBody = (http: ReturnType<typeof github>) => String(http.requests.find((r) => r.method === 'POST' && new URL(r.url).pathname === `${ISSUE}/comments`)?.body);
/** Everything the run said: its result and every log line. */
const said = (out: Awaited<ReturnType<typeof run>>) => [out.result.message, ...out.lines].join('\n');

describe('runAction AI summary', () => {
  it('makes no model call without llm inputs', async () => {
    const out = await run('pull_request_target', pullRequestEvent('opened'), { overrides: { 'POST /v1/messages': anthropicReply } });
    assert.equal(out.result.status, 'triaged');
    assert.deepEqual(modelCalls(out.http), []);
    assert.doesNotMatch(cardBody(out.http), /AI summary/);
  });

  it('puts the AI summary on the card with a full setup, sending the key only to the model API', async () => {
    const out = await run('pull_request_target', pullRequestEvent('opened'), { env: LLM, overrides: { 'POST /v1/messages': anthropicReply } });
    assert.deepEqual([out.result.exitCode, out.result.status], [0, 'triaged']);
    const calls = modelCalls(out.http);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(calls[0]!.headers?.['x-api-key'], KEY);
    assert.ok(out.http.requests.filter((r) => !calls.includes(r)).every((r) => !JSON.stringify(r).includes(KEY)), 'the key never goes to GitHub');
    assert.match(cardBody(out.http), /AI summary \(informational\)[\s\S]*SUMMARY-TEXT-A/);
    assert.ok(out.lines.some((line) => (JSON.parse(line) as Record<string, unknown>)['msg'] === 'ai summary'));
    assert.ok(!said(out).includes(KEY));
  });

  it('sends the summary to llm-base-url for openai-compatible', async () => {
    const reply = jsonResponse(200, { choices: [{ message: { content: JSON.stringify(MODEL_ANSWER) }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 60 } });
    const env = { PROOF_LLM_PROVIDER: 'openai-compatible', PROOF_LLM_MODEL: 'gpt-4.1-mini', [LLM_KEY_ENV]: KEY, PROOF_LLM_BASE_URL: 'https://llm.example.com/v1' };
    const out = await run('pull_request_target', pullRequestEvent('opened'), { env, overrides: { 'POST /v1/chat/completions': reply } });
    assert.equal(out.result.status, 'triaged');
    assert.equal(modelCalls(out.http)[0]?.url, 'https://llm.example.com/v1/chat/completions');
    assert.match(cardBody(out.http), /SUMMARY-TEXT-A/);
  });

  it('fails a partial setup naming the missing inputs, before any request', async () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ ...LLM, [LLM_KEY_ENV]: '' }, /^llm-api-key not set/],
      [{ ...LLM, [LLM_KEY_ENV]: '   ' }, /^llm-api-key not set/],
      [{ ...LLM, PROOF_LLM_MODEL: '' }, /^llm-model not set/],
      [{ [LLM_KEY_ENV]: KEY }, /^llm-provider, llm-model not set/],
      [{ PROOF_LLM_BASE_URL: 'https://llm.example.com/v1' }, /^llm-provider, llm-model, llm-api-key not set/],
    ];
    for (const [env, message] of cases) {
      const out = await run('pull_request_target', pullRequestEvent('opened'), { env });
      assert.deepEqual([out.result.exitCode, out.result.status], [1, 'failed']);
      assert.match(out.result.message, message);
      assert.equal(out.http.requests.length, 0);
      assert.ok(!said(out).includes(KEY));
    }
  });

  it('fails an invalid provider, model, base URL or key naming the input, never the key', async () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ ...LLM, PROOF_LLM_PROVIDER: 'openai' }, /^llm-provider must be anthropic or openai-compatible/],
      [{ ...LLM, PROOF_LLM_PROVIDER: KEY }, /^llm-provider must be/],
      [{ ...LLM, PROOF_LLM_MODEL: 'no-such-model' }, /^llm-model has no known price/],
      [{ ...LLM, PROOF_LLM_MODEL: 'has space' }, /^llm-model is not a valid model ID/],
      [{ ...LLM, PROOF_LLM_PROVIDER: 'openai-compatible', PROOF_LLM_MODEL: 'gpt-4.1-mini' }, /^llm-base-url is not valid/],
      [{ ...LLM, PROOF_LLM_BASE_URL: 'http://llm.example.com' }, /^llm-base-url is not valid/],
      [{ ...LLM, PROOF_LLM_BASE_URL: `https://user:${KEY}@llm.example.com` }, /^llm-base-url is not valid/],
      [{ ...LLM, [LLM_KEY_ENV]: `${KEY.slice(0, 10)}\u00e9${KEY.slice(10)}` }, /^llm-api-key does not hold a valid API key$/],
    ];
    for (const [env, message] of cases) {
      const out = await run('pull_request_target', pullRequestEvent('opened'), { env });
      assert.deepEqual([out.result.exitCode, out.result.status], [1, 'failed'], JSON.stringify(env));
      assert.match(out.result.message, message);
      assert.equal(out.http.requests.length, 0);
      assert.ok(!said(out).includes(KEY.slice(7)), 'no part of the key is said');
    }
  });

  it('triages a fork PR on pull_request without a summary when GitHub gives it no secrets', async () => {
    const out = await run('pull_request', pullRequestEvent('opened'), { env: { ...LLM, [LLM_KEY_ENV]: '' } });
    assert.deepEqual([out.result.exitCode, out.result.status], [0, 'triaged']);
    assert.deepEqual(modelCalls(out.http), []);
    assert.ok(out.lines.some((line) => line.includes('fork gets no secrets')));
  });

  it('treats a PR whose fork was deleted (head.repo null) as a fork on pull_request', async () => {
    const deleted = pullRequestEvent('opened');
    const pr = deleted['pull_request'] as { head: { repo: unknown } };
    pr.head.repo = null;
    const out = await run('pull_request', deleted, { env: { ...LLM, [LLM_KEY_ENV]: '' } });
    assert.deepEqual([out.result.exitCode, out.result.status], [0, 'triaged']);
    assert.deepEqual(modelCalls(out.http), []);
    assert.ok(out.lines.some((line) => line.includes('fork gets no secrets')));
  });

  it('still fails an empty key when the PR is from the same repository', async () => {
    const sameRepo = pullRequestEvent('opened');
    const pr = sameRepo['pull_request'] as { head: { repo: { full_name: string } } };
    pr.head.repo.full_name = 'acme/widgets';
    const out = await run('pull_request', sameRepo, { env: { ...LLM, [LLM_KEY_ENV]: '' } });
    assert.deepEqual([out.result.exitCode, out.result.message.startsWith('llm-api-key not set')], [1, true]);
  });

  it('builds the summariser for /proof recheck comments too', async () => {
    const out = await run('issue_comment', commentEvent('/proof recheck'), { env: LLM, overrides: { 'POST /v1/messages': anthropicReply } });
    assert.equal(out.result.status, 'triaged');
    assert.equal(modelCalls(out.http).length, 1);
  });

  it('posts the card without the section when the model call fails, without quoting the answer', async () => {
    const broken = jsonResponse(200, { content: [{ type: 'text', text: 'MODEL-PROSE-B not json' }], stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 60 } });
    const out = await run('pull_request_target', pullRequestEvent('opened'), { env: LLM, overrides: { 'POST /v1/messages': broken } });
    assert.deepEqual([out.result.exitCode, out.result.status], [0, 'triaged']);
    assert.doesNotMatch(cardBody(out.http), /AI summary \(informational\)/);
    assert.ok(!said(out).includes('MODEL-PROSE-B'));
    assert.ok(!said(out).includes(KEY));
  });
});

describe('action entry', () => {
  it('runs as a script and exits 0 on an event it does not handle', async () => {
    const script = new URL('./main.ts', import.meta.url).pathname;
    const { stdout } = await promisify(execFile)(process.execPath, [script], { env: { PATH: process.env['PATH'] ?? '', GITHUB_EVENT_NAME: 'push', PROOF_TOKEN: 'x' } });
    assert.match(stdout, /PRoof: ignored/);
  });

  it('exits 1 with an ::error:: line when the token is missing', async () => {
    const script = new URL('./main.ts', import.meta.url).pathname;
    await assert.rejects(promisify(execFile)(process.execPath, [script], { env: { PATH: process.env['PATH'] ?? '', GITHUB_EVENT_NAME: 'pull_request' } }), (e: { code?: number; stdout?: string }) => {
      assert.equal(e.code, 1);
      assert.match(e.stdout ?? '', /^::error::PRoof: failed: no token/m);
      return true;
    });
  });

  it('exits 1 naming the input, never printing the key, for a partial llm setup', async (t) => {
    const script = new URL('./main.ts', import.meta.url).pathname;
    const dir = await mkdtemp(join(tmpdir(), 'proof-action-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const event = join(dir, 'event.json');
    await writeFile(event, JSON.stringify(pullRequestEvent('opened')));
    const env = { PATH: process.env['PATH'] ?? '', GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: event, GITHUB_RUN_ID: '7', PROOF_TOKEN: 'x', PROOF_LLM_PROVIDER: 'anthropic', [LLM_KEY_ENV]: KEY };
    await assert.rejects(promisify(execFile)(process.execPath, [script], { env }), (e: { code?: number; stdout?: string; stderr?: string }) => {
      assert.equal(e.code, 1);
      assert.match(e.stdout ?? '', /^::error::PRoof: failed: llm-model not set/m);
      assert.ok(!`${e.stdout}${e.stderr}`.includes(KEY));
      return true;
    });
  });

  it('action.yml passes every llm input through env, never into the script', async () => {
    const action = await readFile(new URL('../../action.yml', import.meta.url), 'utf8');
    for (const [input, variable] of [['llm-provider', 'PROOF_LLM_PROVIDER'], ['llm-model', 'PROOF_LLM_MODEL'], ['llm-api-key', LLM_KEY_ENV], ['llm-base-url', 'PROOF_LLM_BASE_URL']]) {
      assert.match(action, new RegExp(`\\n {8}${variable}: \\$\\{\\{ inputs\\.${input} \\}\\}\\n`));
    }
    // Every expression in the steps, including any in a `run: |` script body, must be an env
    // mapping of an input, or the install step's fixed working directory.
    const steps = action.slice(action.indexOf('\nruns:'));
    const allowed = /^(?: {8}[A-Z_]+: \$\{\{ inputs\.[a-z-]+ \}\}| {6}working-directory: \$\{\{ github\.action_path \}\})$/;
    for (const line of steps.split('\n').filter((l) => l.includes('${{'))) {
      assert.match(line, allowed, `only env mappings use expressions: ${line.trim()}`);
    }
  });

  it('action.yml runs this entry and the docs example uses every input', async () => {
    const root = new URL('../../', import.meta.url);
    const action = await readFile(new URL('action.yml', root), 'utf8');
    assert.match(action, /node "\$GITHUB_ACTION_PATH\/src\/action\/main\.ts"/);
    const block = action.slice(action.indexOf('\ninputs:'), action.indexOf('\nruns:'));
    const inputs = [...block.matchAll(/^ {2}([a-z-]+):\s*$/gm)].map((m) => m[1]);
    assert.deepEqual(inputs, ['github-token', 'bot-login', 'check-run', 'llm-provider', 'llm-model', 'llm-api-key', 'llm-base-url']);
    const docs = await readFile(new URL('docs/github-action.md', root), 'utf8');
    assert.match(docs, /uses: GaganBhayana\/proof@/);
    for (const input of inputs) assert.ok(docs.includes(`\`${input}\``), `docs mention ${input}`);
  });

  it('the docs workflow grants every scope the collectors and actions need', async () => {
    const root = new URL('../../', import.meta.url);
    const docs = await readFile(new URL('docs/github-action.md', root), 'utf8');
    const start = docs.indexOf('\npermissions:\n');
    assert.ok(start >= 0, 'docs workflow has a permissions block');
    const block = docs.slice(start + '\npermissions:\n'.length).split('\n');
    const granted = Object.fromEntries(block.slice(0, block.findIndex((l) => !l.startsWith('  '))).map((l) => l.trim().split(/:\s*/)));
    // An explicit block sets every unlisted scope to none. What each scope is for:
    assert.deepEqual(granted, {
      contents: 'read', // CONTRIBUTING.md, PR template, .gitignore, .proof.yml
      'pull-requests': 'write', // the PR, its files and commits
      issues: 'write', // linked issues, the card comment, priority labels
      checks: 'write', // head check runs, the neutral check run
      statuses: 'read', // combined commit status of the head SHA
    });
    const action = await readFile(new URL('action.yml', root), 'utf8');
    for (const scope of Object.keys(granted)) assert.ok(action.includes(scope), `action.yml github-token description names ${scope}`);
  });

  it('exits 1 when the token cannot read commit statuses', async () => {
    const forbidden = jsonResponse(403, { message: 'Resource not accessible by integration' });
    const sha = (pullRequestEvent('opened') as { pull_request: { head: { sha: string } } }).pull_request.head.sha;
    const { result, http } = await run('pull_request', pullRequestEvent('opened'), { overrides: { [`/repos/acme/widgets/commits/${sha}/status`]: forbidden } });
    assert.deepEqual([result.exitCode, result.message], [1, 'collector pr failed']);
    assert.equal(posted(http, `${ISSUE}/comments`), false);
  });
});
