import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, FakeClock } from 'forge-core';
import { FakeHttpClient, jsonResponse, type HttpRequest, type HttpResponse } from 'forge-core/http';
import { CARD_MARKER, cardHeadline, renderCard } from '../card.ts';
import { createGitHubCollectors } from '../collect/collectors.ts';
import { createGitHubReader } from '../collect/github.ts';
import { runPipeline, type TriageReport } from '../pipeline.ts';
import { DEFAULT_POLICY, type Policy, type Priority } from '../policy.ts';
import type { Score } from '../score.ts';
import type { PrSnapshot } from '../types.ts';
import { makeAuthor, makePr } from '../../test/fixtures/pr.ts';
import { fakeGitHub, recordedRoutes } from '../../test/fixtures/github.ts';
import { ACTION_NAMES, createGitHubActions, EVENT_PAGES, type GitHubActionOptions } from './actions.ts';
import { CLOSE_MARKER } from './plan.ts';

const BOT = 'proof[bot]';
const ISSUE = '/repos/acme/widgets/issues/42';

interface Comment {
  readonly id: number;
  body: string;
  readonly user: { readonly login: string; readonly type: string };
}

/**
 * A stateful fake of the endpoints the actions use for PR 42 in acme/widgets: its comments,
 * its labels and the check runs created. `fail` answers chosen `METHOD path` keys with an error.
 */
class FakeRepo {
  comments: Comment[] = [];
  labels: string[] = [];
  readonly checkRuns: unknown[] = [];
  /** Issue events, oldest first; `eventsNext` adds a `next` link to every events page. */
  events: { event: string }[] = [];
  eventsNext = false;
  state: 'open' | 'closed' = 'open';
  readonly fail = new Map<string, HttpResponse>();
  /** Answers queued for `METHOD path` keys, used once each before `fail` and the normal answer. */
  readonly failOnce = new Map<string, HttpResponse[]>();
  readonly http = new FakeHttpClient((request) => this.answer(request));
  private nextId = 1000;

  get writes(): string[] {
    return this.http.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${decodeURIComponent(new URL(r.url).pathname)}`);
  }

  private answer(request: HttpRequest): HttpResponse {
    const path = new URL(request.url).pathname;
    const queued = this.failOnce.get(`${request.method} ${path}`)?.shift();
    if (queued !== undefined) return queued;
    const failure = this.fail.get(`${request.method} ${path}`);
    if (failure !== undefined) return failure;
    const body = request.body === undefined ? {} : (JSON.parse(request.body) as Record<string, unknown>);
    const comment = /^\/repos\/acme\/widgets\/issues\/comments\/(\d+)$/.exec(path);
    const label = /^\/repos\/acme\/widgets\/issues\/42\/labels\/(.+)$/.exec(path);
    const view = (c: Comment) => ({ ...c, html_url: `https://github.com/acme/widgets/pull/42#issuecomment-${c.id}` });
    if (request.method === 'GET' && path === `${ISSUE}/comments`) return jsonResponse(200, this.comments.map(view));
    if (request.method === 'POST' && path === `${ISSUE}/comments`) {
      const created = { id: this.nextId++, body: String(body['body']), user: { login: BOT, type: 'Bot' } };
      this.comments.push(created);
      return jsonResponse(201, view(created));
    }
    if (request.method === 'PATCH' && comment !== null) {
      const found = this.comments.find((c) => c.id === Number(comment[1]));
      if (found === undefined) return jsonResponse(404, { message: 'Not Found' });
      found.body = String(body['body']);
      return jsonResponse(200, view(found));
    }
    if (request.method === 'POST' && path === `${ISSUE}/labels`) {
      for (const name of body['labels'] as string[]) if (!this.labels.some((l) => l.toLowerCase() === name.toLowerCase())) this.labels.push(name);
      return jsonResponse(200, this.labels.map((name) => ({ name })));
    }
    if (request.method === 'DELETE' && label !== null) {
      const name = decodeURIComponent(label[1] ?? '');
      if (!this.labels.includes(name)) return jsonResponse(404, { message: 'Label does not exist' });
      this.labels = this.labels.filter((l) => l !== name);
      return jsonResponse(200, this.labels.map((n) => ({ name: n })));
    }
    if (request.method === 'GET' && path === `${ISSUE}/events`) {
      const page = Number(new URL(request.url).searchParams.get('page') ?? '1');
      const headers: Record<string, string> = this.eventsNext ? { link: `<https://api.github.com${ISSUE}/events?per_page=100&page=${page + 1}>; rel="next"` } : {};
      return jsonResponse(200, page === 1 ? this.events : [], headers);
    }
    if (request.method === 'PATCH' && path === '/repos/acme/widgets/pulls/42') {
      if (body['state'] === 'closed' && this.state === 'open') {
        this.state = 'closed';
        this.events.push({ event: 'closed' });
      }
      return jsonResponse(200, { number: 42, state: this.state });
    }
    if (request.method === 'POST' && path === '/repos/acme/widgets/check-runs') {
      this.checkRuns.push(body);
      return jsonResponse(201, { id: this.checkRuns.length });
    }
    return jsonResponse(404, { message: 'Not Found' });
  }
}

