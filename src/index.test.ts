import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VERSION, runPipeline, triagePr } from './index.ts';

test('exports a semver version string', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

test('exports the pipeline entry points', () => {
  assert.equal(typeof runPipeline, 'function');
  assert.equal(typeof triagePr, 'function');
});
