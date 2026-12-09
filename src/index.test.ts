import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_NAMES, MAX_ISSUES_FETCHED, VERSION, createGitHubActions, createGitHubCollectors, issuesToFetch, runPipeline, triagePr } from './index.ts';

test('exports a semver version string', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

test('exports the pipeline entry points', () => {
  assert.equal(typeof runPipeline, 'function');
  assert.equal(typeof triagePr, 'function');
  assert.equal(typeof issuesToFetch, 'function');
  assert.equal(MAX_ISSUES_FETCHED, 5);
});

test('exports the GitHub collectors and actions', () => {
  assert.equal(typeof createGitHubCollectors, 'function');
  assert.equal(typeof createGitHubActions, 'function');
  assert.deepEqual(ACTION_NAMES, ['card', 'labels', 'check-run']);
});
