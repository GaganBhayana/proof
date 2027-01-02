import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_NAMES,
  APP_EVENTS,
  MAX_COMMENT_LENGTH,
  MAX_ISSUES_FETCHED,
  POLICY_PATH,
  VERSION,
  TRIAGE_ACTIONS,
  canRecheck,
  createEventHandler,
  createGitHubActions,
  createGitHubCollectors,
  createProofApp,
  readPolicyFile,
  issuesToFetch,
  parseCommand,
  readPermission,
  runPipeline,
  summarisePr,
  DEFAULT_MAX_USD,
  triagePr,
} from './index.ts';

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
  assert.equal(typeof readPolicyFile, 'function');
  assert.equal(POLICY_PATH, '.proof.yml');
  assert.deepEqual(ACTION_NAMES, ['card', 'labels', 'check-run', 'auto-close']);
});

test('exports the recheck command parser', () => {
  assert.deepEqual(parseCommand('/proof recheck'), { name: 'recheck' });
  assert.equal(canRecheck('write'), true);
  assert.equal(MAX_COMMENT_LENGTH, 65_536);
});

test('exports the webhook event handler and permission reader', () => {
  assert.equal(typeof createEventHandler, 'function');
  assert.equal(typeof readPermission, 'function');
  assert.deepEqual(TRIAGE_ACTIONS, ['opened', 'synchronize', 'reopened', 'edited']);
});

test('exports the GitHub App entry', () => {
  assert.equal(typeof createProofApp, 'function');
  assert.deepEqual(APP_EVENTS, ['pull_request', 'issue_comment']);
});

test('exports the AI summary', () => {
  assert.equal(typeof summarisePr, 'function');
  assert.equal(DEFAULT_MAX_USD, 0.2);
});
