import { err, ok } from 'forge-core';
import { parseYaml } from 'forge-core/config';
import type { StepResult } from '../pipeline.ts';
import { describeError, isMissing, repoPath, type GitHubReader } from './github.ts';
import { mapFileContent, type RepoRef } from './map.ts';

/** Where PRoof's policy file lives, at the repository root. */
export const POLICY_PATH = '.proof.yml';
/** Largest `.proof.yml` read, in UTF-8 bytes. A policy file is a few hundred bytes; this leaves plenty of room. */
export const MAX_POLICY_BYTES = 65_536;

/**
 * Reads `.proof.yml` at commit `ref` (the PR's base, so a PR cannot loosen the policy it is checked
 * against) with `GET /repos/{owner}/{repo}/contents/.proof.yml?ref=<ref>` and parses it with
 * forge-core's YAML subset parser. Returns the parsed value for `parsePolicy`, or `undefined` when
 * there is no such file, so the defaults apply. A file over {@link MAX_POLICY_BYTES}, a folder at that
 * path, unsupported YAML (anchors, aliases, tags and the like) or a syntax error give an error result
 * naming the line and column; messages never quote the file.
 */
export async function readPolicyFile(reader: GitHubReader, repo: RepoRef, ref: string): Promise<StepResult<unknown>> {
  const path = repoPath(repo, 'contents', POLICY_PATH);
  if (path === undefined) return err('Invalid repository name');
  const read = await reader.get(path, { query: { ref } });
  if (!read.ok) return isMissing(read.error) ? ok(undefined) : err(describeError(read.error));
  const doc = mapFileContent(read.value);
  if (!doc.ok) return err(`${POLICY_PATH}: ${doc.error}`);
  const bytes = Buffer.byteLength(doc.value.text, 'utf8');
  if (bytes > MAX_POLICY_BYTES) return err(`${POLICY_PATH}: is over ${MAX_POLICY_BYTES} bytes`);
  const parsed = parseYaml(doc.value.text, { maxBytes: MAX_POLICY_BYTES });
  if (!parsed.ok) {
    const { code, message, line, column } = parsed.error;
    return err(`${POLICY_PATH} line ${line}, column ${column}: ${message} (${code})`);
  }
  return ok(parsed.value);
}
