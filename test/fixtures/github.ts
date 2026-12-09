import { ForgeError } from 'forge-core';
import { FakeHttpClient, jsonResponse, type HttpResponse } from 'forge-core/http';
import { checkRunPages, commitPages, contentPayload, filePages, folderListing, HEAD_SHA, issuePayload, pullPayload, searchPayload, statusPages } from './api.ts';

/** What a route answers: a response, a transport error, or a function of the request URL. */
export type Route = HttpResponse | ForgeError | ((url: URL) => HttpResponse | ForgeError);

/** GitHub's 404 body. */
export const NOT_FOUND = jsonResponse(404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest', status: '404' });

/**
 * forge-core's fake HTTP client answering by URL path, as GitHub would. A key is a path, which
 * answers any method, or `METHOD path` (such as `DELETE /repos/…`), which wins for that method.
 * Unknown routes get {@link NOT_FOUND}. Requests are recorded in `requests`.
 */
export function fakeGitHub(routes: Readonly<Record<string, Route>>): FakeHttpClient {
  return new FakeHttpClient((request) => {
    const url = new URL(request.url);
    const key = [`${request.method} ${url.pathname}`, url.pathname].find((k) => Object.hasOwn(routes, k));
    const route = key === undefined ? undefined : routes[key];
    if (route === undefined) return NOT_FOUND;
    return typeof route === 'function' ? route(url) : route;
  });
}

/** Serves `bodies` as pages 1..n with GitHub's `Link` header (`next` and `last`), using `?page=`. */
export function paged(bodies: readonly unknown[]): Route {
  return (url) => {
    const page = Number(url.searchParams.get('page') ?? '1');
    const at = (n: number) => {
      const next = new URL(url);
      next.searchParams.set('page', String(n));
      return next.href;
    };
    const links = page < bodies.length ? [`<${at(page + 1)}>; rel="next"`, `<${at(bodies.length)}>; rel="last"`] : [];
    return jsonResponse(200, bodies[page - 1] ?? [], links.length > 0 ? { link: links.join(', ') } : {});
  };
}

const REPO = '/repos/acme/widgets';

/** Recorded-style routes for PR 42 in acme/widgets, its issue #12, CONTRIBUTING.md and PR template. */
export function recordedRoutes(overrides: Readonly<Record<string, Route>> = {}): Record<string, Route> {
  return {
    [`${REPO}/pulls/42`]: jsonResponse(200, pullPayload()),
    [`${REPO}/pulls/42/files`]: paged(filePages()),
    [`${REPO}/pulls/42/commits`]: paged(commitPages()),
    [`${REPO}/commits/${HEAD_SHA}/check-runs`]: paged(checkRunPages()),
    [`${REPO}/commits/${HEAD_SHA}/status`]: paged(statusPages()),
    '/search/issues': jsonResponse(200, searchPayload(4)),
    [`${REPO}/issues/12`]: jsonResponse(200, issuePayload()),
    [`${REPO}/contents/.github`]: jsonResponse(200, folderListing('.github', ['dir:workflows', 'PULL_REQUEST_TEMPLATE.md', 'dependabot.yml'])),
    [`${REPO}/contents`]: jsonResponse(200, folderListing('', ['dir:.github', 'dir:src', 'CONTRIBUTING.md', 'README.md', 'package.json'])),
    [`${REPO}/contents/CONTRIBUTING.md`]: jsonResponse(200, contentPayload(CONTRIBUTING)),
    [`${REPO}/contents/.github/PULL_REQUEST_TEMPLATE.md`]: jsonResponse(200, contentPayload(TEMPLATE, '.github/PULL_REQUEST_TEMPLATE.md')),
    ...overrides,
  };
}

/** A short CONTRIBUTING.md written for tests. */
export const CONTRIBUTING = '# Contributing\n\nEvery pull request must be linked to an open issue.\nBug fixes must include tests.\n';
/** A short PR template written for tests. */
export const TEMPLATE = '## Description\n\n<!-- What does this PR do? -->\n\n## Related issue\n\nFixes #\n';
