import type { Browser, BrowserContext, Page, TestInfo, WorkerInfo } from "@playwright/test";

import { createFastLocator, type FastContext } from "./fast-locator.js";
import { RAW, sleep } from "./symbols.js";

/** Options the test fixture resolves from `test.use(...)` and the project config. */
export interface CadenceCaseOptions {
  baseURL?: string;
  locale?: string;
  hasTouch?: boolean;
  reducedMotion?: string;
  colorScheme?: string;
  viewport?: { width: number; height: number };
  permissions?: string[];
}

interface InitScript {
  source: string;
  arg: unknown;
  isFunction: boolean;
}

interface TrackedListener {
  event: string;
  handler: (...args: never[]) => void;
}

interface PageOriginals {
  on: (event: string, handler: (...args: never[]) => void) => unknown;
  once: (event: string, handler: (...args: never[]) => void) => unknown;
  addListener: (event: string, handler: (...args: never[]) => void) => unknown;
  removeListener: (event: string, handler: (...args: never[]) => void) => unknown;
  route: (...args: never[]) => unknown;
  goto: (url: string, options?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
  reload: (options?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
  addInitScript: (script: never, arg?: unknown) => Promise<unknown>;
  unrouteAll: ((options?: { behavior?: "ignoreErrors" | "wait" }) => Promise<unknown>) | undefined;
  url: () => string;
  screenshot: (options?: { type?: "png" | "jpeg"; timeout?: number }) => Promise<Buffer>;
  content: () => Promise<string>;
}

interface PageEntry {
  key: string;
  baseURL: string;
  context: BrowserContext;
  rawPage: Page;
  ctx: FastContext;
  originals: PageOriginals;
  listeners: TrackedListener[];
  initScripts: InitScript[];
  autoListeners: TrackedListener[];
  consoleErrors: string[];
  pageErrors: string[];
  routes: boolean;
  bridge: boolean | null;
  fresh: boolean;
  viewport?: { width: number; height: number };
}

const DEFAULT_BASE_URL = process.env.CADENCE_BASE_URL ?? "http://localhost:5173";
const ENTRY_PATH = process.env.CADENCE_ENTRY ?? "/login";
const BRIDGE_GLOBAL = process.env.CADENCE_BRIDGE ?? "__cadence";
const DEFAULT_ACTION_TIMEOUT = Number(process.env.CADENCE_ACTION_TIMEOUT ?? 15_000);
const NAVIGATION_TIMEOUT = Number(process.env.CADENCE_NAVIGATION_TIMEOUT ?? 30_000);
const BRIDGE_WAIT_TIMEOUT = Number(process.env.CADENCE_BRIDGE_WAIT ?? 12_000);

function normalizeBaseURL(value: string | undefined): string {
  return (value || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function contextKey(options: CadenceCaseOptions): string {
  return JSON.stringify([
    options.baseURL ?? "",
    options.locale ?? "",
    Boolean(options.hasTouch),
    options.reducedMotion ?? "",
    options.colorScheme ?? "",
  ]);
}

function isSpaUrl(target: URL, base: string): boolean {
  const origin = new URL(base);
  if (target.origin !== origin.origin) return false;
  if (target.pathname.startsWith("/e2e/") || target.pathname.startsWith("/api/")) return false;
  if (/\.[a-z0-9]{2,5}$/i.test(target.pathname)) return false;
  return true;
}

function navigationPath(target: URL): string {
  return `${target.pathname}${target.search}${target.hash}`;
}

/**
 * One browser session per Playwright worker. The app is booted once per
 * context shape (desktop, touch, ...), every test starts from cleared storage
 * and mock state, and navigation happens through the app's own router. When
 * the app has no `__cadence` bridge the session degrades to a fresh page per
 * test, so Cadence can still speed up third-party apps safely.
 */
export class CadenceSession {
  private readonly browser: Browser;
  readonly workerInfo: WorkerInfo;
  private readonly entries = new Map<string, PageEntry>();
  private readonly freshEntries = new Set<PageEntry>();
  private current: PageEntry | null = null;
  private closed = false;

  constructor(browser: Browser, workerInfo: WorkerInfo) {
    this.browser = browser;
    this.workerInfo = workerInfo;
  }

  get index(): number {
    return this.workerInfo.workerIndex;
  }

  /** Begin one test: returns the patched, state-cleared page for it. */
  async begin(options: CadenceCaseOptions): Promise<Page> {
    if (this.closed) throw new Error("Cadence session is closed");
    const baseURL = normalizeBaseURL(options.baseURL);
    const normalized: CadenceCaseOptions = { ...options, baseURL };
    const key = contextKey(normalized);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = await this.createEntry(key, normalized, false);
      this.entries.set(key, entry);
    }
    let fresh = false;
    if (entry.bridge === false) {
      // No in-app bridge: isolate each test with a fresh page and real loads.
      entry = await this.createEntry(key, normalized, true);
      fresh = true;
    }
    this.current = entry;

    // Cookies and web storage are the persistent state the browser carries
    // between tests; both are cleared before the app is mounted for the test.
    await entry.context.clearCookies().catch(() => {});
    await this.clearStorage(entry);
    if (options.viewport) await this.setViewport(entry, options.viewport);
    // Media emulation and the pointer are page-level state that a fresh
    // context would reset. A test that drove the OS colour scheme or reduced
    // motion must not tint the next test.
    await entry.rawPage
      .emulateMedia({
        colorScheme: (options.colorScheme ?? "light") as never,
        reducedMotion: (options.reducedMotion ?? "no-preference") as never,
      })
      .catch(() => {});
    await entry.rawPage.mouse.move(0, 0).catch(() => {});
    await entry.rawPage.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await entry.context.clearPermissions().catch(() => {});
    if (options.permissions?.length) {
      await entry.context.grantPermissions(options.permissions, { origin: baseURL }).catch(() => {});
    }

    entry.listeners = [];
    entry.initScripts = [];
    entry.routes = false;
    entry.consoleErrors = [];
    entry.pageErrors = [];
    this.attachAutoListeners(entry);

    if (entry.bridge && !fresh) {
      // Unmount, reset the mock module state and drop query caches. Running
      // this in the app keeps the JS realm warm while restoring the state a
      // fresh page would have.
      await entry.rawPage
        .evaluate(
          ({ globalName, entryPath }) => {
            const bridge = (window as unknown as Record<string, { reset?: (path: string) => unknown }>)[globalName];
            return bridge?.reset?.(entryPath);
          },
          { globalName: BRIDGE_GLOBAL, entryPath: ENTRY_PATH },
        )
        .catch(() => {});
    }
    return entry.rawPage;
  }

  /** Finish one test: remove listeners/routes, close fallback pages, attach failure evidence. */
  async end(testInfo: TestInfo): Promise<void> {
    const entry = this.current;
    if (!entry) return;
    this.current = null;
    const failed = testInfo.status !== testInfo.expectedStatus;
    if (failed) await this.attachFailure(entry, testInfo);
    await this.cleanupEntry(entry);
    if (entry.fresh) {
      this.freshEntries.delete(entry);
      await entry.context.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.current = null;
    for (const entry of [...this.entries.values(), ...this.freshEntries]) {
      await this.cleanupEntry(entry).catch(() => {});
      await entry.context.close().catch(() => {});
    }
    this.entries.clear();
    this.freshEntries.clear();
  }

  // --- page lifecycle -------------------------------------------------------

  private async createEntry(key: string, options: CadenceCaseOptions, fresh: boolean): Promise<PageEntry> {
    const baseURL = normalizeBaseURL(options.baseURL);
    const context = await this.browser.newContext({
      baseURL,
      locale: options.locale,
      hasTouch: options.hasTouch,
      reducedMotion: options.reducedMotion as never,
      colorScheme: options.colorScheme as never,
      viewport: options.viewport,
      acceptDownloads: true,
    });
    const rawPage = await context.newPage();
    const originals: PageOriginals = {
      on: rawPage.on.bind(rawPage) as never,
      once: rawPage.once.bind(rawPage) as never,
      addListener: rawPage.addListener.bind(rawPage) as never,
      removeListener: rawPage.removeListener.bind(rawPage) as never,
      route: rawPage.route.bind(rawPage) as never,
      goto: rawPage.goto.bind(rawPage) as never,
      reload: rawPage.reload.bind(rawPage) as never,
      addInitScript: rawPage.addInitScript.bind(rawPage) as never,
      unrouteAll: typeof rawPage.unrouteAll === "function" ? (rawPage.unrouteAll.bind(rawPage) as never) : undefined,
      url: rawPage.url.bind(rawPage),
      screenshot: rawPage.screenshot.bind(rawPage),
      content: rawPage.content.bind(rawPage),
    };
    const entry: PageEntry = {
      key,
      baseURL,
      context,
      rawPage,
      ctx: { rawPage, actionTimeout: DEFAULT_ACTION_TIMEOUT },
      originals,
      listeners: [],
      initScripts: [],
      autoListeners: [],
      consoleErrors: [],
      pageErrors: [],
      routes: false,
      bridge: null,
      fresh,
      viewport: options.viewport,
    };
    if (fresh) this.freshEntries.add(entry);
    this.patchPage(entry);
    try {
      await originals.goto(`${baseURL}${ENTRY_PATH}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    } catch (error) {
      throw new Error(`Cadence could not open ${baseURL}${ENTRY_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    }
    entry.bridge = await this.detectBridge(entry);
    return entry;
  }

  private async detectBridge(entry: PageEntry): Promise<boolean> {
    try {
      await entry.rawPage.waitForFunction(
        (globalName) => Boolean((window as unknown as Record<string, { ready?: boolean }>)[globalName]?.ready),
        BRIDGE_GLOBAL,
        { timeout: BRIDGE_WAIT_TIMEOUT },
      );
      return true;
    } catch {
      return false;
    }
  }

  private async hasBridge(entry: PageEntry): Promise<boolean> {
    // Always ask the document: a link or IAM redirect can replace it with a
    // page (or another origin) that no longer has the bridge.
    try {
      entry.bridge = await entry.rawPage.evaluate(
        (globalName) => Boolean((window as unknown as Record<string, { open?: unknown }>)[globalName]?.open),
        BRIDGE_GLOBAL,
      );
    } catch {
      entry.bridge = false;
    }
    return entry.bridge;
  }

  private async clearStorage(entry: PageEntry): Promise<void> {
    try {
      await entry.rawPage.evaluate(() => {
        try {
          window.localStorage.clear();
          window.sessionStorage.clear();
        } catch {
          // a cross-origin or sandboxed document has no usable storage
        }
      });
    } catch {
      // ignore: nothing to clear
    }
  }

  private async setViewport(entry: PageEntry, viewport: { width: number; height: number }): Promise<void> {
    const current = entry.rawPage.viewportSize();
    if (current && current.width === viewport.width && current.height === viewport.height) return;
    await entry.rawPage.setViewportSize(viewport).catch(() => {});
    entry.viewport = viewport;
  }

  private attachAutoListeners(entry: PageEntry): void {
    const consoleHandler = (message: { type: () => string; text: () => string }) => {
      try {
        if (message.type() === "error") {
          let where = "";
          try {
            const location = (message as unknown as { location?: () => { url?: string } }).location?.();
            if (location?.url) where = ` [${location.url}]`;
          } catch {
            // older Playwright shapes
          }
          if (process.env.CADENCE_DEBUG) console.error(`[cadence:console] ${message.text()}${where}`);
          entry.consoleErrors.push(`${message.text().slice(0, 2000)}${where}`);
        }
      } catch {
        // ignore
      }
    };
    const pageErrorHandler = (error: Error) => {
      entry.pageErrors.push((error?.stack || error?.message || String(error)).slice(0, 4000));
    };
    entry.originals.on("console", consoleHandler as never);
    entry.originals.on("pageerror", pageErrorHandler as never);
    entry.autoListeners = [
      { event: "console", handler: consoleHandler as never },
      { event: "pageerror", handler: pageErrorHandler as never },
    ];
  }

  private async cleanupEntry(entry: PageEntry): Promise<void> {
    for (const listener of [...entry.autoListeners, ...entry.listeners].reverse()) {
      try {
        entry.originals.removeListener(listener.event, listener.handler);
      } catch {
        // page may already be gone
      }
    }
    entry.autoListeners = [];
    entry.listeners = [];
    entry.initScripts = [];
    if (entry.routes && entry.originals.unrouteAll) {
      await entry.originals.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    }
    entry.routes = false;
  }

  private async attachFailure(entry: PageEntry, testInfo: TestInfo): Promise<void> {
    const parts: string[] = [];
    try {
      parts.push(`URL: ${entry.originals.url()}`);
    } catch {
      // ignore
    }
    if (entry.pageErrors.length) parts.push(`Page errors:\n${entry.pageErrors.join("\n")}`);
    if (entry.consoleErrors.length) {
      parts.push(`Console errors (${entry.consoleErrors.length}):\n${entry.consoleErrors.slice(-10).join("\n")}`);
    }
    let html = "";
    try {
      html = await entry.originals.content();
    } catch {
      // ignore
    }
    if (parts.length || html) {
      const body = [parts.join("\n\n"), html ? `\nHTML:\n${html.slice(0, 200_000)}` : ""].join("\n");
      await testInfo.attach("cadence-page-state", { body, contentType: "text/plain" }).catch(() => {});
    }
    try {
      const screenshot = await entry.originals.screenshot({ type: "png", timeout: 5000 });
      await testInfo.attach("cadence-failure", { body: screenshot, contentType: "image/png" }).catch(() => {});
    } catch {
      // a closed or navigated page cannot be screenshotted
    }
  }

  // --- navigation -----------------------------------------------------------

  private async runInitScripts(entry: PageEntry): Promise<void> {
    for (const script of entry.initScripts) {
      try {
        if (script.isFunction) {
          await entry.rawPage.evaluate(
            ({ source, arg }) => {
              // eslint-disable-next-line no-eval
              const fn = (0, eval)(`(${source})`);
              return typeof fn === "function" ? fn(arg) : undefined;
            },
            { source: script.source, arg: script.arg },
          );
        } else {
          await entry.rawPage.evaluate(({ source }) => {
            // eslint-disable-next-line no-eval
            (0, eval)(source);
          }, { source: script.source });
        }
      } catch (error) {
        throw new Error(`Cadence init script failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async bridgeCall<T = unknown>(entry: PageEntry, method: string, args: unknown[], timeout: number): Promise<T> {
    const call = entry.rawPage.evaluate(
      ({ globalName, method, args }) => {
        const bridge = (window as unknown as Record<string, Record<string, (...params: unknown[]) => unknown>>)[globalName];
        const fn = bridge?.[method];
        if (typeof fn !== "function") throw new Error(`the page has no ${globalName}.${method} bridge`);
        return fn.apply(bridge, args);
      },
      { globalName: BRIDGE_GLOBAL, method, args },
    );
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Cadence navigation timed out after ${timeout}ms`)), timeout);
    });
    try {
      return (await Promise.race([call, timeoutPromise])) as T;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async softOpen(entry: PageEntry, target: URL, timeout: number): Promise<void> {
    await this.bridgeCall(entry, "open", [navigationPath(target)], timeout);
  }

  private async realGoto(entry: PageEntry, target: URL, options?: { timeout?: number; waitUntil?: string }): Promise<void> {
    await this.runInitScripts(entry);
    await entry.originals.goto(target.href, {
      waitUntil: (options?.waitUntil ?? "load") as never,
      timeout: options?.timeout ?? NAVIGATION_TIMEOUT,
    });
    const bridge = await this.hasBridge(entry);
    if (bridge) {
      // The document was replaced; init scripts stored on the page must be
      // applied before the app sees them. Re-open softly so storage flags set
      // by an init script are honoured.
      if (entry.initScripts.length) {
        await this.runInitScripts(entry);
        await this.softOpen(entry, target, options?.timeout ?? NAVIGATION_TIMEOUT);
      }
    }
  }

  async goto(entry: PageEntry, url: string, options?: { timeout?: number; waitUntil?: string }): Promise<void> {
    const targetBase = entry.baseURL;
    const target = new URL(url, targetBase);
    const timeout = options?.timeout ?? NAVIGATION_TIMEOUT;
    if (!isSpaUrl(target, targetBase)) {
      await this.realGoto(entry, target, options);
      return;
    }
    // A test that records network requests is observing what the document
    // fetches; a soft navigation would reuse chunks already in memory and
    // report fewer requests than a person's reload. Give it a real load.
    const watchingNetwork = entry.listeners.some(
      (listener) =>
        listener.event === "request" ||
        listener.event === "requestfailed" ||
        listener.event === "requestfinished" ||
        listener.event === "response",
    );
    if (watchingNetwork) {
      await this.realGoto(entry, target, options);
      return;
    }
    if (await this.hasBridge(entry)) {
      const beforeUrl = entry.rawPage.url();
      try {
        await this.runInitScripts(entry);
        await this.softOpen(entry, target, timeout);
        return;
      } catch (error) {
        if (process.env.CADENCE_DEBUG) {
          console.error(`[cadence] soft navigation to ${target.pathname} failed, reloading: ${error instanceof Error ? error.message : error}`);
        }
        // An app guard can start a full-document redirect (an IAM flow, for
        // example) while the soft navigation is loading. The bridge evaluate
        // then dies with "execution context destroyed"; the redirect is the
        // navigation the test wanted, so wait for it instead of starting a
        // second, competing goto.
        const redirected = await this.awaitDocumentChange(entry, beforeUrl, timeout);
        if (redirected) return;
        entry.bridge = null;
      }
    }
    // First navigation after a real load (or a page without the bridge): a
    // real load at the target is the only correct behaviour.
    entry.bridge = null;
    await entry.originals.goto(target.href, { waitUntil: (options?.waitUntil ?? "domcontentloaded") as never, timeout });
    if (entry.initScripts.length) {
      await this.runInitScripts(entry);
      const hasBridge = await this.hasBridge(entry);
      if (hasBridge) await this.softOpen(entry, target, timeout);
    } else {
      entry.bridge = await this.detectBridge(entry);
    }
  }

  async reload(entry: PageEntry): Promise<void> {
    const target = new URL(entry.rawPage.url());
    const targetBase = entry.baseURL;
    if (!isSpaUrl(target, targetBase) || !(await this.hasBridge(entry))) {
      await entry.originals.reload({ waitUntil: "load", timeout: NAVIGATION_TIMEOUT });
      entry.bridge = null;
      entry.bridge = await this.detectBridge(entry);
      return;
    }
    await this.runInitScripts(entry);
    await this.bridgeCall(entry, "reload", [], NAVIGATION_TIMEOUT);
  }

  /** True when the page replaced its document (and possibly its URL) on its own. */
  private async awaitDocumentChange(entry: PageEntry, beforeUrl: string, timeout: number): Promise<boolean> {
    const deadline = Math.min(Date.now() + 3000, Date.now() + timeout);
    let changed = false;
    while (Date.now() < deadline) {
      try {
        if (entry.rawPage.url() !== beforeUrl) {
          changed = true;
          break;
        }
      } catch {
        break;
      }
      await sleep(20);
    }
    if (!changed) return false;
    await entry.rawPage.waitForLoadState("domcontentloaded", { timeout }).catch(() => {});
    entry.bridge = null;
    entry.bridge = await this.detectBridge(entry);
    return true;
  }

  // --- page patching --------------------------------------------------------

  private patchPage(entry: PageEntry): void {
    const page = entry.rawPage;
    const originals = entry.originals;
    const record = (event: string, handler: (...args: never[]) => void, once: boolean) => {
      entry.listeners.push({ event, handler });
      return once ? originals.once(event, handler) : originals.on(event, handler);
    };
    page.on = ((event: string, handler: (...args: never[]) => void) => record(event, handler, false)) as unknown as Page["on"];
    page.addListener = page.on;
    page.once = ((event: string, handler: (...args: never[]) => void) => record(event, handler, true)) as unknown as Page["once"];
    page.removeListener = ((event: string, handler: (...args: never[]) => void) => {
      const index = entry.listeners.findIndex((listener) => listener.event === event && listener.handler === handler);
      if (index >= 0) entry.listeners.splice(index, 1);
      return originals.removeListener(event, handler);
    }) as unknown as Page["removeListener"];
    page.off = page.removeListener as unknown as Page["off"];
    page.route = ((...args: never[]) => {
      entry.routes = true;
      return (originals.route as (...params: never[]) => unknown)(...args);
    }) as unknown as Page["route"];
    page.goto = ((url: string, options?: { timeout?: number; waitUntil?: string }) =>
      this.goto(entry, url, options).then(() => null)) as unknown as Page["goto"];
    page.reload = (() => this.reload(entry).then(() => null)) as unknown as Page["reload"];
    page.addInitScript = ((script: never, arg?: unknown) => {
      if (typeof script === "function") {
        entry.initScripts.push({ source: Function.prototype.toString.call(script), arg, isFunction: true });
      } else {
        entry.initScripts.push({ source: String(script), arg, isFunction: false });
      }
      return Promise.resolve({ dispose: async () => undefined });
    }) as unknown as Page["addInitScript"];
    Object.defineProperty(page, RAW, { value: page, configurable: true });

    const locatorFactories = {
      getByRole: page.getByRole.bind(page),
      getByText: page.getByText.bind(page),
      getByLabel: page.getByLabel.bind(page),
      getByPlaceholder: page.getByPlaceholder.bind(page),
      getByTestId: page.getByTestId.bind(page),
      getByTitle: page.getByTitle.bind(page),
      getByAltText: page.getByAltText.bind(page),
      locator: page.locator.bind(page),
    };
    for (const [name, factory] of Object.entries(locatorFactories)) {
      (page as unknown as Record<string, unknown>)[name] = (...args: unknown[]) =>
        createFastLocator((factory as (...params: unknown[]) => never)(...args), entry.ctx);
    }
  }
}

/** Wait one animation frame so a freshly mounted route has committed. */
export async function settleFrame(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

/** Small helper used by the test fixture to pace retries. */
export async function pause(ms: number): Promise<void> {
  await sleep(ms);
}

export { RAW };
