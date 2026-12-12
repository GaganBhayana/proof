/**
 * `npm run eval [dataset.jsonl]`: triages every labelled PR offline and prints accuracy,
 * per-priority precision and recall, false positives on first-time contributors and the
 * launch bar as Markdown. Exits 1 when the dataset cannot be read or is invalid; a low
 * score or a failed launch bar is a result, not a failure.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluate, parseDataset, predict, renderReport } from './harness.ts';

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const path = process.argv[2] ?? join(import.meta.dirname, 'dataset.jsonl');
let text: string;
try {
  text = readFileSync(path, 'utf8');
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
  fail(`Cannot read dataset ${path}: ${code}`);
}
const parsed = parseDataset(text);
if (!parsed.ok) fail(`Invalid dataset ${path}:\n${parsed.errors.map((e) => `  ${e}`).join('\n')}`);
const predictions = predict(parsed.cases);
process.stdout.write(renderReport(evaluate(predictions), predictions));
