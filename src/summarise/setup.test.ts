import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeHttpClient, jsonResponse } from 'forge-core/http';
import { DEFAULT_POLICY, parsePolicy } from '../policy.ts';
import { makeFile, makePr } from '../../test/fixtures/pr.ts';
import { createSummariser } from './setup.ts';

const KEY = 'sk-test-PROOFKEY0123456789abcdefghijklmnop';
const env = { PROOF_LLM_KEY: KEY };
const config = { provider: 'anthropic', model: 'claude-sonnet-5-5', apiKeyEnv: 'PROOF_LLM_KEY' };

const PATCH = '@@ -1,1 +1,2 @@\n export const retries = 3;\n+export const backoffMs = 250;';
const pr = makePr({ files: [makeFile('src/retry.ts', { additions: 1, patch: PATCH })] });

const ANSWER = {
  doesWhat: 'Adds a backoff constant.',
  claimsVsReality: 'Matches the description.',
  evidence: [{ file: 'src/retry.ts', line: 2, quote: 'export const backoffMs = 250;' }],
};

/** An Anthropic Messages reply with the given text. */
const reply = (text: string, outputTokens = 60) =>
  jsonResponse(200, { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: outputTokens } });

describe('createSummariser', () => {
  it('builds a summariser from a provider config that calls the model with the key from env', async () => {
    const http = new FakeHttpClient([reply(JSON.stringify(ANSWER))]);
    const built = createSummariser(config, { http, env });
    assert.ok(built.ok);
    const outcome = await built.value(pr, DEFAULT_POLICY);
    assert.equal(outcome.status, 'ok');
    if (outcome.status !== 'ok') return;
    assert.deepEqual(outcome.summary.evidence, [{ file: 'src/retry.ts', line: 2, removed: false, quote: ANSWER.evidence[0]!.quote }]);
    assert.equal(outcome.attempts, 1);
    // 900 input and 60 output tokens at $2 / $10 per million.
    assert.ok(Math.abs(outcome.costUsd - 0.0024) < 1e-9, String(outcome.costUsd));
    assert.equal(http.requests.length, 1);
    assert.equal(http.requests[0]!.headers?.['x-api-key'], KEY);
  });

  it('repairs an invalid answer through the real adapter', async () => {
    const http = new FakeHttpClient([reply('I think it adds a constant.'), reply(JSON.stringify(ANSWER))]);
    const built = createSummariser(config, { http, env });
    assert.ok(built.ok);
    const outcome = await built.value(pr, DEFAULT_POLICY);
    assert.equal(outcome.status === 'ok' && outcome.attempts, 2);
    assert.equal(http.requests.length, 2);
  });

  it('prices the per-PR ledger with the model price, so a call that could pass $0.20 is never sent', async () => {
    const http = new FakeHttpClient([]);
    const pricey = { ...config, pricing: { inputPerMTokUsd: 100, outputPerMTokUsd: 500 } };
    const built = createSummariser(pricey, { http, env });
    assert.ok(built.ok);
    const outcome = await built.value(pr, DEFAULT_POLICY);
    assert.equal(outcome.status === 'failed' && outcome.reason, 'budget');
    assert.equal(http.requests.length, 0);
  });

  it('keeps a config budget as a cap shared by every PR', async () => {
    // One call's worst case is about $0.011 (1,024 output tokens at $10 per million); the first spends $0.0118.
    const http = new FakeHttpClient([reply(JSON.stringify(ANSWER), 1_000)]);
    const built = createSummariser({ ...config, budget: { maxUsd: 0.015, maxTokens: 100_000 } }, { http, env });
    assert.ok(built.ok);
    assert.equal((await built.value(pr, DEFAULT_POLICY)).status, 'ok');
    const second = await built.value(pr, DEFAULT_POLICY);
    assert.equal(second.status === 'failed' && second.reason, 'budget');
    assert.equal(http.requests.length, 1);
  });

  it('makes no request when the policy turns the summary off', async () => {
    const http = new FakeHttpClient([]);
    const built = createSummariser(config, { http, env });
    assert.ok(built.ok);
    const off = parsePolicy({ checks: { summary: false } });
    assert.ok(off.ok);
    assert.deepEqual(await built.value(pr, off.policy), { status: 'off' });
    assert.equal(http.requests.length, 0);
  });

  it('returns an error for an invalid config or a missing key, naming the variable but never the key', () => {
    const http = new FakeHttpClient([]);
    const typo = createSummariser({ ...config, apikeyEnv: 'X' }, { http, env });
    assert.equal(!typo.ok && typo.error.code, 'INVALID_INPUT');
    const missing = createSummariser(config, { http, env: {} });
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'INVALID_INPUT');
    assert.match(missing.error.message, /PROOF_LLM_KEY/);
    const unpriced = createSummariser({ ...config, model: 'no-such-model' }, { http, env });
    assert.equal(!unpriced.ok && unpriced.error.code, 'NOT_FOUND');
    for (const result of [typo, missing, unpriced]) assert.ok(!JSON.stringify(result).includes(KEY));
  });

  it('throws a RangeError for a maxRepairs outside 0 to 10 before building anything', () => {
    assert.throws(() => createSummariser(config, { http: new FakeHttpClient([]), env, maxRepairs: 11 }), RangeError);
  });
});
