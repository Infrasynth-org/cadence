import type { Locator, Page } from "@playwright/test";

import { RAW, rawOf, sleep } from "./symbols.js";

/** Runtime context shared by every fast locator of one browser page. */
export interface FastContext {
  rawPage: Page;
  /** Default ceiling for one action, in milliseconds. */
  actionTimeout: number;
}

/** Locator methods that return another locator; their results are re-wrapped. */
const CHAIN_METHODS = new Set([
  "getByRole",
  "getByText",
  "getByLabel",
  "getByPlaceholder",
  "getByTestId",
  "getByTitle",
  "getByAltText",
  "locator",
  "filter",
  "nth",
  "first",
  "last",
  "and",
  "or",
  "frameLocator",
]);

/** Recursively swap Cadence wrappers for the Playwright objects they wrap. */
export function unwrapArgs(value: unknown): unknown {
  const direct = rawOf(value);
  if (direct !== undefined) return direct;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const unwrapped = unwrapArgs(item);
      if (unwrapped !== item) changed = true;
      return unwrapped;
    });
    return changed ? next : value;
  }
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      let changed = false;
      const next: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        const unwrapped = unwrapArgs(item);
        if (unwrapped !== item) changed = true;
        next[key] = unwrapped;
      }
      return changed ? next : value;
    }
  }
  return value;
}

export function describeLocator(raw: Locator): string {
  try {
    const text = String(raw);
    if (text && text !== "[object Object]") return text;
  } catch {
    // fall through to the selector
  }
  try {
    const selector = (raw as unknown as { _selector?: string })._selector;
    if (typeof selector === "string") return `locator(${JSON.stringify(selector)})`;
  } catch {
    // ignore
  }
  return "locator";
}

function actionTimeout(options: { timeout?: number } | undefined, ctx: FastContext): number {
  return options?.timeout ?? ctx.actionTimeout;
}

async function actionError(ctx: FastContext, locator: Locator, reason: string): Promise<Error> {
  let url = "";
  try {
    url = ctx.rawPage.url();
  } catch {
    // page may be closed
  }
  let snippet = "";
  try {
    snippet = await locator.evaluate(
      (element) => (element as HTMLElement).outerHTML.replace(/\s+/g, " ").slice(0, 280),
      undefined,
      { timeout: 400 },
    );
  } catch {
    // no element to show
  }
  const where = url ? ` on ${url}` : "";
  const html = snippet ? `\n  element: ${snippet}` : "";
  return new Error(`Cadence action failed on ${describeLocator(locator)}${where}: ${reason}${html}`);
}

interface ReadyOptions {
  enabled?: boolean;
  editable?: boolean;
}

/**
 * The only waiting an action does: the element must be visible, and (when the
 * action needs it) enabled or editable. Playwright's stability and
 * receives-events checks are skipped because the action itself uses
 * `force: true`; a synthetic run has no moving mouse to race and the app's own
 * assertions decide whether the interaction succeeded.
 */
async function waitReady(raw: Locator, ctx: FastContext, timeout: number, options: ReadyOptions): Promise<void> {
  try {
    await raw.waitFor({ state: "visible", timeout });
  } catch {
    throw await actionError(ctx, raw, `never became visible within ${timeout}ms`);
  }
  const deadline = Date.now() + timeout;
  for (;;) {
    let ready = true;
    try {
      if (options.enabled) ready = ready && (await raw.isEnabled());
      if (options.editable) ready = ready && (await raw.isEditable());
    } catch (error) {
      throw await actionError(ctx, raw, error instanceof Error ? error.message : String(error));
    }
    if (ready) return;
    if (Date.now() >= deadline) {
      throw await actionError(ctx, raw, `never became ${options.editable ? "editable" : "enabled"} within ${timeout}ms`);
    }
    await sleep(15);
  }
}

type ClickOptions = {
  button?: "left" | "right" | "middle";
  clickCount?: number;
  delay?: number;
  force?: boolean;
  modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift">;
  noWaitAfter?: boolean;
  position?: { x: number; y: number };
  timeout?: number;
  trial?: boolean;
};

async function realClick(raw: Locator, ctx: FastContext, method: "click" | "dblclick", options: ClickOptions = {}): Promise<void> {
  const timeout = actionTimeout(options, ctx);
  try {
    await raw[method]({ ...options, timeout } as never);
  } catch (error) {
    throw await actionError(ctx, raw, error instanceof Error ? error.message : String(error));
  }
}

