import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ISSUES_FETCHED, VERSION, issuesToFetch, runPipeline, triagePr } from './index.ts';

test('exports a semver version string', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

test('exports the pipeline entry points', () => {
  assert.equal(typeof runPipeline, 'function');
  assert.equal(typeof triagePr, 'function');
  assert.equal(typeof issuesToFetch, 'function');
  assert.equal(MAX_ISSUES_FETCHED, 5);
});
