/**
 * GitHub REST response bodies for collector tests, trimmed to the fields PRoof reads plus a few
 * it ignores. Written for tests in the shape GitHub documents, not copied from a real repository.
 * Each builder returns a fresh object, so tests can change it freely.
 */

export const BASE_SHA = '1f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c';
export const HEAD_SHA = 'a9b8c7d6e5f40312a9b8c7d6e5f40312a9b8c7d6';

/** `GET /repos/acme/widgets/pulls/42`. */
export function pullPayload(): Record<string, any> {
  return {
    url: 'https://api.github.com/repos/acme/widgets/pulls/42',
    number: 42,
    state: 'open',
    draft: false,
    title: 'Fix crash when the config file is empty',
    body: 'Fixes #12\r\n\r\nFalls back to defaults. Related to acme/docs#7.',
    user: { login: 'octo-contributor', id: 101, type: 'User' },
    author_association: 'CONTRIBUTOR',
    labels: [{ id: 1, name: 'bug', color: 'd73a4a' }],
    head: { ref: 'fix-empty-config', sha: HEAD_SHA, repo: { full_name: 'octo-contributor/widgets' } },
    base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'acme/widgets' } },
    additions: 31,
    deletions: 2,
    changed_files: 3,
  };
}

/** Two pages of `GET .../pulls/42/files`. */
export function filePages(): Record<string, any>[][] {
  return [
    [
      {
        sha: 'c'.repeat(40),
        filename: 'src/config.ts',
        status: 'modified',
        additions: 8,
        deletions: 2,
        changes: 10,
        patch: "@@ -10,2 +10,8 @@ export function loadConfig(text: string) {\n-  return JSON.parse(text);\n+  if (text.trim() === '') return DEFAULTS;\n+  return JSON.parse(text);",
      },
      {
        sha: 'd'.repeat(40),
        filename: 'src/config.test.ts',
        status: 'added',
        additions: 20,
        deletions: 0,
        changes: 20,
        patch: "@@ -0,0 +1,3 @@\n+test('empty config', () => {\n+  assert.deepEqual(loadConfig(''), DEFAULTS);\n+});",
      },
    ],
    [{ sha: 'e'.repeat(40), filename: 'docs/config.md', previous_filename: 'docs/configuration.md', status: 'renamed', additions: 3, deletions: 0, changes: 3 }],
  ];
}

/** One page of `GET .../pulls/42/commits`, oldest first. */
export function commitPages(): Record<string, any>[][] {
  return [
    [
      { sha: 'f'.repeat(40), commit: { message: 'fix: handle empty config file', author: { name: 'Octo' } } },
      { sha: '0'.repeat(40), commit: { message: 'test: cover empty config\n\nSigned-off-by: Octo <octo@example.com>', author: { name: 'Octo' } } },
    ],
  ];
}

/** One page of `GET .../commits/{head}/check-runs`. */
export function checkRunPages(): Record<string, any>[] {
  return [
    {
      total_count: 3,
      check_runs: [
        { id: 1, name: 'ci / test', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
        { id: 2, name: 'ci / lint', status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } },
        { id: 3, name: 'ci / e2e', status: 'in_progress', conclusion: null, app: { slug: 'github-actions' } },
      ],
    },
  ];
}

/** One page of `GET .../commits/{head}/status` (combined status; its `statuses` are paged). */
export function statusPages(): Record<string, any>[] {
  return [
    {
      state: 'failure',
      sha: HEAD_SHA,
      total_count: 2,
      statuses: [
        { context: 'ci/circleci', state: 'success', description: 'Your tests passed' },
        { context: 'coverage', state: 'error', description: 'Upload failed' },
      ],
    },
  ];
}

/** `GET /repos/acme/widgets/issues/12`. */
export function issuePayload(): Record<string, any> {
  return {
    number: 12,
    title: 'Crash when config file is empty',
    body: 'Running `widgets build` with an empty widgets.config.json throws a TypeError in loadConfig.',
    state: 'open',
    labels: [{ name: 'bug' }, 'good first issue'],
    user: { login: 'reporter' },
  };
}

/** `GET /repos/acme/widgets/contents/{path}` for a small text file, base64 in 60-character lines as GitHub sends it. */
export function contentPayload(text: string, path = 'CONTRIBUTING.md'): Record<string, any> {
  const encoded = Buffer.from(text, 'utf8').toString('base64').replace(/.{60}/g, '$&\n');
  return { type: 'file', encoding: 'base64', size: Buffer.byteLength(text), name: path.split('/').pop(), path, content: encoded, sha: '9'.repeat(40) };
}

/** `GET /search/issues?q=repo:acme/widgets is:pr author:…&per_page=1`, trimmed to one item: PR `first` (default this PR, 42). */
export function searchPayload(totalCount: number, incomplete = false, first = 42): Record<string, any> {
  const items = totalCount === 0 ? [] : [{ number: first, title: 'Fix crash when the config file is empty', pull_request: { url: `https://api.github.com/repos/acme/widgets/pulls/${first}` } }];
  return { total_count: totalCount, incomplete_results: incomplete, items };
}

/** `GET /repos/acme/widgets/contents/{folder}`: a folder listing of files (and `dir:` names as folders). */
export function folderListing(folder: string, names: readonly string[], size = 512): Record<string, any>[] {
  return names.map((entry) => {
    const isDir = entry.startsWith('dir:');
    const name = isDir ? entry.slice(4) : entry;
    const path = folder === '' ? name : `${folder}/${name}`;
    return { type: isDir ? 'dir' : 'file', name, path, size: isDir ? 0 : size, sha: '8'.repeat(40), url: `https://api.github.com/repos/acme/widgets/contents/${path}` };
  });
}
