import { defineConfig } from "@playwright/test";
import type { PlaywrightTestConfig } from "@playwright/test";

/**
 * Cadence's config helper. It keeps Playwright's config surface and only
 * changes two defaults that make the difference in CI:
 *
 * - `trace: "off"` — Cadence attaches a screenshot and the page state itself
 *   on failure; continuous tracing taxes every passing test.
 * - the Cadence reporter — a compact scoreboard plus `.cadence/last-run.json`
 *   for agents, with per-test durations, failure repros and evidence paths.
 */
export function defineCadenceConfig(config: PlaywrightTestConfig): PlaywrightTestConfig {
  return defineConfig({
    ...config,
    reporter: config.reporter ?? [["@infrasynth-org/cadence/reporter"]],
    use: {
      trace: "off",
      ...config.use,
    },
  });
}

export { defineConfig };