function options(repo: FakeRepo, overrides: Partial<GitHubActionOptions> = {}): GitHubActionOptions {
  return { http: repo.http, token: 't', clock: new FakeClock({ autoAdvance: true }), botLogin: BOT, ...overrides };
}

/** A triaged PR with the given priority, carrying the repo's current labels as the collectors would. */
function report(repo: FakeRepo, priority: Priority, value: number, pr: Partial<PrSnapshot> = {}, policy: Policy = DEFAULT_POLICY): TriageReport {
  const score: Score = { score: value, priority, raw: value, breakdown: [] };
  const snapshot = makePr({ labels: [...repo.labels], ...pr });
  return { pr: snapshot, policy, checks: [], score, card: renderCard({ score, checks: [], policy, headSha: snapshot.headSha }) };
}

const AUTO_CLOSE: Policy = { ...DEFAULT_POLICY, autoClose: { enabled: true, confirm: true } };

/** Runs only the auto-close action on a report, with the report's card already on the PR as the card action leaves it. */
async function closeOnly(repo: FakeRepo, triaged: TriageReport, overrides: Partial<GitHubActionOptions> = {}, options_: { card?: boolean } = {}) {
  if (options_.card !== false && !repo.comments.some((c) => c.body === triaged.card)) repo.comments.push({ id: 999, body: triaged.card, user: { login: BOT, type: 'Bot' } });
  const action = createGitHubActions(options(repo, overrides)).find((a) => a.name === 'auto-close');
  assert.ok(action !== undefined);
  return action.run(triaged);
}

const closeComments = (repo: FakeRepo) => repo.comments.filter((c) => c.body.startsWith(CLOSE_MARKER));

async function run(repo: FakeRepo, triaged: TriageReport, overrides: Partial<GitHubActionOptions> = {}) {
  const outcomes = [];
  for (const action of createGitHubActions(options(repo, overrides))) outcomes.push({ name: action.name, result: await action.run(triaged) });
  return outcomes;
}