/**
 * Elements whose click handlers read the pointer position or capture the
 * pointer (sliders, canvas surfaces, timeline clip/lane drag handlers). Those
 * must go through real browser input so the coordinates and pointer capture
 * are genuine.
 */
const NEEDS_REAL_POINTER = [
  "canvas",
  '[role="slider"]',
  'input[type="range"]',
  "[data-clip-id]",
  "[data-track-id]",
  "[data-timeline-lane]",
  "[data-handle]",
  "[data-annotation-canvas]",
  "[data-review-field]",
  '[draggable="true"]',
  "[data-selection]",
  "[data-canvas-selection]",
  "[data-editor-canvas]",
  // Radix menus, selects and comboboxes drive selection from real pointer
  // state (highlight, pointer capture, roving focus). Synthetic events on the
  // item do not select; send them through the real mouse.
  '[role="option"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="combobox"]',
  // Dropdown/dialog triggers: Radix opens and positions the popover from the
  // real pointer interaction; opening it synthetically leaves the popper
  // measured against a stale anchor.
  "[aria-haspopup]",
].join(",");

/**
 * A plain click (no position, no modifiers, no secondary button) is dispatched
 * to the resolved element itself. This is what makes Cadence fast and immune
 * to a closing popover or fade overlay sitting above the target at that
 * instant: the click reaches the control the test named. Default actions that
 * only the browser performs (form submit, link navigation, checkbox toggle)
 * still run through the element's own `click()`.
 */
async function fastClick(raw: Locator, ctx: FastContext, options: ClickOptions = {}): Promise<void> {
  const timeout = actionTimeout(options, ctx);
  const simple =
    !options.position &&
    !options.modifiers?.length &&
    !options.clickCount &&
    (!options.button || options.button === "left") &&
    !options.delay;
  if (!simple) {
    await realClick(raw, ctx, "click", options);
    return;
  }
  if (!options.force) await waitReady(raw, ctx, timeout, { enabled: true });
  let dispatched = false;
  try {
    dispatched = await raw.evaluate((element, riskySelector) => {
      const html = element as HTMLElement;
      if (html.matches(riskySelector) || html.closest(riskySelector)) return false;
      if (typeof html.click !== "function") return false;
      const rect = html.getBoundingClientRect();
      const x = rect.left + html.clientLeft + html.clientWidth / 2;
      const y = rect.top + html.clientTop + html.clientHeight / 2;
      const shared = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: x,
        clientY: y,
        button: 0,
        detail: 1,
      };
      html.focus({ preventScroll: true });
      html.dispatchEvent(
        new PointerEvent("pointerdown", { ...shared, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true }),
      );
      html.dispatchEvent(new MouseEvent("mousedown", { ...shared, buttons: 1 }));
      html.dispatchEvent(
        new PointerEvent("pointerup", { ...shared, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }),
      );
      html.dispatchEvent(new MouseEvent("mouseup", { ...shared, buttons: 0 }));
      html.click();
      return true;
    }, NEEDS_REAL_POINTER);
  } catch (error) {
    throw await actionError(ctx, raw, error instanceof Error ? error.message : String(error));
  }
  // Pointer-sensitive controls (menus, sliders, timeline drag surfaces) need
  // the browser's real pointer pipeline — including its stability wait, so a
  // popover that is still animating into place is not clicked off-screen.
  if (!dispatched) await realClick(raw, ctx, "click", options);
}

async function forceHover(raw: Locator, ctx: FastContext, options: ClickOptions = {}): Promise<void> {
  const timeout = actionTimeout(options, ctx);
  try {
    await raw.hover({ ...options, timeout } as never);
  } catch (error) {
    throw await actionError(ctx, raw, error instanceof Error ? error.message : String(error));
  }
}

async function forceFill(raw: Locator, ctx: FastContext, value: string, options?: { timeout?: number }): Promise<void> {
  const timeout = actionTimeout(options, ctx);
  await waitReady(raw, ctx, timeout, { enabled: true, editable: true });
  try {
    await raw.fill(value, { force: true, timeout });
  } catch (error) {
    throw await actionError(ctx, raw, error instanceof Error ? error.message : String(error));
  }
}

async function focusElement(raw: Locator, ctx: FastContext, timeout: number): Promise<void> {
  try {
    await raw.waitFor({ state: "visible", timeout });
    await raw.evaluate((element) => (element as HTMLElement).focus());
  } catch {
    throw await actionError(ctx, raw, `never became focusable within ${timeout}ms`);
  }
}

