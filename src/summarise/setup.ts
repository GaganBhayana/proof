import { ok, type Clock, type ForgeError, type Result } from 'forge-core';
import type { HttpClient } from 'forge-core/http';
import { createProvider } from 'forge-core/llm';
import { checkMaxRepairs, summarisePr, type Summariser } from './summary.ts';

/** Dependencies for {@link createSummariser}. */
export interface SummariserSetupOptions {
  /** Sends the model requests, for example forge-core's `createFetchClient()`. */
  readonly http: HttpClient;
  /** Time source for the response cache and `retry-after` dates. Defaults to the system clock. */
  readonly clock?: Clock;
  /** Where the config's `apiKeyEnv` is looked up. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Repair turns after an invalid answer; see `summarisePr`. */
  readonly maxRepairs?: number;
}

/**
 * Builds the {@link Summariser} the App and the pipeline use from a forge-core provider config
 * (`{ provider, model, apiKeyEnv, baseUrl?, pricing?, budget?, cache? }`, see forge-core's
 * `createProvider`). The config belongs to whoever runs PRoof, never to a repository's
 * `.proof.yml`, because it names the environment variable that holds the API key and the URL
 * the key is sent to.
 *
 * Each PR's summary runs under its own ledger of `summarisePr`'s default caps ($0.20 and 40,000
 * tokens), priced with the model's price, so a call whose worst case could pass the cap is refused
 * before it is sent. A `budget` in the config is a second cap shared by every PR for the life of
 * the provider. A `cache` in the config saves nothing here: each prompt fences the PR text with a
 * fresh random id, so no two requests are the same.
 *
 * An invalid config, a missing or malformed key (named, never quoted) or a model with no price
 * comes back as forge-core's error, so the caller can refuse to start. A `maxRepairs` outside
 * 0–10 throws a `RangeError`.
 */
export function createSummariser(config: unknown, options: SummariserSetupOptions): Result<Summariser, ForgeError> {
  const maxRepairs = checkMaxRepairs(options.maxRepairs);
  const setup = createProvider(config, {
    http: options.http,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  if (!setup.ok) return setup;
  const { provider, price } = setup.value;
  const pricing = { inputPerMTokUsd: price.inputPerMTokUsd, outputPerMTokUsd: price.outputPerMTokUsd };
  return ok((pr, policy) => summarisePr(pr, { provider, policy, pricing, maxRepairs }));
}
