import { expect as pwExpect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { RAW, rawOf, sleep } from "./symbols.js";

const DEFAULT_TIMEOUT = Number(process.env.CADENCE_EXPECT_TIMEOUT ?? 10_000);
const POLL_INTERVAL = Number(process.env.CADENCE_EXPECT_INTERVAL ?? 10);

interface PollResult<T> {
  ok: boolean;
  value: T | undefined;
  error: unknown;
}

async function poll<T>(fn: () => Promise<T>, check: (value: T) => boolean, timeout: number, interval = POLL_INTERVAL): Promise<PollResult<T>> {
  const deadline = Date.now() + timeout;
  let value: T | undefined;
  let error: unknown;
  for (;;) {
    try {
      value = await fn();
      error = undefined;
      if (check(value)) return { ok: true, value, error: undefined };
    } catch (caught) {
      error = caught;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, value, error };
    await sleep(Math.min(interval, remaining));
  }
}

function describeTarget(raw: unknown): string {
  try {
    const text = String(raw);
    if (text && text !== "[object Object]") return text;
  } catch {
    // ignore
  }
  return "locator";
}

function pageUrlOf(raw: Locator): string {
  try {
    return raw.page().url();
  } catch {
    return "";
  }
}

interface Snapshot {
  url: string;
  count: number;
  visible: boolean;
  html: string;
}

async function snapshot(raw: Locator): Promise<Snapshot> {
  let count = -1;
  let visible = false;
  let html = "";
  const url = pageUrlOf(raw);
  try {
    count = await raw.count();
  } catch {
    // ignore
  }
  try {
    visible = await raw.isVisible();
  } catch {
    // ignore
  }
  try {
    html = await raw.first().evaluate(
      (element) => (element as HTMLElement).outerHTML.replace(/\s+/g, " ").slice(0, 360),
      undefined,
      { timeout: 500 },
    );
  } catch {
    // no element
  }
  return { url, count, visible, html };
}

interface ExpectState {
  raw: Locator;
  negated: boolean;
  message?: string;
  timeout: number;
}

function fail(
  state: ExpectState,
  matcher: string,
  expected: string,
  received: string,
  snap?: Snapshot,
): never {
  const lines = [
    `Cadence assertion failed: expect(${describeTarget(state.raw)})${state.negated ? ".not" : ""}.${matcher}`,
    `  Expected: ${expected}`,
    `  Received: ${received}`,
  ];
  if (state.message) lines.push(`  Message: ${state.message}`);
  if (snap) {
    if (snap.url) lines.push(`  URL: ${snap.url}`);
    lines.push(`  Matches: ${snap.count} (visible: ${snap.visible})`);
    if (snap.html) lines.push(`  DOM: ${snap.html}`);
  }
  throw new Error(lines.join("\n"));
}

function negate(condition: boolean, negated: boolean): boolean {
  return negated ? !condition : condition;
}

function asExpectTimeout(options: { timeout?: number } | undefined, fallback: number): number {
  return options?.timeout ?? fallback;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function matchesText(actual: string, expected: string | RegExp): boolean {
  if (expected instanceof RegExp) {
    expected.lastIndex = 0;
    return expected.test(actual);
  }
  return actual === normalizeText(expected);
}

function containsText(actual: string, expected: string | RegExp): boolean {
  if (expected instanceof RegExp) {
    expected.lastIndex = 0;
    return expected.test(actual);
  }
  return actual.includes(normalizeText(expected));
}

function displayExpected(expected: unknown): string {
  if (expected instanceof RegExp) return expected.toString();
  try {
    return JSON.stringify(expected);
  } catch {
    return String(expected);
  }
}

async function htmlOfFirst(raw: Locator): Promise<string> {
  try {
    return await raw.first().evaluate(
      (element) => (element as HTMLElement).outerHTML.replace(/\s+/g, " ").slice(0, 360),
      undefined,
      { timeout: 400 },
    );
  } catch {
    return "";
  }
}

function createLocatorExpectation(raw: Locator, negated: boolean, message: string | undefined, timeout: number): unknown {
  const state: ExpectState = { raw, negated, message, timeout };

  const toBeVisible = async (options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    try {
      await raw.waitFor({ state: negated ? "hidden" : "visible", timeout: limit });
    } catch {
      const snap = await snapshot(raw);
      fail(state, "toBeVisible", negated ? "hidden" : "visible", snap.visible ? "visible" : `not visible (${snap.count} matches)`, snap);
    }
  };

  const toBeHidden = async (options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    try {
      await raw.waitFor({ state: negated ? "visible" : "hidden", timeout: limit });
    } catch {
      const snap = await snapshot(raw);
      fail(state, "toBeHidden", negated ? "visible" : "hidden", snap.visible ? "visible" : `not visible (${snap.count} matches)`, snap);
    }
  };

  const toBeAttached = async (options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    try {
      await raw.waitFor({ state: negated ? "detached" : "attached", timeout: limit });
    } catch {
      const snap = await snapshot(raw);
      fail(state, "toBeAttached", negated ? "detached" : "attached", `${snap.count} matches`, snap);
    }
  };

  const toHaveCount = async (expected: number, options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const result = await poll(() => raw.count(), (value) => negate(value === expected, negated), limit);
    if (!result.ok) {
      const count = result.value ?? -1;
      fail(state, "toHaveCount", negated ? `not ${expected}` : String(expected), String(count), await snapshot(raw));
    }
  };

  const toBeEnabled = async (options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const result = await poll(() => raw.isEnabled(), (value) => negate(value, negated), limit);
    if (!result.ok) {
      const snap = await snapshot(raw);
      fail(state, "toBeEnabled", negated ? "disabled" : "enabled", result.value === undefined ? "unknown" : String(result.value), snap);
    }
  };

  const toBeDisabled = async (options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const result = await poll(() => raw.isDisabled(), (value) => negate(value, negated), limit);
    if (!result.ok) {
      const snap = await snapshot(raw);
      fail(state, "toBeDisabled", negated ? "enabled" : "disabled", result.value === undefined ? "unknown" : String(result.value), snap);
    }
  };

  const toBeChecked = async (options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const result = await poll(() => raw.isChecked(), (value) => negate(value, negated), limit);
    if (!result.ok) {
      const snap = await snapshot(raw);
      fail(state, "toBeChecked", negated ? "unchecked" : "checked", result.value === undefined ? "unknown" : String(result.value), snap);
    }
  };

  const toBeFocused = async (options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const result = await poll(
      async () => {
        if ((await raw.count()) === 0) return false;
        return raw.evaluate((element) => document.activeElement === element);
      },
      (value) => negate(value, negated),
      limit,
    );
    if (!result.ok) {
      const snap = await snapshot(raw);
      fail(state, "toBeFocused", negated ? "not focused" : "focused", result.value === undefined ? "unknown" : String(result.value), snap);
    }
  };

  const toBeInViewport = async (options: { timeout?: number; ratio?: number } = {}): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const ratio = options.ratio ?? 0;
    const result = await poll(
      async () => {
        if ((await raw.count()) === 0) return false;
        return raw.evaluate((element, minimum) => {
          const rect = (element as HTMLElement).getBoundingClientRect();
          const width = window.innerWidth;
          const height = window.innerHeight;
          const overlapWidth = Math.max(0, Math.min(rect.right, width) - Math.max(rect.left, 0));
          const overlapHeight = Math.max(0, Math.min(rect.bottom, height) - Math.max(rect.top, 0));
          const area = rect.width * rect.height;
          if (area <= 0) return false;
          const visibleRatio = (overlapWidth * overlapHeight) / area;
          return visibleRatio > 0 && visibleRatio >= minimum;
        }, ratio);
      },
      (value) => negate(value, negated),
      limit,
    );
    if (!result.ok) {
      const snap = await snapshot(raw);
      fail(state, "toBeInViewport", negated ? "outside viewport" : `in viewport (ratio ${ratio})`, String(result.value), snap);
    }
  };

  const toHaveAttribute = async (name: string, expected?: string | RegExp, options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const deadline = Date.now() + limit;
    let actual: string | null = null;
    let found = false;
    for (;;) {
      try {
        actual = await raw.getAttribute(name, { timeout: Math.max(300, Math.min(1000, deadline - Date.now())) });
        found = true;
      } catch {
        actual = null;
        found = false;
      }
      const condition =
        found &&
        (expected === undefined || (typeof expected === "string" ? actual === expected : (expected.lastIndex = 0, expected.test(actual ?? ""))));
      if (negate(condition, negated)) return;
      if (Date.now() >= deadline) break;
      await sleep(POLL_INTERVAL);
    }
    const snap = await snapshot(raw);
    fail(
      state,
      "toHaveAttribute",
      expected === undefined ? `attribute ${JSON.stringify(name)}` : `${JSON.stringify(name)}=${displayExpected(expected)}`,
      found ? `attribute ${JSON.stringify(name)}=${JSON.stringify(actual)}` : "no attribute",
      snap,
    );
  };

  const toHaveValue = async (expected: string | RegExp, options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const deadline = Date.now() + limit;
    let actual = "";
    let ok = false;
    for (;;) {
      try {
        actual = await raw.inputValue({ timeout: Math.max(300, Math.min(1000, deadline - Date.now())) });
        ok = true;
      } catch {
        ok = false;
      }
      const condition = ok && (typeof expected === "string" ? actual === expected : (expected.lastIndex = 0, expected.test(actual)));
      if (negate(condition, negated)) return;
      if (Date.now() >= deadline) break;
      await sleep(POLL_INTERVAL);
    }
    fail(state, "toHaveValue", displayExpected(expected), ok ? JSON.stringify(actual) : "no input value", await snapshot(raw));
  };

  const textsOf = async (useInnerText: boolean): Promise<string[]> =>
    raw.evaluateAll(
      (elements, inner) =>
        elements.map((element) => {
          const text = inner ? (element as HTMLElement).innerText : element.textContent;
          return (text ?? "").replace(/\s+/g, " ").trim();
        }),
      useInnerText,
    );

  const matchTextList = (
    actual: string[],
    expected: string | RegExp | Array<string | RegExp>,
    mode: "exact" | "contains",
  ): boolean => {
    const check = (text: string, pattern: string | RegExp) =>
      mode === "exact" ? matchesText(text, pattern) : containsText(text, pattern);
    if (Array.isArray(expected)) {
      if (actual.length !== expected.length) return false;
      return expected.every((pattern, index) => check(actual[index] ?? "", pattern));
    }
    if (actual.length !== 1) return false;
    return check(actual[0] ?? "", expected);
  };

  const toHaveText = async (
    expected: string | RegExp | Array<string | RegExp>,
    options?: { timeout?: number; useInnerText?: boolean },
  ): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const inner = options?.useInnerText ?? false;
    const result = await poll(
      async () => textsOf(inner),
      (texts) => negate(matchTextList(texts, expected, "exact"), negated),
      limit,
    );
    if (!result.ok) {
      fail(state, "toHaveText", displayExpected(expected), displayExpected(result.value), await snapshot(raw));
    }
  };

  const toContainText = async (
    expected: string | RegExp | Array<string | RegExp>,
    options?: { timeout?: number; useInnerText?: boolean },
  ): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const inner = options?.useInnerText ?? false;
    const result = await poll(
      async () => textsOf(inner),
      (texts) => negate(matchTextList(texts, expected, "contains"), negated),
      limit,
    );
    if (!result.ok) {
      fail(state, "toContainText", displayExpected(expected), displayExpected(result.value), await snapshot(raw));
    }
  };

  const toHaveCSS = async (name: string, expected: string | RegExp, options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const result = await poll(
      async () => {
        if ((await raw.count()) === 0) return null;
        return raw.evaluate((element, property) => getComputedStyle(element).getPropertyValue(property), name);
      },
      (value) => {
        if (value === null) return false;
        const condition = typeof expected === "string" ? value === expected : ((expected.lastIndex = 0), expected.test(value));
        return negate(condition, negated);
      },
      limit,
    );
    if (!result.ok) {
      fail(state, "toHaveCSS", displayExpected(expected), JSON.stringify(result.value), await snapshot(raw));
    }
  };

  const base = {
    [NEGATED]: negated,
    get not() {
      return createLocatorExpectation(raw, !negated, message, timeout);
    },
    toBeVisible,
    toBeHidden,
    toBeAttached,
    toHaveCount,
    toBeEnabled,
    toBeDisabled,
    toBeChecked,
    toBeFocused,
    toBeInViewport,
    toHaveAttribute,
    toHaveValue,
    toHaveText,
    toContainText,
    toHaveCSS,
  };
  return new Proxy(base, {
    get(target, property) {
      if (property in target) return Reflect.get(target, property);
      const fallback = negated ? pwExpect(raw, message as never).not : pwExpect(raw, message as never);
      const value = Reflect.get(fallback as object, property);
      return typeof value === "function" ? value.bind(fallback) : value;
    },
  });
}