interface PressOptions {
  delay?: number;
  noWaitAfter?: boolean;
  timeout?: number;
}

interface TypeOptions extends PressOptions {
  force?: boolean;
}

async function forceCheck(raw: Locator, ctx: FastContext, checked: boolean, options: ClickOptions = {}): Promise<void> {
  const timeout = actionTimeout(options, ctx);
  try {
    if (checked) await raw.check({ ...options, timeout } as never);
    else await raw.uncheck({ ...options, timeout } as never);
  } catch (error) {
    throw await actionError(ctx, raw, error instanceof Error ? error.message : String(error));
  }
}

async function forceSelectOption(
  raw: Locator,
  ctx: FastContext,
  values: unknown,
  options?: { timeout?: number; force?: boolean },
): Promise<string[]> {
  const timeout = actionTimeout(options, ctx);
  try {
    return await raw.selectOption(values as never, { ...options, timeout } as never);
  } catch (error) {
    throw await actionError(ctx, raw, error instanceof Error ? error.message : String(error));
  }
}

/** Build the action surface for one Playwright locator. */
function createOverrides(raw: Locator, ctx: FastContext): Record<string, unknown> {
  return {
    click: (options?: ClickOptions) => fastClick(raw, ctx, options),
    dblclick: (options?: ClickOptions) => realClick(raw, ctx, "dblclick", options),
    hover: (options?: ClickOptions) => forceHover(raw, ctx, options),
    fill: (value: string, options?: { timeout?: number }) => forceFill(raw, ctx, value, options),
    clear: (options?: { timeout?: number }) => forceFill(raw, ctx, "", options),
    press: async (key: string, options: PressOptions = {}) => {
      const timeout = actionTimeout(options, ctx);
      await focusElement(raw, ctx, timeout);
      await ctx.rawPage.keyboard.press(key, { delay: options.delay });
    },
    type: async (text: string, options: TypeOptions = {}) => {
      const timeout = actionTimeout(options, ctx);
      await focusElement(raw, ctx, timeout);
      await ctx.rawPage.keyboard.type(text, { delay: options.delay });
    },
    pressSequentially: async (text: string, options: TypeOptions = {}) => {
      const timeout = actionTimeout(options, ctx);
      await focusElement(raw, ctx, timeout);
      await ctx.rawPage.keyboard.type(text, { delay: options.delay });
    },
    check: (options?: ClickOptions) => forceCheck(raw, ctx, true, options),
    uncheck: (options?: ClickOptions) => forceCheck(raw, ctx, false, options),
    selectOption: (values: unknown, options?: { timeout?: number; force?: boolean }) =>
      forceSelectOption(raw, ctx, values, options),
    focus: async (options?: { timeout?: number }) => {
      await focusElement(raw, ctx, actionTimeout(options, ctx));
    },
    blur: () => raw.evaluate((element) => (element as HTMLElement).blur()),
    scrollIntoViewIfNeeded: async (options?: { timeout?: number }) => {
      await raw.scrollIntoViewIfNeeded({ timeout: actionTimeout(options, ctx) }).catch(() => {});
    },
    tap: async (options?: ClickOptions) => {
      const timeout = actionTimeout(options, ctx);
      try {
        await raw.tap({ ...options, timeout } as never);
      } catch (error) {
        throw await actionError(ctx, raw, error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/**
 * Wrap one Playwright Locator with the fast action surface. Chain methods
 * (`getByRole`, `nth`, `filter`, ...) return new wrapped locators, so the
 * wrapper is a drop-in Locator for the test code and for Playwright's own
 * selector engine underneath.
 */
export function createFastLocator(raw: Locator, ctx: FastContext): Locator {
  const overrides = createOverrides(raw, ctx);
  return new Proxy(raw, {
    has(target, property) {
      if (property === RAW) return true;
      return Reflect.has(target, property);
    },
    get(target, property) {
      if (property === RAW) return target;
      if (typeof property === "string") {
        if (property in overrides) return overrides[property];
        if (CHAIN_METHODS.has(property)) {
          const method = (target as unknown as Record<string, (...args: unknown[]) => Locator>)[property];
          if (typeof method === "function") {
            return (...args: unknown[]) => createFastLocator(method.apply(target, unwrapArgs(args) as never[]), ctx);
          }
        }
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Locator;
}