describe('createGitHubActions', () => {
  it('returns the card, labels, check-run and auto-close actions in order', () => {
    assert.deepEqual(createGitHubActions(options(new FakeRepo())).map((a) => a.name), [...ACTION_NAMES]);
  });

  it('leaves the check run out when asked', () => {
    assert.deepEqual(createGitHubActions(options(new FakeRepo(), { checkRun: false })).map((a) => a.name), ['card', 'labels', 'auto-close']);
  });

  it('throws for an empty bot login', () => {
    assert.throws(() => createGitHubActions(options(new FakeRepo(), { botLogin: ' ' })), TypeError);
  });

  it('first run: posts the card, adds the priority label and creates a neutral check run', async () => {
    const repo = new FakeRepo();
    const triaged = report(repo, 'review-now', 80);
    const outcomes = await run(repo, triaged);
    assert.ok(outcomes.every((o) => o.result.ok), JSON.stringify(outcomes));
    assert.equal(repo.comments.length, 1);
    assert.equal(repo.comments[0]?.body, triaged.card);
    assert.ok(repo.comments[0]?.body.startsWith(CARD_MARKER));
    assert.deepEqual(repo.labels, ['proof: review-now']);
    assert.equal(repo.checkRuns.length, 1);
    assert.deepEqual(repo.checkRuns[0], {
      name: 'PRoof',
      head_sha: 'b'.repeat(40),
      status: 'completed',
      conclusion: 'neutral',
      output: { title: cardHeadline(triaged.score), summary: triaged.card.slice(CARD_MARKER.length).replace(/^\n+/, '') },
    });
    assert.deepEqual(repo.writes, [`POST ${ISSUE}/comments`, `POST ${ISSUE}/labels`, 'POST /repos/acme/widgets/check-runs']);
  });

  it('re-run with the same result: edits nothing and adds no label, only a fresh check run', async () => {
    const repo = new FakeRepo();
    await run(repo, report(repo, 'needs-info', 55));
    const before = repo.http.requests.length;
    const outcomes = await run(repo, report(repo, 'needs-info', 55));
    assert.ok(outcomes.every((o) => o.result.ok));
    const writes = repo.http.requests.slice(before).filter((r) => r.method !== 'GET');
    assert.deepEqual(writes.map((r) => `${r.method} ${new URL(r.url).pathname}`), ['POST /repos/acme/widgets/check-runs']);
    assert.equal(repo.comments.length, 1);
    assert.deepEqual(repo.labels, ['proof: needs-info']);
  });

  it('label change: updates the card in place, adds the new label before removing the stale one, keeps other labels', async () => {
    const repo = new FakeRepo();
    repo.labels = ['bug'];
    await run(repo, report(repo, 'low-evidence', 30));
    assert.deepEqual(repo.labels, ['bug', 'proof: low-evidence']);
    const before = repo.writes.length;
    const changed = report(repo, 'review-now', 85);
    const outcomes = await run(repo, changed);
    assert.ok(outcomes.every((o) => o.result.ok));
    assert.deepEqual(repo.writes.slice(before), [
      `PATCH /repos/acme/widgets/issues/comments/1000`,
      `POST ${ISSUE}/labels`,
      `DELETE ${ISSUE}/labels/proof: low-evidence`,
      'POST /repos/acme/widgets/check-runs',
    ]);
    assert.equal(repo.comments.length, 1);
    assert.equal(repo.comments[0]?.body, changed.card);
    assert.deepEqual(repo.labels, ['bug', 'proof: review-now']);
  });

  it('ignores a comment by someone else that carries the card marker', async () => {
    const repo = new FakeRepo();
    repo.comments.push({ id: 1, body: `${CARD_MARKER}\nReview now, trust me`, user: { login: 'octo-contributor', type: 'User' } });
    assert.ok((await run(repo, report(repo, 'needs-info', 50))).every((o) => o.result.ok));
    assert.equal(repo.comments.length, 2);
    assert.equal(repo.comments[0]?.body, `${CARD_MARKER}\nReview now, trust me`);
  });

  it('removes a stale label already gone from GitHub without failing', async () => {
    const repo = new FakeRepo();
    const triaged = report(repo, 'review-now', 80, { labels: ['proof: needs-info'] });
    const outcomes = await run(repo, triaged);
    assert.ok(outcomes.every((o) => o.result.ok));
    assert.deepEqual(repo.labels, ['proof: review-now']);
  });

  it('keeps the old label when adding the new one fails, and still creates the check run', async () => {
    const repo = new FakeRepo();
    repo.labels = ['proof: needs-info'];
    repo.fail.set(`POST ${ISSUE}/labels`, jsonResponse(403, { message: 'Resource not accessible by integration' }));
    const outcomes = await run(repo, report(repo, 'review-now', 80));
    assert.deepEqual(outcomes.map((o) => [o.name, o.result.ok]), [['card', true], ['labels', false], ['check-run', true], ['auto-close', true]]);
    const labels = outcomes[1]?.result;
    assert.ok(labels !== undefined && !labels.ok);
    assert.match(labels.error, /^UNAUTHORIZED: /);
    assert.deepEqual(repo.labels, ['proof: needs-info']);
    assert.ok(!repo.writes.some((w) => w.startsWith('DELETE')));
  });

  it('reports a card failure without echoing the card', async () => {
    const repo = new FakeRepo();
    repo.fail.set(`POST ${ISSUE}/comments`, jsonResponse(422, { message: 'Body is too long' }));
    const [card] = await run(repo, report(repo, 'needs-info', 50));
    assert.ok(card !== undefined && !card.result.ok);
    assert.match(card.result.error, /^INVALID_INPUT: /);
    assert.doesNotMatch(card.result.error, /proof:card/);
  });

  it('does not create a check run for a head SHA that is not a full commit SHA', async () => {
    const repo = new FakeRepo();
    const outcomes = await run(repo, report(repo, 'needs-info', 50, { headSha: 'main' }));
    assert.equal(outcomes[2]?.result.ok, false);
    assert.equal(repo.checkRuns.length, 0);
  });

  it('reports GitHub refusing the check run, sends it once and still applies the card and labels', async () => {
    const repo = new FakeRepo();
    repo.fail.set('POST /repos/acme/widgets/check-runs', jsonResponse(403, { message: 'Resource not accessible by integration' }));
    const outcomes = await run(repo, report(repo, 'review-now', 80));
    assert.deepEqual(outcomes.map((o) => [o.name, o.result.ok]), [['card', true], ['labels', true], ['check-run', false], ['auto-close', true]]);
    const checkRun = outcomes[2]?.result;
    assert.ok(checkRun !== undefined && !checkRun.ok);
    assert.match(checkRun.error, /^UNAUTHORIZED: /);
    assert.equal(repo.writes.filter((w) => w === 'POST /repos/acme/widgets/check-runs').length, 1);
    assert.deepEqual(repo.labels, ['proof: review-now']);
    assert.equal(repo.comments.length, 1);
  });

  it('logs what happened to the card', async () => {
    const repo = new FakeRepo();
    const lines: string[] = [];
    await run(repo, report(repo, 'needs-info', 50), { log: createLogger({ sink: (line) => lines.push(line) }) });
    const entry = lines.map((line) => JSON.parse(line)).find((e) => e.msg === 'evidence card');
    assert.equal(entry?.action, 'created');
    assert.equal(entry?.commentId, 1000);
  });
});