function createPageExpectation(raw: Page, negated: boolean, message: string | undefined, timeout: number): unknown {
  const urlMatches = (actual: string, expected: string | RegExp): boolean => {
    if (expected instanceof RegExp) {
      expected.lastIndex = 0;
      return expected.test(actual);
    }
    try {
      return new URL(expected, actual).href === actual;
    } catch {
      return actual === expected;
    }
  };
  const toHaveURL = async (expected: string | RegExp, options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const result = await poll(() => Promise.resolve(raw.url()), (value) => negate(urlMatches(value, expected), negated), limit);
    if (!result.ok) {
      throw new Error(
        [
          `Cadence assertion failed: expect(page)${negated ? ".not" : ""}.toHaveURL`,
          `  Expected: ${displayExpected(expected)}`,
          `  Received: ${JSON.stringify(result.value)}`,
          ...(message ? [`  Message: ${message}`] : []),
        ].join("\n"),
      );
    }
  };
  const toHaveTitle = async (expected: string | RegExp, options?: { timeout?: number }): Promise<void> => {
    const limit = asExpectTimeout(options, timeout);
    const result = await poll(
      () => raw.title(),
      (value) => negate(expected instanceof RegExp ? (expected.lastIndex = 0, expected.test(value)) : value === expected, negated),
      limit,
    );
    if (!result.ok) {
      throw new Error(
        [
          `Cadence assertion failed: expect(page)${negated ? ".not" : ""}.toHaveTitle`,
          `  Expected: ${displayExpected(expected)}`,
          `  Received: ${JSON.stringify(result.value)}`,
        ].join("\n"),
      );
    }
  };
  return {
    get not() {
      return createPageExpectation(raw, !negated, message, timeout);
    },
    toHaveURL,
    toHaveTitle,
  };
}

