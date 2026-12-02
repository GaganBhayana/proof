/**
 * `npm run eval [dataset.jsonl]`: triages every labelled PR offline and prints accuracy,
 * per-priority precision and recall, and false positives on first-time contributors as
 * Markdown. Exits 1 when the dataset is invalid; a low score is a result, not a failure.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluate, parseDataset, predict, renderReport } from './harness.ts';

const path = process.argv[2] ?? join(import.meta.dirname, 'dataset.jsonl');
const parsed = parseDataset(readFileSync(path, 'utf8'));
if (!parsed.ok) {
  process.stderr.write(`Invalid dataset ${path}:\n${parsed.errors.map((e) => `  ${e}`).join('\n')}\n`);
  process.exit(1);
}
const predictions = predict(parsed.cases);
process.stdout.write(renderReport(evaluate(predictions), predictions));
