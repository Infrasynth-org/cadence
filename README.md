# Cadence

**A fast, agent-native runtime for browser tests.**

Cadence runs Playwright-authored specs without paying Playwright's heaviest costs: a fresh page load for every test and actionability waits for every click. One browser page stays alive per worker; the app is mounted once, state is reset like a reload, navigation goes through the app's own router, and plain clicks dispatch directly to the control the test named. The test code stays ordinary Playwright-style TypeScript.

```ts
import { test, expect } from "@infrasynth/cadence";

test("a workspace member cannot open billing", async ({ page }) => {
  await page.goto("/login");
  await page.locator("#email").fill("grace@example.com");
  await page.locator("#password").fill("demo-password");
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("link", { name: "Facturación" })).toHaveCount(0);
});
```

The only change from a Playwright spec is the import. `test.use`, `test.describe`, hooks, retries, projects, `--grep`, `--shard` and the browser engine are still Playwright's.

## Why it is fast

| Cost in a classic Playwright suite | What Cadence does |
| --- | --- |
| A full document load, bundle boot and mock-backend start for every test | Boots the app once per worker; each test clears cookies/storage, resets mock state and mounts in place (≈20× cheaper) |
| `page.goto()` reloads the bundle | Navigates through the app router; chunks stay warm |
| Every action waits for animation stability and hit-testing | Plain controls receive the event directly; menus, sliders, drag surfaces and position/modifier clicks use the real pointer |
| Every assertion polls over one or more round-trips | Assertions poll Playwright's own selector engine in Node with 10ms steps, and skip retries once true |
| Continuous tracing taxes passing tests | Trace off by default; a screenshot, page HTML, console errors and the URL are attached on failure |
| `expect` failures only say "timed out" | Failures include expected/received, locator, URL, DOM excerpt and a copy-paste repro command |

On Calliope (187 browser tests, 46 spec files) the full suite runs in **141.6s wall / 543s worker at 3.84× parallelism** with 4 workers on a 12-core dev host: 187 passed, no retries. Tests take 0.2–3s on average; the slowest review flow takes ~11s. For comparison, the previous Playwright suite that reloaded the app per test took 13m55s on the CI runner. The same 187 tests take **9.6 min wall / 2215s worker at 3.86×** on the 4-core arm64 CI runner (about four times slower per core than the dev host). That is why the pipeline runs affected-area smoke specs on pull requests and the complete suite on main pushes and nightly. A one-area smoke PR (one brand-kit spec, three tests, plus all static gates) measured **110.8s** end to end on that runner; the old suite on that runner is what it replaces, not a like-for-like benchmark.

## In-app bridge

For soft navigation and state reset Cadence asks the app for a tiny test-only control surface. In an e2e build expose:

```ts
window.__cadence = {
  ready: true,
  reset(entryPath),   // unmount React, clear caches, reset module-level mock stores
  open(path),         // mount fresh at a route (keep storage/mock data)
  reload(),           // remount at the current route (what a reload keeps)
};
```

See `calliope/frontend/src/e2e/cadence-bridge.ts` for a complete production example. The bridge must only be compiled for the test build (`VITE_E2E=true`); Cadence works without it by falling back to a fresh page per test, but loses the speed and state-reset advantages.

What a correct bridge has to do (these are the things that bite):

- **Rehydrate module stores from storage on every soft navigation.** A test seeds `localStorage` and calls `page.goto()`; a real reload would re-read it. Module-level maps/caches must be rebuilt from `localStorage` and re-seeded like a cold boot.
- **Reset in-memory-only stores and caches** between tests (`reset`), including caches hidden in libraries.
- **Seed boot-time storage** (locale, theme) before mount, exactly as the app's bootstrap does; otherwise a locale provider and a locale bridge can fight over an unauthenticated `PATCH`.
- **Reset page state a fresh context would reset** — viewport, `emulateMedia`, pointer position, scroll.
- **Do not clear storage on `open`/`reload`** — only on `reset`. Storage carries persistence across navigation, which is what tests of "survives a reload" assert.
- **Do not let the previous route's effects run against the next state.** React can render the router's previous match for one commit after a remount. If that route starts work on mount (for example a login page that auto-starts a federated redirect), guard it on the router being at the current URL; otherwise a stale render starts a second redirect with no return path and races the real navigation. Calliope's `login.tsx` guards its IAM auto-start this way, and `reset()`/`open()` clear caches before mounting so the next render is built from the seeded state.

## Which action path runs