const NEGATED = Symbol.for("@infrasynth-org/cadence.negated");

function rawPageOf(value: unknown): Page | undefined {
  if (value && typeof value === "object" && (value as Record<symbol, unknown>)[RAW]) {
    const raw = (value as Record<symbol, unknown>)[RAW] as Page;
    if (raw && typeof (raw as unknown as { goto?: unknown }).goto === "function" && typeof (raw as unknown as { url?: unknown }).url === "function") {
      return raw;
    }
  }
  return undefined;
}

function createExpect(timeout: number): typeof pwExpect {
  const fn = ((actual: unknown, message?: string): unknown => {
    const page = rawPageOf(actual);
    if (page) return createPageExpectation(page, false, message, timeout) as never;
    const locator = rawOf<Locator>(actual);
    if (locator && typeof (locator as unknown as { count?: unknown }).count === "function") {
      return createLocatorExpectation(locator, false, message, timeout);
    }
    return pwExpect(actual as never, message as never);
  }) as unknown as typeof pwExpect;

  for (const key of Object.getOwnPropertyNames(pwExpect)) {
    if (key in fn) continue;
    try {
      Object.defineProperty(fn, key, Object.getOwnPropertyDescriptor(pwExpect, key) as PropertyDescriptor);
    } catch {
      // non-configurable helper; ignore
    }
  }
  return fn;
}

export const expect = createExpect(DEFAULT_TIMEOUT);
export { rawOf, sleep, POLL_INTERVAL, DEFAULT_TIMEOUT };
export { RAW };
