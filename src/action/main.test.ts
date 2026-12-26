import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { createLogger, FakeClock } from 'forge-core';
import { jsonResponse } from 'forge-core/http';
import { ACTIONS_BOT_LOGIN, MAX_EVENT_BYTES, runAction } from './main.ts';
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

  it('action.yml runs this entry and the docs example uses every input', async () => {
    const root = new URL('../../', import.meta.url);
    const action = await readFile(new URL('action.yml', root), 'utf8');
    assert.match(action, /node "\$GITHUB_ACTION_PATH\/src\/action\/main\.ts"/);
    const block = action.slice(action.indexOf('\ninputs:'), action.indexOf('\nruns:'));
    const inputs = [...block.matchAll(/^ {2}([a-z-]+):\s*$/gm)].map((m) => m[1]);
    assert.deepEqual(inputs, ['github-token', 'bot-login', 'check-run']);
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
