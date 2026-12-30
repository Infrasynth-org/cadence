/**
 * Cadence — a fast runtime for Playwright-authored browser tests.
 *
 *   import { test, expect } from "@infrasynth-org/cadence";
 *
 * The test body is unchanged; the engine boots the app once per worker,
 * resets state between tests, drives real input events and asserts through
 * fast, agent-readable messages.
 */
export { test } from "./test.js";
export { expect } from "./expect.js";
export { CadenceSession } from "./session.js";
export type { CadenceCaseOptions } from "./session.js";

export type {
  APIRequestContext,
  APIResponse,
  Browser,
  BrowserContext,
  BrowserContextOptions,
  ConsoleMessage,
  Cookie,
  Dialog,
  Download,
  ElementHandle,
  Frame,
  FrameLocator,
  JSHandle,
  Locator,
  Page,
  Request,
  Response,
  Route,
  TestInfo,
  WorkerInfo,
} from "@playwright/test";