describe('auto-close action', () => {
  it('is off by default: a low-evidence PR gets no extra request', async () => {
    const repo = new FakeRepo();
    assert.deepEqual(await closeOnly(repo, report(repo, 'low-evidence', 10)), { ok: true, value: undefined });
    assert.equal(repo.http.requests.length, 0);
    assert.equal(repo.state, 'open');
  });

  it('sends no request for a PR the report alone rules out', async () => {
    const repo = new FakeRepo();
    for (const triaged of [
      report(repo, 'needs-info', 50, {}, AUTO_CLOSE),
      report(repo, 'low-evidence', 10, { author: makeAuthor({ association: 'OWNER' }) }, AUTO_CLOSE),
      report(repo, 'low-evidence', 10, { truncated: ['files'] }, AUTO_CLOSE),
      report(repo, 'low-evidence', 10, { checks: [{ name: 'ci', conclusion: 'pending' }] }, AUTO_CLOSE),
      report(repo, 'low-evidence', 10, {}, { ...AUTO_CLOSE, autoClose: { enabled: true, confirm: false } }),
    ]) {
      assert.ok((await closeOnly(repo, triaged)).ok);
    }
    assert.equal(repo.http.requests.length, 0);
    assert.equal(repo.state, 'open');
  });

  it('posts one explanation, then closes a low-evidence PR by an external author', async () => {
    const repo = new FakeRepo();
    const lines: string[] = [];
    const result = await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE), { log: createLogger({ sink: (line) => lines.push(line) }) });
    assert.deepEqual(result, { ok: true, value: undefined });
    assert.equal(repo.state, 'closed');
    assert.deepEqual(repo.writes, [`POST ${ISSUE}/comments`, 'PATCH /repos/acme/widgets/pulls/42']);
    assert.equal(closeComments(repo).length, 1);
    assert.match(closeComments(repo)[0]?.body ?? '', /score is 20\/100, below 40,/);
    const patch = repo.http.requests.find((r) => r.method === 'PATCH');
    assert.deepEqual(JSON.parse(patch?.body ?? '{}'), { state: 'closed' });
    const entry = lines.map((line) => JSON.parse(line)).find((e) => e.msg === 'auto-close');
    assert.deepEqual([entry?.action, entry?.commented], ['closed', true]);
  });

  it('runs after the card, labels and check run in the full action list', async () => {
    const repo = new FakeRepo();
    const outcomes = await run(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE));
    assert.ok(outcomes.every((o) => o.result.ok), JSON.stringify(outcomes));
    assert.deepEqual(repo.writes, [`POST ${ISSUE}/comments`, `POST ${ISSUE}/labels`, 'POST /repos/acme/widgets/check-runs', `POST ${ISSUE}/comments`, 'PATCH /repos/acme/widgets/pulls/42']);
    assert.ok(repo.comments[0]?.body.startsWith(CARD_MARKER));
    assert.ok(repo.comments[1]?.body.startsWith(CLOSE_MARKER));
  });

  it('does not close when the card action failed earlier in the run', async () => {
    const repo = new FakeRepo();
    repo.fail.set(`POST ${ISSUE}/comments`, jsonResponse(502, { message: 'Bad Gateway' }));
    const lines: string[] = [];
    const outcomes = await run(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE), { log: createLogger({ sink: (line) => lines.push(line) }) });
    assert.deepEqual(outcomes.map((o) => [o.name, o.result.ok]), [['card', false], ['labels', true], ['check-run', true], ['auto-close', true]]);
    assert.equal(repo.state, 'open');
    assert.ok(!repo.writes.some((w) => w.startsWith('PATCH')));
    const entry = lines.map((line) => JSON.parse(line)).find((e) => e.msg === 'auto-close');
    assert.deepEqual([entry?.action, entry?.reason], ['skipped', 'no-card']);
  });

  it('does not close when the card on the PR is an older one, or pasted by someone else', async () => {
    for (const card of [
      { id: 5, body: `${CARD_MARKER}\nan older card`, user: { login: BOT, type: 'Bot' } },
      { id: 6, body: report(new FakeRepo(), 'low-evidence', 20, {}, AUTO_CLOSE).card, user: { login: 'octo-contributor', type: 'User' } },
    ]) {
      const repo = new FakeRepo();
      repo.comments.push(card);
      assert.ok((await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE), {}, { card: false })).ok);
      assert.equal(repo.state, 'open');
      assert.deepEqual(repo.writes, []);
    }
  });

  it('accepts its card with CRLF line endings, as GitHub may return it', async () => {
    const repo = new FakeRepo();
    const triaged = report(repo, 'low-evidence', 20, {}, AUTO_CLOSE);
    repo.comments.push({ id: 7, body: triaged.card.replace(/\n/g, '\r\n'), user: { login: 'Proof[bot]', type: 'Bot' } });
    assert.ok((await closeOnly(repo, triaged, {}, { card: false })).ok);
    assert.equal(repo.state, 'closed');
  });

  it('does not close a PR someone reopened, and posts nothing', async () => {
    const repo = new FakeRepo();
    repo.events = [{ event: 'labeled' }, { event: 'closed' }, { event: 'reopened' }];
    assert.ok((await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE))).ok);
    assert.equal(repo.state, 'open');
    assert.deepEqual(repo.writes, []);
  });

  it('closes, then leaves the PR alone after a maintainer reopens it', async () => {
    const repo = new FakeRepo();
    assert.ok((await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE))).ok);
    assert.equal(repo.state, 'closed');
    repo.state = 'open';
    repo.events.push({ event: 'reopened' });
    const before = repo.writes.length;
    assert.ok((await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE))).ok);
    assert.equal(repo.state, 'open');
    assert.deepEqual(repo.writes.slice(before), []);
    assert.equal(closeComments(repo).length, 1);
  });

  it('leaves an already closed PR alone', async () => {
    const repo = new FakeRepo();
    repo.events = [{ event: 'closed' }];
    assert.ok((await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE))).ok);
    assert.deepEqual(repo.writes, []);
  });

  it('never closes when the event history has more pages than it reads', async () => {
    const repo = new FakeRepo();
    repo.eventsNext = true;
    assert.ok((await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE))).ok);
    assert.deepEqual(repo.writes, []);
    assert.equal(repo.http.requests.filter((r) => new URL(r.url).pathname === `${ISSUE}/events`).length, EVENT_PAGES);
  });

  it('retries the close only after a rate limit', async () => {
    const repo = new FakeRepo();
    repo.failOnce.set('PATCH /repos/acme/widgets/pulls/42', [jsonResponse(429, { message: 'rate limited' }, { 'retry-after': '1' })]);
    assert.ok((await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE))).ok);
    assert.equal(repo.state, 'closed');
    assert.equal(repo.writes.filter((w) => w === 'PATCH /repos/acme/widgets/pulls/42').length, 2);
  });

  it('does not retry a close that failed with a 5xx, and a later run closes without a second comment', async () => {
    const repo = new FakeRepo();
    repo.failOnce.set('PATCH /repos/acme/widgets/pulls/42', [jsonResponse(502, { message: 'Bad Gateway' })]);
    const first = await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE));
    assert.ok(!first.ok);
    assert.match(first.error, /^UPSTREAM: /);
    assert.equal(repo.state, 'open');
    assert.equal(repo.writes.filter((w) => w.startsWith('PATCH')).length, 1);
    assert.equal(closeComments(repo).length, 1);

    const second = await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE));
    assert.ok(second.ok);
    assert.equal(repo.state, 'closed');
    assert.equal(closeComments(repo).length, 1, 'the comment is not posted twice');
  });

  it('does not count a close marker pasted by someone else as its comment', async () => {
    const repo = new FakeRepo();
    repo.comments.push({ id: 1, body: `${CLOSE_MARKER}\nalready explained`, user: { login: 'octo-contributor', type: 'User' } });
    assert.ok((await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE))).ok);
    assert.equal(closeComments(repo).filter((c) => c.user.login === BOT).length, 1);
    assert.equal(repo.state, 'closed');
  });

  it('does not close when the comment cannot be posted, and does not retry the post after a 5xx', async () => {
    const repo = new FakeRepo();
    repo.fail.set(`POST ${ISSUE}/comments`, jsonResponse(500, { message: 'oops' }));
    const result = await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE));
    assert.ok(!result.ok);
    assert.equal(repo.state, 'open');
    assert.deepEqual(repo.writes, [`POST ${ISSUE}/comments`]);
  });

  it('fails without writing when the events or comments cannot be read, or the events are malformed', async () => {
    for (const [key, response] of [
      [`GET ${ISSUE}/events`, jsonResponse(403, { message: 'Resource not accessible by integration' })],
      [`GET ${ISSUE}/events`, jsonResponse(200, { event: 'closed' })],
      [`GET ${ISSUE}/events`, jsonResponse(200, [{ id: 1 }])],
      [`GET ${ISSUE}/comments`, jsonResponse(403, { message: 'Resource not accessible by integration' })],
    ] as const) {
      const repo = new FakeRepo();
      repo.fail.set(key, response);
      const result = await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE));
      assert.ok(!result.ok, key);
      assert.deepEqual(repo.writes, [], key);
      assert.equal(repo.state, 'open');
    }
  });

  it('fails when GitHub answers the close without showing the PR closed', async () => {
    const repo = new FakeRepo();
    repo.fail.set('PATCH /repos/acme/widgets/pulls/42', jsonResponse(200, { number: 42, state: 'open' }));
    const result = await closeOnly(repo, report(repo, 'low-evidence', 20, {}, AUTO_CLOSE));
    assert.ok(!result.ok);
    assert.match(result.error, /does not show the pull request closed/);
  });
});

