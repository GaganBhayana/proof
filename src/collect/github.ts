import { err, ForgeError, ok, retry, systemClock, type BackoffOptions, type Clock, type Result } from 'forge-core';
import { errorFromResponse, parseLinkHeader, type TokenSource } from 'forge-core/github';
import { describeTarget, type HttpClient, type HttpMethod, type HttpResponse } from 'forge-core/http';

/**
 * A small read-only GitHub REST reader on forge-core's HTTP client. forge-core v0.1.0's
 * `GitHubRest` has typed calls for a few endpoints only, and its pull request type drops fields
 * PRoof needs (`labels`, `author_association`, `base.repo`), so the collectors read raw JSON here
 * and check its shape with the `map.ts` mappers. Errors, retries and `Link` parsing are forge-core's.
 */

/** Query parameters added to a request URL. */
export type QueryParams = Readonly<Record<string, string | number>>;

/** Options for {@link createGitHubReader}. */
export interface GitHubReaderOptions extends BackoffOptions {
  readonly http: HttpClient;
  /** A token string, or a function returning the current one. */
  readonly token: string | TokenSource;
  /** API root. Defaults to `https://api.github.com`. */
  readonly baseUrl?: string;
  /** Defaults to `proof`. GitHub rejects requests without a user agent. */
  readonly userAgent?: string;
  /** Time source for retry waits. Defaults to the system clock. */
  readonly clock?: Clock;
  /** Attempts per request, including the first. Defaults to 3. */
  readonly maxAttempts?: number;
  /** Longest rate-limit wait honoured before giving up. Defaults to 60 000 ms. */
  readonly maxRetryAfterMs?: number;
}

/** Options for one {@link GitHubReader.get}. */
export interface GetOptions {
  readonly query?: QueryParams;
  /** Overrides the reader's attempts, for calls that should fail fast. */
  readonly maxAttempts?: number;
}

/** The pages a list call read, in order, and whether a `next` page was left unread. */
export interface ListedPages {
  readonly pages: readonly unknown[];
  readonly truncated: boolean;
}

/** Reads GitHub REST resources as untrusted JSON. Paths start with `/` and are already encoded. */
export interface GitHubReader {
  /** One `GET`; the body is parsed JSON of unknown shape. */
  get(path: string, options?: GetOptions): Promise<Result<unknown, ForgeError>>;
  /**
   * A paged `GET` with `per_page=100`, following `Link: rel="next"` up to `maxPages` pages.
   * Stopping at the cap is not an error; the result says it was `truncated`.
   */
  list(path: string, maxPages: number, query?: QueryParams): Promise<Result<ListedPages, ForgeError>>;
}

/** The most items GitHub returns per page. */
export const PER_PAGE = 100;

/** GitHub's public API root. */
export const DEFAULT_BASE_URL = 'https://api.github.com';
const API_VERSION = '2022-11-28';

/** One request for a {@link GitHubSender}. `url` is absolute; `body` is serialised as JSON. */
export interface SendRequest {
  readonly method: HttpMethod;
  readonly url: string;
  readonly body?: unknown;
  /** Attempts, including the first. Defaults to the client's `maxAttempts`, then 3. */
  readonly maxAttempts?: number;
  /** Which failures are retried. Defaults to every retryable one. */
  readonly shouldRetry?: (error: ForgeError) => boolean;
}

/** Sends one authenticated GitHub REST request; a non-2xx status is an error result. */
export type GitHubSender = (request: SendRequest) => Promise<Result<HttpResponse, ForgeError>>;

/**
 * The request core shared by the reader and PRoof's writer (`src/act/github.ts`): GitHub's
 * headers with the current token, forge-core's error mapping and retry with backoff, and one
 * request at a time, as GitHub asks of integrations. Each request waits for the previous one
 * (with its retries) to settle, even when callers run side by side.
 */