- **Plain left click** (no position/modifiers): dispatched to the resolved element through real pointer events and the element's native `click()`, so form submits, checkbox toggles, link navigation and React handlers all work, and a closing popover cannot swallow the click.
- **Everything else** — `position`, modifiers, right button, double click, Radix menus/options/comboboxes, sliders, timeline clips/lanes, canvases: real Playwright actionability through the real mouse, because those need stable layout, pointer capture or hit-testing.
- **`fill`**: Playwright's native fill (with a fast visibility/enabled/editable wait).
- **`press`/`type`**: focused via the element, then real keyboard events.
- **`expect`**: `toBeVisible`, `toBeHidden`, `toBeAttached`, `toHaveCount`, `toHaveText`, `toContainText`, `toHaveAttribute`, `toHaveValue`, `toHaveCSS`, `toBeEnabled`, `toBeDisabled`, `toBeChecked`, `toBeFocused`, `toBeInViewport`, `toHaveURL`, `toHaveTitle`; anything else falls through to Playwright's own matcher on the underlying locator.

## Agent interface

Every run writes `.cadence/last-run.json` (`CADENCE_REPORT_PATH` overrides it) and prints a compact scoreboard:

```json
{
  "schema": "cadence-report-v1",
  "wallMs": 141569,
  "workerMs": 543069,
  "parallelism": 3.84,
  "counts": { "total": 187, "passed": 187, "failed": 0, "flaky": 0, "skipped": 0 },
  "slowest": [{ "durationMs": 10900, "title": "…", "file": "e2e/review-proposal-link.spec.ts", "line": 98 }],
  "failures": [{
    "file": "e2e/review.spec.ts", "line": 17, "title": "…",
    "errors": ["Cadence assertion failed: expect(getByRole('heading', { name: 'Decisiones anteriores' })).toBeVisible\n  Expected: visible\n  Received: not visible (0 matches)\n  URL: http://localhost:5173/review/…"],
    "url": "http://localhost:5173/review/…",
    "reproduce": "pnpm exec cadence run e2e/review.spec.ts -g \"…\""
  }],
  "slowest": [], "flaky": [], "tests": []
}
```

CLI:

```
cadence run [playwright args...] [--report <path>]   run through Playwright's runner
cadence explain [report.json] [--json]               the last run's failures, short
cadence doctor [--json]                              check the local setup
cadence version
```

`CADENCE_NDJSON=1` streams one JSON line per finished test for a live agent loop.

## Install and configure

```bash
pnpm add -D @infrasynth/cadence   # Forgejo npm registry
```

`playwright.config.ts`:

```ts
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  workers: Number(process.env.E2E_WORKERS) || 4,
  reporter: [["list"], ["@infrasynth/cadence/reporter"]],
  use: { baseURL: "http://localhost:5173", locale: "es-ES", trace: "off" },
});
```

An E2E build exposes the bridge (see `calliope/frontend/src/main.tsx`, where the dynamic import is behind `import.meta.env.VITE_E2E === "true"`, so a production bundle tree-shakes it).

## Limits and honest caveats

- Soft navigation cannot reproduce **module-level side effects that a document reload would reset** (e.g. a lazily loaded chunk's request timing, a module-time cache, an inline pre-paint script that runs before the bundle). Tests that assert on network request order/asset loading get a real document load by attaching a `request`/`response` listener — Cadence detects that listener and does a real navigation for that test.
- The page's JS realm is shared across tests. Anything a test writes on `window` that is not reset by the bridge or `reset()` can leak to the next test on the same worker. Prefer state in storage or mock stores; keep the bridge honest.
- The bridge is app-specific by design. Writing it is the app's job; Cadence does not monkey-patch React internals.
- `test.describe.configure({ mode: 'serial' })` on a shared page is fine, but tests that call `page.close()` are not supported on the shared page.
- A real reload is the right hammer for a spec that exists to test boot-time behaviour; attach a request listener or mark it to use `page.goto` with a hard navigation — Cadence will not silently pretend a soft navigation is a reload.
- The runtime is tested against Calliope's 187-spec suite; the unit surface (`expect`, bridge contract, CLI) should be covered by its own suite as it grows.

## CI toolkit

Cadence also ships a generic, config-driven CI engine in [`ci/`](ci/README.md):
one job, a dependency DAG of gates, coverage-context test impact analysis for
Python, affected browser-smoke selection, persistent dependency/mypy/test-DB
caches and a compact report. It auto-detects the common `frontend/` +
`backend/` (+ `collab/`) layout and needs no npm dependencies; anything
specific is declared in `ci/cadence.config.mjs`.

```bash
npx @infrasynth/cadence init-ci
```

writes `ci/cadence/`, `ci/run.mjs`, a starter `ci/cadence.config.mjs` and an
example `.forgejo/workflows/ci.yml`. The workflow just runs `node ci/run.mjs`.
`--dry-run`, `--self-check` and `--all` work locally. See
[`ci/README.md`](ci/README.md) for the config reference, impact maps, cache
recipes and scheduler.

## Development

```bash
pnpm install
pnpm build
pnpm test
```

`src/`: `session.ts` (worker session, state reset, soft navigation, page patching), `fast-locator.ts` (action routing and the synthetic click path), `expect.ts` (fast matchers and failures), `test.ts` (Playwright fixture), `reporter.ts` (scoreboard + JSON), `cli.ts`, `config.ts`.

## License

MIT