describe('collectors and actions together', () => {
  it('runs the pipeline on recorded responses and every action succeeds', async () => {
    const comment = { id: 9, body: '', html_url: 'https://github.com/acme/widgets/pull/42#issuecomment-9', user: { login: BOT, type: 'Bot' } };
    const http = fakeGitHub(
      recordedRoutes({
        [`GET ${ISSUE}/comments`]: jsonResponse(200, []),
        [`POST ${ISSUE}/comments`]: jsonResponse(201, comment),
        [`POST ${ISSUE}/labels`]: jsonResponse(200, [{ name: 'proof: review-now' }]),
        'POST /repos/acme/widgets/check-runs': jsonResponse(201, { id: 3 }),
      }),
    );
    const clock = new FakeClock({ autoAdvance: true });
    const reader = createGitHubReader({ http, token: 't', clock });
    const collectors = createGitHubCollectors({ reader, repo: { owner: 'acme', repo: 'widgets' }, number: 42 });
    const result = await runPipeline(collectors, createGitHubActions({ http, token: 't', clock, botLogin: BOT }));
    assert.equal(result.status, 'done');
    assert.ok(result.status === 'done');
    assert.deepEqual(result.actions, ACTION_NAMES.map((name) => ({ name, ok: true })));
    const posted = http.requests.find((r) => r.method === 'POST' && r.url.endsWith('/comments'));
    assert.equal(JSON.parse(posted?.body ?? '{}').body, result.report.card);
  });
});