export function createGitHubSender(options: GitHubReaderOptions): GitHubSender {
  const clock = options.clock ?? systemClock;
  const token = options.token;
  const tokenSource: TokenSource = typeof token === 'string' ? () => Promise.resolve(token) : token;
  const { baseDelayMs, maxDelayMs, random, maxRetryAfterMs } = options;
  const backoff = {
    clock,
    ...(baseDelayMs === undefined ? {} : { baseDelayMs }),
    ...(maxDelayMs === undefined ? {} : { maxDelayMs }),
    ...(random === undefined ? {} : { random }),
    ...(maxRetryAfterMs === undefined ? {} : { maxRetryAfterMs }),
  };

  let queue: Promise<unknown> = Promise.resolve();
  function send(request: SendRequest): Promise<Result<HttpResponse, ForgeError>> {
    const sent = queue.then(() => attempt(request));
    queue = sent.catch(() => undefined);
    return sent;
  }

  async function attempt({ method, url, body, maxAttempts, shouldRetry }: SendRequest): Promise<Result<HttpResponse, ForgeError>> {
    const where = describeTarget({ method, url });
    return retry(async () => {
      const auth = await readToken(tokenSource, where);
      if (!auth.ok) return auth;
      const headers: Record<string, string> = {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${auth.value}`,
        'user-agent': options.userAgent ?? 'proof',
        'x-github-api-version': API_VERSION,
      };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const sent = await options.http.request({ method, url, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (!sent.ok) return sent;
      const { status } = sent.value;
      return status >= 200 && status < 300 ? ok(sent.value) : err(errorFromResponse(sent.value, where, clock.now()));
    }, { ...backoff, maxAttempts: maxAttempts ?? options.maxAttempts ?? 3, ...(shouldRetry === undefined ? {} : { shouldRetry }) });
  }

  return send;
}

/**
 * Creates a {@link GitHubReader}. Failures are forge-core `ForgeError`s with the same codes as
 * its `GitHubRest` (404 is `NOT_FOUND`, rate limits `RATE_LIMITED`, 5xx `UPSTREAM`), and
 * retryable ones are retried with backoff. Pagination links to another origin are refused so
 * the token cannot leak. Requests run one at a time (see {@link createGitHubSender}).
 */
export function createGitHubReader(options: GitHubReaderOptions): GitHubReader {
  const base = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  const root = base.href.replace(/\/+$/, '');
  const sender = createGitHubSender(options);
  const send = (url: string, maxAttempts?: number) => sender({ method: 'GET', url, ...(maxAttempts === undefined ? {} : { maxAttempts }) });

  return {
    async get(path, getOptions = {}) {
      const url = withQuery(root + path, getOptions.query ?? {});
      const response = await send(url, getOptions.maxAttempts);
      return response.ok ? parseJson(response.value, url) : response;
    },
    async list(path, maxPages, query = {}) {
      if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new RangeError(`maxPages must be a positive integer, got ${maxPages}`);
      const pages: unknown[] = [];
      let url: string | undefined = withQuery(root + path, { ...query, per_page: PER_PAGE });
      while (url !== undefined && pages.length < maxPages) {
        const response = await send(url);
        if (!response.ok) return response;
        const page = parseJson(response.value, url);
        if (!page.ok) return page;
        pages.push(page.value);
        const next = nextPage(response.value, url, base.origin);
        if (!next.ok) return next;
        url = next.value;
      }
      return ok({ pages, truncated: url !== undefined });
    },
  };
}

/** Turns a {@link ForgeError} into the plain text a `StepResult` carries. */
export function describeError(error: ForgeError): string {
  return `${error.code}: ${error.message}`;
}

/** True for a missing resource: 404, a moved one (GitHub's 301, not followed) or a deleted one (410). */
export function isMissing(error: ForgeError): boolean {
  return error.code === 'NOT_FOUND' || error.details['status'] === 410;
}

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * `/repos/{owner}/{repo}/…` with each segment URL-encoded, or `undefined` when the owner or repo
 * is not a valid GitHub name. Links from PR text name repositories, so they are checked first.
 */
export function repoPath(ref: { readonly owner: string; readonly repo: string }, ...segments: readonly (string | number)[]): string | undefined {
  const valid = (name: string) => NAME.test(name) && name !== '.' && name !== '..';
  if (!valid(ref.owner) || !valid(ref.repo)) return undefined;
  return ['', 'repos', ref.owner, ref.repo, ...segments].map((s) => encodeURIComponent(String(s))).join('/');
}

function withQuery(url: string, query: QueryParams): string {
  const target = new URL(url);
  for (const [key, value] of Object.entries(query)) target.searchParams.set(key, String(value));
  return target.href;
}

function parseJson(response: HttpResponse, url: string): Result<unknown, ForgeError> {
  try {
    return ok(JSON.parse(response.body) as unknown);
  } catch (cause) {
    return err(new ForgeError('UPSTREAM', `${describeTarget({ method: 'GET', url })}: response is not JSON`, { cause }));
  }
}

/** The absolute URL of the next page, `undefined` on the last page, or an error for a link to another origin. */
function nextPage(response: HttpResponse, from: string, origin: string): Result<string | undefined, ForgeError> {
  const link = parseLinkHeader(response.headers['link'] ?? '')['next'];
  if (link === undefined) return ok(undefined);
  let next: URL | undefined;
  try {
    next = new URL(link, from);
  } catch {
    next = undefined;
  }
  if (next === undefined || next.origin !== origin) return err(new ForgeError('UPSTREAM', 'refusing to follow a pagination link to another origin'));
  return ok(next.href);
}

/** Calls the token source; a rejection or an empty token is an error result, never echoing the cause. */
async function readToken(source: TokenSource, where: string): Promise<Result<string, ForgeError>> {
  try {
    const token = await source();
    return typeof token === 'string' && token !== '' ? ok(token) : err(new ForgeError('UNAUTHORIZED', `${where}: the token source returned no token`));
  } catch (cause) {
    return err(cause instanceof ForgeError ? cause : new ForgeError('UPSTREAM', `${where}: could not get a token`, { cause }));
  }
}
