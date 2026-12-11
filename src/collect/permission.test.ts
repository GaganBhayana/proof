import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from 'forge-core';
import { jsonResponse } from 'forge-core/http';
import { createGitHubReader } from './github.ts';
import { readPermission } from './permission.ts';
import { fakeGitHub, type Route } from '../../test/fixtures/github.ts';

const REPO = { owner: 'acme', repo: 'widgets' };
const PATH = '/repos/acme/widgets/collaborators/maintainer-mo/permission';

function setup(route?: Route) {
  const http = fakeGitHub(route === undefined ? {} : { [PATH]: route });
  const reader = createGitHubReader({ http, token: 't', clock: new FakeClock({ autoAdvance: true }) });
  return { http, read: (login = 'maintainer-mo', repo = REPO) => readPermission(reader, repo, login) };
}

describe('readPermission', () => {
  it('returns the permission field', async () => {
    for (const permission of ['admin', 'write', 'read', 'none']) {
      const { http, read } = setup(jsonResponse(200, { permission, role_name: permission, user: { login: 'maintainer-mo' } }));
      assert.deepEqual(await read(), { ok: true, value: permission });
      assert.equal(new URL(http.requests[0]?.url ?? '').pathname, PATH);
    }
  });

  it('reports a maintainer by the base permission GitHub gives', async () => {
    const { read } = setup(jsonResponse(200, { permission: 'write', role_name: 'maintain' }));
    assert.deepEqual(await read(), { ok: true, value: 'write' });
  });

  it('treats an unknown user as none', async () => {
    const { read } = setup();
    assert.deepEqual(await read(), { ok: true, value: 'none' });
  });

  it('returns an error for a server error and does not retry', async () => {
    const { http, read } = setup(jsonResponse(502, { message: 'Bad Gateway' }));
    const result = await read();
    assert.equal(result.ok, false);
    assert.equal(http.requests.length, 1);
  });

  it('returns an error for a malformed response', async () => {
    for (const body of [{ role_name: 'write' }, { permission: 3 }, ['write'], null]) {
      const { read } = setup(jsonResponse(200, body));
      assert.deepEqual(await read(), { ok: false, error: 'Malformed permission response: permission' }, JSON.stringify(body));
    }
  });

  it('refuses invalid logins and repositories without a request', async () => {
    const { http, read } = setup();
    for (const login of ['', 'proof[bot]', '../admin', 'a/b', 'x'.repeat(40), 'name with space']) {
      assert.deepEqual(await read(login), { ok: false, error: 'Invalid user login' }, login);
    }
    assert.deepEqual(await read('maintainer-mo', { owner: '..', repo: 'widgets' }), { ok: false, error: 'Invalid repository name' });
    assert.equal(http.requests.length, 0);
  });
});
