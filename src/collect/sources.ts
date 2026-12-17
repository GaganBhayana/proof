import { err, ok } from 'forge-core';
import type { StepResult } from '../pipeline.ts';
import type { RuleSources, SourceDoc } from '../rules/contributing.ts';
import { describeError, isMissing, repoPath, type GitHubReader } from './github.ts';
import { mapFileContent, MAX_CONTENT_BYTES, type RepoRef } from './map.ts';

/** Folders searched for CONTRIBUTING.md and the PR template, in GitHub's order of precedence. `.gitignore` is read from the root only. */
export const SOURCE_FOLDERS: readonly string[] = ['.github', '', 'docs'];
/** CONTRIBUTING file names GitHub recognises, in any letter case. */
const CONTRIBUTING = /^contributing(?:\.(?:md|markdown|txt|rst))?$/i;
/** Single PR template names, in any letter case. A `PULL_REQUEST_TEMPLATE/` folder of several templates is not read. */
const TEMPLATE = /^pull_request_template(?:\.(?:md|markdown|txt))?$/i;
/** The ignore file Git reads; only the one at the repository root is used. */
const GITIGNORE = /^\.gitignore$/;

type SourceKind = keyof RuleSources;

/**
 * Reads CONTRIBUTING.md, the PR template and the root `.gitignore` at commit `ref` (the PR's base,
 * so a PR cannot rewrite the rules it is checked against). Each of `.github/`, the root and `docs/`
 * is listed with `GET /repos/{owner}/{repo}/contents/{folder}` until every file is found (the root
 * is always listed, since only it holds `.gitignore`); names match without letter case, except
 * `.gitignore`, and the first folder wins. A missing folder or file is not an error, and a file over
 * {@link MAX_CONTENT_BYTES} is left out. Other API errors and malformed responses give an error result.
 */
export async function collectRuleSources(reader: GitHubReader, repo: RepoRef, ref: string): Promise<StepResult<RuleSources>> {
  const base = repoPath(repo, 'contents');
  if (base === undefined) return err('Invalid repository name');
  const found: Partial<Record<SourceKind, string>> = {};
  let rootListed = false;
  for (const folder of SOURCE_FOLDERS) {
    if (found.contributing !== undefined && found.prTemplate !== undefined && rootListed) break;
    const listing = await reader.get(folder === '' ? base : `${base}/${encodeURIComponent(folder)}`, { query: { ref } });
    if (!listing.ok && !isMissing(listing.error)) return err(describeError(listing.error));
    if (folder === '') rootListed = true;
    const names = listing.ok ? fileNames(listing.value) : [];
    const kinds = [['contributing', CONTRIBUTING], ['prTemplate', TEMPLATE], ...(folder === '' ? [['gitignore', GITIGNORE] as const] : [])] as const;
    for (const [kind, pattern] of kinds) {
      const name = found[kind] === undefined ? names.find((n) => pattern.test(n)) : undefined;
      if (name !== undefined) found[kind] = folder === '' ? name : `${folder}/${name}`;
    }
  }
  const sources: { -readonly [K in SourceKind]?: SourceDoc } = {};
  for (const kind of ['contributing', 'prTemplate', 'gitignore'] as const) {
    const path = found[kind];
    if (path === undefined) continue;
    const doc = await readDoc(reader, `${base}/${path.split('/').map(encodeURIComponent).join('/')}`, ref);
    if (!doc.ok) return doc;
    if (doc.value !== undefined) sources[kind] = doc.value;
  }
  return ok(sources);
}

/** Names of the files (not folders or symlinks) small enough to read, in a contents listing. */
function fileNames(listing: unknown): string[] {
  if (!Array.isArray(listing)) return [];
  return listing.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { type, name, size } = entry as Record<string, unknown>;
    const small = typeof size === 'number' && size <= MAX_CONTENT_BYTES;
    return type === 'file' && typeof name === 'string' && small ? [name] : [];
  });
}

/** One file through {@link mapFileContent}; `undefined` when it went missing since the listing. */
async function readDoc(reader: GitHubReader, path: string, ref: string): Promise<StepResult<SourceDoc | undefined>> {
  const read = await reader.get(path, { query: { ref } });
  if (!read.ok) return isMissing(read.error) ? ok(undefined) : err(describeError(read.error));
  return mapFileContent(read.value);
}
