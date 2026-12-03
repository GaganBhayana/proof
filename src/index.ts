/** PRoof: verified PR triage. */
export const VERSION = '0.0.0';

export type * from './types.ts';
export { issuesToFetch, MAX_ISSUES_FETCHED, runPipeline, triagePr } from './pipeline.ts';
export type * from './pipeline.ts';
