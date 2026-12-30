# Cadence

Cadence runs Playwright-style browser tests in one live page per worker and ships a config-driven CI engine for the repository that uses it. The runtime and the CI toolkit are MIT licensed and live in this repository.

- **Runtime** — a small layer over Playwright that keeps the app mounted between tests, resets state like a reload, and executes clicks and assertions in the page.
- **CI toolkit** — one job, a dependency graph of gates, affected-test selection, persistent caches, and a JSON summary. It installs into any repository with `init-ci`.

## Quick start

```bash
npm install -D @infrasynth-org/cadence
npx @infrasynth-org/cadence init-ci
```

`init-ci` writes `ci/cadence/`, `ci/run.mjs`, a starter `ci/cadence.config.mjs`, and a workflow file (`.forgejo/workflows/ci.yml` on Forgejo, `.github/workflows/ci.yml` on GitHub). Commit those files and run `node ci/run.mjs` on a runner with Node 20 or newer.

For browser tests, install the runtime as a dev dependency and change each spec's import:

```ts
import { test, expect } from "@infrasynth-org/cadence";

test("a workspace member cannot open billing", async ({ page }) => {
  await page.goto("/login");
  await page.locator("#email").fill("grace@example.com");
  await page.locator("#password").fill("demo-password");
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("link", { name: "Facturación" })).toHaveCount(0);
});
```

`test.use`, `test.describe`, hooks, retries, projects, `--grep`, `--shard` and the browser engine still come from Playwright.

## Browser runtime

### Why the runtime is faster

| Cost in a plain Playwright suite | Cadence's approach |
| --- | --- |
| A document load, bundle boot and mock-backend start for every test | One page per worker; each test clears cookies and storage, resets mocks and mounts in place |
| `page.goto()` reloads the bundle | Navigates through the app router; loaded chunks stay in memory |
| Every action waits for animation stability and hit testing | Plain controls receive the event directly; menus, sliders, drag surfaces and modified/positioned clicks still use the real pointer |
| Each assertion polls across round trips | Assertions poll Playwright's selector engine in Node and stop on the first match |
| Tracing runs for every test | Trace is off by default; on failure Cadence records a screenshot, page HTML, console errors and the URL |
| A failed `expect` reports only a timeout | Failures include expected and received values, the locator, URL, DOM excerpt and a copy-paste repro command |

On Calliope (187 browser tests, 46 spec files), the full suite runs in **141.6s wall time** on a 12-core development host with four workers. On the four-core arm64 CI runner the same 187 tests take **9.6 minutes** at 3.86× parallel efficiency. The earlier Playwright suite that loaded a fresh page per test took **13m55s** on that runner. The CI engine runs one or two affected specs for a normal pull request and the full suite on the nightly schedule.

### The in-app bridge

Soft navigation and state reset use a test-only surface on `window`:

```ts
window.__cadence = {
  ready: true,
  reset(entryPath),   // unmount React, clear caches, reset module-level mock stores
  open(path),         // mount fresh at a route (keep storage and mock data)
  reload(),           // remount at the current route (what a reload keeps)
};
```

Expose it only in an e2e build (`VITE_E2E=true`), so the production bundle drops it. Without the bridge Cadence falls back to a fresh page per test: tests still run, but they lose the shared-page speed.

A working bridge has to handle these details:

- Rebuild module-level stores and caches from `localStorage` on every soft navigation. A test that seeds storage and calls `page.goto()` expects the next route to read that state.
- Clear in-memory stores and library caches in `reset()`.
- Seed boot-time storage (locale, theme) before mounting, the same way the app's bootstrap does.
- Reset viewport, `emulateMedia`, pointer position and scroll.
- Clear storage only in `reset()`, never in `open()` or `reload()`. Tests use storage to prove state survives a reload.
- Guard route effects that run on mount. React can render the previous route for one commit after a remount; a route that starts a redirect on mount can race the real navigation. Check that the router is at the current URL before starting the effect.

### Which action path runs

- **Plain left click** (no modifiers or position): Cadence dispatches real pointer events to the resolved element and calls its native `click()`. Form submits, checkbox toggles, link navigation and React handlers all work, and a closing popover cannot swallow the event.
- **Everything else** — `position`, modifier keys, right click, double click, Radix menus and comboboxes, sliders, timeline clips, canvases: Playwright's normal actionability path through the real mouse.
- **`fill`**: Playwright's fill with a visibility, enabled and editable wait.
- **`press`/`type`**: focus the element, then send real keyboard events.
- **`expect`**: `toBeVisible`, `toBeHidden`, `toBeAttached`, `toHaveCount`, `toHaveText`, `toContainText`, `toHaveAttribute`, `toHaveValue`, `toHaveCSS`, `toBeEnabled`, `toBeDisabled`, `toBeChecked`, `toBeFocused`, `toBeInViewport`, `toHaveURL`, `toHaveTitle`. Other matchers fall through to Playwright's own matcher on the locator.

