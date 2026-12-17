import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from 'forge-core';
import { jsonResponse } from 'forge-core/http';
import { createGitHubReader } from './github.ts';
import { MAX_CONTENT_BYTES } from './map.ts';
import { collectRuleSources } from './sources.ts';
import { BASE_SHA, contentPayload, folderListing } from '../../test/fixtures/api.ts';
import { CONTRIBUTING, fakeGitHub, recordedRoutes, TEMPLATE, type Route } from '../../test/fixtures/github.ts';

const REPO = { owner: 'acme', repo: 'widgets' };
const CONTENTS = '/repos/acme/widgets/contents';

function setup(routes: Readonly<Record<string, Route>>) {
  const http = fakeGitHub(routes);
  const reader = createGitHubReader({ http, token: 't', clock: new FakeClock({ autoAdvance: true }) });
  return { http, collect: () => collectRuleSources(reader, REPO, BASE_SHA) };
}

describe('collectRuleSources', () => {
  it('finds CONTRIBUTING.md and the PR template at the base commit', async () => {
    const { http, collect } = setup(recordedRoutes());
    const read = await collect();
    assert.ok(read.ok);
    assert.deepEqual(read.value, {
      contributing: { path: 'CONTRIBUTING.md', text: CONTRIBUTING },
      prTemplate: { path: '.github/PULL_REQUEST_TEMPLATE.md', text: TEMPLATE },
    });
    const urls = http.requests.map((r) => new URL(r.url));
    assert.deepEqual(urls.map((u) => u.pathname), [
      `${CONTENTS}/.github`,
      CONTENTS,
      `${CONTENTS}/CONTRIBUTING.md`,
      `${CONTENTS}/.github/PULL_REQUEST_TEMPLATE.md`,
    ]);
    assert.ok(urls.every((u) => u.searchParams.get('ref') === BASE_SHA));
  });

  it('prefers .github, then the root, then docs, and matches names without case', async () => {
    const { http, collect } = setup({
      [`${CONTENTS}/.github`]: jsonResponse(200, folderListing('.github', ['contributing.md', 'pull_request_template.md'])),
      [CONTENTS]: jsonResponse(200, folderListing('', ['CONTRIBUTING.md'])),
      [`${CONTENTS}/.github/contributing.md`]: jsonResponse(200, contentPayload('github one', '.github/contributing.md')),
      [`${CONTENTS}/.github/pull_request_template.md`]: jsonResponse(200, contentPayload('template', '.github/pull_request_template.md')),
    });
    const read = await collect();
    assert.ok(read.ok);
    assert.equal(read.value.contributing?.text, 'github one');
    assert.equal(read.value.prTemplate?.path, '.github/pull_request_template.md');
    assert.equal(http.requests.length, 4, 'lists the root for .gitignore, then stops once both files are found');
    assert.ok(http.requests.every((r) => !new URL(r.url).pathname.endsWith('/docs')));
  });

  it('reads the root .gitignore at the base commit, but not one in .github or docs', async () => {
    const { http, collect } = setup({
      [`${CONTENTS}/.github`]: jsonResponse(200, folderListing('.github', ['.gitignore', 'CONTRIBUTING.md'])),
      [CONTENTS]: jsonResponse(200, folderListing('', ['.gitignore', 'README.md'])),
      [`${CONTENTS}/.github/CONTRIBUTING.md`]: jsonResponse(200, contentPayload('rules', '.github/CONTRIBUTING.md')),
      [`${CONTENTS}/.gitignore`]: jsonResponse(200, contentPayload('dist/\n', '.gitignore')),
    });
    const read = await collect();
    assert.ok(read.ok);
    assert.deepEqual(read.value.gitignore, { path: '.gitignore', text: 'dist/\n' });
    assert.equal(read.value.contributing?.path, '.github/CONTRIBUTING.md');
    const paths = http.requests.map((r) => new URL(r.url));
    assert.ok(paths.every((u) => u.searchParams.get('ref') === BASE_SHA));
    assert.ok(!paths.some((u) => u.pathname.endsWith('/.github/.gitignore')));
  });

  it('matches .gitignore by its exact name and leaves out one over the size limit', async () => {
    const odd = await setup({ [CONTENTS]: jsonResponse(200, folderListing('', ['.GITIGNORE', 'gitignore'])) }).collect();
    assert.deepEqual(odd, { ok: true, value: {} });
    const { http, collect } = setup({ [CONTENTS]: jsonResponse(200, folderListing('', ['.gitignore'], MAX_CONTENT_BYTES + 1)) });
    assert.deepEqual(await collect(), { ok: true, value: {} });
    assert.ok(http.requests.every((r) => !r.url.includes('gitignore')));
  });

  it('falls back to docs/', async () => {
    const { collect } = setup({
      [`${CONTENTS}/docs`]: jsonResponse(200, folderListing('docs', ['dir:guides', 'Contributing.md', 'PULL_REQUEST_TEMPLATE'])),
      [`${CONTENTS}/docs/Contributing.md`]: jsonResponse(200, contentPayload('docs rules', 'docs/Contributing.md')),
      [`${CONTENTS}/docs/PULL_REQUEST_TEMPLATE`]: jsonResponse(200, contentPayload('docs template', 'docs/PULL_REQUEST_TEMPLATE')),
    });
    const read = await collect();
    assert.ok(read.ok);
    assert.deepEqual(read.value, {
      contributing: { path: 'docs/Contributing.md', text: 'docs rules' },
      prTemplate: { path: 'docs/PULL_REQUEST_TEMPLATE', text: 'docs template' },
    });
  });

  it('returns no sources when neither file exists (404 is not an error)', async () => {
    const { http, collect } = setup({ [CONTENTS]: jsonResponse(200, folderListing('', ['README.md', 'dir:CONTRIBUTING.md'])) });
    const read = await collect();
    assert.deepEqual(read, { ok: true, value: {} });
    assert.equal(http.requests.length, 3);
  });

  it('leaves out a listed file that is missing when read, and keeps the other', async () => {
    const { collect } = setup({
      [CONTENTS]: jsonResponse(200, folderListing('', ['CONTRIBUTING.md', 'PULL_REQUEST_TEMPLATE.md'])),
      [`${CONTENTS}/PULL_REQUEST_TEMPLATE.md`]: jsonResponse(200, contentPayload('template', 'PULL_REQUEST_TEMPLATE.md')),
    });
    const read = await collect();
    assert.deepEqual(read, { ok: true, value: { prTemplate: { path: 'PULL_REQUEST_TEMPLATE.md', text: 'template' } } });
  });

  it('leaves out a file over the size limit without reading it', async () => {
    const { http, collect } = setup({ [CONTENTS]: jsonResponse(200, folderListing('', ['CONTRIBUTING.md'], MAX_CONTENT_BYTES + 1)) });
    const read = await collect();
    assert.deepEqual(read, { ok: true, value: {} });
    assert.ok(http.requests.every((r) => !r.url.includes('CONTRIBUTING')));
  });

  it('returns other API errors and malformed files as failed results', async () => {
    const denied = await setup({ [`${CONTENTS}/.github`]: jsonResponse(403, { message: 'Resource not accessible by integration' }) }).collect();
    assert.ok(!denied.ok);
    assert.match(denied.error, /^UNAUTHORIZED: /);

    const malformed = await setup({
      [CONTENTS]: jsonResponse(200, folderListing('', ['CONTRIBUTING.md'])),
      [`${CONTENTS}/CONTRIBUTING.md`]: jsonResponse(200, { ...contentPayload('x'), content: '%%%' }),
    }).collect();
    assert.ok(!malformed.ok);
    assert.match(malformed.error, /content\.content is not base64/);
  });
});
