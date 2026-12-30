import { test as base } from "@playwright/test";
import type { Page } from "@playwright/test";

import { CadenceSession, type CadenceCaseOptions } from "./session.js";

/**
 * Playwright's test API with `page` replaced by Cadence's persistent,
 * state-resetting page. Everything else — describe, hooks, `test.use`,
 * timeouts, retries, projects and reporters — is Playwright's own, so the
 * migration is one import line.
 */
export const test = base.extend<{ page: Page }, { _cadence: CadenceSession }>({
  _cadence: [
    async ({ browser }, use, workerInfo) => {
      const session = new CadenceSession(browser, workerInfo);
      await use(session);
      await session.close();
    },
    { scope: "worker", timeout: 0 },
  ],
  page: async (
    {
      _cadence,
      baseURL,
      colorScheme,
      hasTouch,
      locale,
      permissions,
      reducedMotion,
      viewport,
    },
    use,
    testInfo,
  ) => {
    const options: CadenceCaseOptions = {
      baseURL,
      colorScheme: colorScheme as string | undefined,
      hasTouch,
      locale,
      permissions,
      reducedMotion: reducedMotion as string | undefined,
      viewport: viewport ?? undefined,
    };
    const page = await _cadence.begin(options);
    try {
      await use(page);
    } finally {
      await _cadence.end(testInfo);
    }
  },
}) as unknown as typeof base;