### Reports and CLI

Every run writes `.cadence/last-run.json` (override with `CADENCE_REPORT_PATH`) and prints a scoreboard:

```json
{
  "schema": "cadence-report-v1",
  "wallMs": 141569,
  "workerMs": 543069,
  "parallelism": 3.84,
  "counts": { "total": 187, "passed": 187, "failed": 0, "flaky": 0, "skipped": 0 },
  "slowest": [{ "durationMs": 10900, "title": "…", "file": "e2e/review-proposal-link.spec.ts", "line": 98 }],
  "failures": [{
    "file": "e2e/review.spec.ts",
    "line": 17,
    "title": "…",
    "errors": ["Cadence assertion failed: expect(getByRole('heading', { name: 'Decisiones anteriores' })).toBeVisible\n  Expected: visible\n  Received: not visible (0 matches)\n  URL: http://localhost:5173/review/…"],
    "url": "http://localhost:5173/review/…",
    "reproduce": "pnpm exec cadence run e2e/review.spec.ts -g \"…\""
  }]
}
```

```text
cadence run [playwright args...] [--report <path>]   run through Playwright's runner
cadence explain [report.json] [--json]               summarise the last run's failures
cadence doctor [--json]                              check the local setup
cadence init-ci [dir]                                install the CI engine and starter config
cadence version
```

Set `CADENCE_NDJSON=1` to stream one JSON line per finished test.

### Install and configure

```bash
npm install -D @infrasynth-org/cadence
```

`playwright.config.ts`:

```ts
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  workers: Number(process.env.E2E_WORKERS) || 4,
  reporter: [["list"], ["@infrasynth-org/cadence/reporter"]],
  use: { baseURL: "http://localhost:5173", locale: "es-ES", trace: "off" },
});
```

The e2e build exposes the bridge. In a Vite app the dynamic import sits behind `import.meta.env.VITE_E2E === "true"`, so production drops the bridge from the bundle.

## CI toolkit

The CI engine in [`ci/`](ci/README.md) runs in one job and reads `ci/cadence.config.mjs`. It provides:

- a **dependency DAG** of gates with CPU slot accounting, live logs and failure skipping;
- **affected-test selection** for browser specs and for Python backends via a coverage-context function map;
- persistent caches for pnpm, uv, mypy, ESLint and the migrated SQLite test schema;
- **rules and presets** for the common `frontend/` + `backend/` (+ `collab/`) layout, with custom gates for anything else;
- a `.ci-logs/summary.json` report with per-gate timings and failing commands.

Measured on the same four-core runner with Calliope:

- selected backend pull request: **24.8s** (10 test targets, 15 tests in 13.9s, conformance 24.6s)
- main push with full backend suite, impact-map rebuild and test-DB template: **129s**
- dependency or configuration change with full unit tests and lint: **132–164s**
- complete 187-test browser suite: **~9.6 minutes** (nightly or forced run)

`ci/README.md` documents config fields, impact maps, cache recipes and the scheduler. `node ci/run.mjs --dry-run` prints the plan without running gates; `--self-check` validates the config and maps.

## Limits

- Soft navigation cannot reproduce module-level side effects that a document load would reset, such as a lazily loaded chunk's request timing, a module-time cache or an inline prepaint script. A test that asserts on network order or asset loading gets a real document load by attaching a `request` or `response` listener; Cadence detects that listener and performs a hard navigation for that test.
- The page's JavaScript realm is shared across tests. Anything a test writes on `window` that the bridge or `reset()` does not clear can leak to the next test on the same worker.
- The bridge is app-specific. Cadence does not patch React internals.
- `test.describe.configure({ mode: "serial" })` works on the shared page. Tests that call `page.close()` do not.
- A spec that tests boot behaviour should force a hard navigation with a request listener or `page.goto`; Cadence does not treat a soft navigation as a reload.
- The CI presets cover pnpm + uv + Django/Vitest/Playwright layouts. Other stacks declare their own `halves` and `gates`.

## Development

```bash
npm install
npm run build
npm test
```

`src/` contains `session.ts` (worker session, state reset, soft navigation, page patching), `fast-locator.ts` (action routing and the direct click path), `expect.ts` (matchers and failures), `test.ts` (the Playwright fixture), `reporter.ts`, `cli.ts` and `config.ts`. `ci/` contains the CI engine, presets, impact selectors and the pytest schema plugin.

## License

MIT
