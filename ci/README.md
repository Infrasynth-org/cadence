# Cadence CI

A config-driven, zero-dependency CI engine that runs in one job: it plans from
the git diff, schedules independent gates on a dependency DAG, selects the
tests a change can affect, reuses persistent caches, and writes a compact
machine-readable summary.

It lives beside the Cadence browser runtime so a repository adopting Cadence
gets both halves from one toolkit. Everything app-specific is either
auto-detected from the repository or declared in `ci/cadence.config.mjs`; the
engine and the presets contain no repository names or paths.

## Quick start

From an installed Cadence package:

```bash
npx @infrasynth-org/cadence init-ci
# or, in this repository while developing:
node dist/cli.js init-ci /path/to/repo
```

This copies the engine to `ci/cadence/`, writes a thin `ci/run.mjs`, a starter
`ci/cadence.config.mjs`, and (if missing) `.forgejo/workflows/ci.yml`. Commit
those files and point the workflow at a runner with Node 20+ and a persistent
`/cache` (the Playwright image is a good default; Chromium and its libraries
are already installed).

You can also copy this directory into any repository by hand; the engine has
no npm dependencies and runs with plain `node ci/cadence/cli.mjs`.

## What gets auto-detected

The common layout is detected without config:

| Path | Half | Default gates |
| --- | --- | --- |
| `frontend/package.json` | `frontend` | deps:node, typecheck (TS 7 if aliased), lint (changed files), locales, unit (Vitest related/full), build, Playwright e2e |
| `backend/pyproject.toml` | `backend` | deps:backend (uv), ruff, mypy (persistent cache), Django migrations, pytest + coverage, coverage-context impact map, test-DB schema cache |
| `collab/package.json` | `collab` | typecheck, test, build |
| `scripts/conformance.py` and friends | static | standards, design, commits (PR), conformance (runtime/schema when backend changed) |

On top of that:

- **Shared app paths** (`contracts/` by default) run every active half;
  root tooling such as `scripts/`, `standards/` and `Makefile` is checked by
  its own static/conformance gates and does not force the app halves.
  **Pipeline paths** (`ci/`, `.forgejo/`) only run the pipeline self-check and
  static gates.
- A backend PR selects the tests recorded in the coverage map (see below). A
  frontend source PR asks Vitest for the related tests and ESLint for the
  changed files.
- A browser spec map (`e2e.groups`) turns source paths into smoke specs. Until
  you curate one, e2e safely runs the full suite for frontend changes.
- Dependency caches hash manifests without their release `version` field, so
  semantic-release bumps do not invalidate `node_modules` or `.venv`.
- `mypy` uses `--cache-dir "$CI_CACHE/mypy-cache"`, turning a ~35s CI run into a
  couple of seconds after the first build.
- The Django test schema is migrated once into a reusable template per schema
  hash; later runs copy it to each xdist worker and skip migrations. This is
  implemented by the bundled `pytest_db_cache.py` plugin, so app settings and
  conftest need no caching code.

Anything not detected can be declared in config; a repo with a different
layout can declare `halves` and `gates` itself.

## Configuration

`ci/cadence.config.mjs` exports a plain object via `defineConfig` (a
placeholder for editor typing). Every field is optional.

```js
import { defineConfig } from "./cadence/index.mjs";

export default defineConfig({
  name: "my-app",
  baseRef: "origin/main",          // used when CI_BASE_REF is unset
  cache: "/cache/my-app",          // defaults to $CI_CACHE or .cache/cadence
  shared: {
    // Cross-cutting app dirs (contracts change both halves); root tooling
    // (scripts/, standards/, Makefile) is covered by its own gates.
    app: ["contracts/"],
    pipeline: ["ci/", ".forgejo/"],
  },
  // All of these are optional overrides of auto-detection:
  halves: {
    backend: { paths: ["backend/"], forceEnv: "CI_FORCE_BACKEND" },
    frontend: { paths: ["frontend/"], forceEnv: "CI_FORCE_FRONTEND" },
    collab: { paths: ["collab/"], forceEnv: "CI_FORCE_COLLAB" },
  },
  e2e: { specDir: "frontend/e2e", cwd: "frontend", groups: {}, /* see below */ },
  unit: { enabled: true },
  lint: { enabled: true, fullCommand: "cd frontend && pnpm run lint" },
  backendImpact: { enabled: true, sourceDirs: ["calliope", "users"], refresh: "always" },
  testDb: { enabled: true, hashPaths: ["backend/calliope/migrations", "backend/tests/conftest.py"] },
  deps: {
    node: { dirs: ["frontend", "collab"], postInstall: "" },
    python: { dir: "backend", install: 'uv pip install --python "$CI_CACHE/backend-venv/bin/python" -e ".[dev]"' },
  },
  gates: {
    "frontend:build": { command: "cd frontend && pnpm run build" },
    "my:gate": { command: "make verify", slots: 2, needs: ["deps:node"] },
  },
});
```

### Gates

Every gate is an object; any field except `command` may be a function receiving
the plan context (`{ root, cache, event, changed, changedSet, halves, e2e,
unit, lint, backend, ... }`):

| Field | Meaning |
| --- | --- |
| `command` | Shell command (string or `(ctx) => string`) |
| `needs` | Gate names that must succeed first (string[] or function) |
| `when` | Boolean or `(ctx) => boolean`; false gates are not planned |
| `slots` | CPU slots held while running (default 1; pytest/e2e default 4) |
| `env` / `cwd` | Extra environment / working directory |
| `timeoutMs` | Per-gate watchdog (default 12 minutes) |
| `stream` | Stream stdout live into the job log |

The scheduler is a DAG, not two fixed rounds: every zero-dependency gate starts
immediately, and remaining gates launch as their dependencies finish and CPU
slots are free. If a dependency fails, descendants are skipped and reported as
such. `gates: { "frontend:build": { command: "..." } }` overrides a preset
field; `gates: { "some:gate": false }` removes one. Gates for a half that is
auto-detected as absent are ignored, so the same config can be shared across
repos with different halves.

Slots default to 8 for a single-half run and 5 for a mixed backend+frontend or
collab run, so pytest (4 slots) and Playwright (4 slots) do not fight on a
four-core runner. Override with `capacity` or `CADENCE_CONCURRENCY`.

### E2E impact map

```js
e2e: {
  specDir: "frontend/e2e",
  cwd: "frontend",
  relevantPaths: ["frontend/"],
  groups: {
    account: {
      specs: ["account.spec.ts", "login-*.spec.ts"],
      smoke: ["account.spec.ts"],
      paths: ["frontend/src/account/", "frontend/src/routes/login.tsx"],
    },
    review: {
      specs: ["review-*.spec.ts"],
      smoke: ["review-ux.spec.ts"],
      paths: ["frontend/src/components/review/"],
    },
  },
  crossSmoke: {
    "frontend/src/editor/ReviewSection.tsx": ["review-ux.spec.ts"],
  },
  buildConfigPaths: ["frontend/package.json", "frontend/vite.config.ts"],
  buildSmoke: ["flows.spec.ts", "dashboard-shell.spec.ts"],
  globalPaths: ["frontend/src/main.tsx", "frontend/src/router.ts"],
  flowSpec: "flows.spec.ts",
  fullEvents: ["schedule"],
}
```

A changed path in a group runs its `smoke` specs; an unknown path or a
`globalPaths` match runs everything; a build-config change runs `buildSmoke`;
a spec edit runs that spec; an e2e helper edit runs everything. Directory
prefixes (trailing `/`) work everywhere, including `crossSmoke`. The nightly
schedule and `workflow_dispatch force_all` run the complete suite. Run
`node ci/run.mjs --self-check` to verify every spec is assigned and the smoke
appearances exist.

### Backend coverage impact map

On full runs (`push`, `schedule`, `force_all`) the engine runs pytest with
`--cov-context=test` and builds `$CI_CACHE/backend-impact.json`: a
per-function map from source functions to the tests that executed them. Pull
requests run `cadence/ci/backend_impact.py select`, which maps each changed hunk
to its enclosing function and returns the union of tests that executed it.

Conservative fallbacks run the full suite for: missing/stale maps, changes to
models/migrations/settings/test helpers/pyproject, module- or class-level
edits, pure deletions at function boundaries, untested functions, and too many
selected tests (`maxSelected`, `maxFraction`). A release commit whose only
backend edit is the `version` in `pyproject.toml` does not invalidate the map.
Map format version 2 must be built with coverage.py's default core; under
`COVERAGE_CORE=sysmon` most tests lose their context, so the selector rejects
such a map instead of under-selecting.

`refresh: "always"` (default) rebuilds the map on every main push that changes
the backend, so the next PR is always selected. `refresh: "when-stale"` keeps
main pushes selective and accepts a full fallback on the next PR whenever the
map fell behind.

Set `baselineTests` for fast checks that should always run (for example health
and deployment contracts). `prewarmTests` is optional; the test-DB template is
already created during the full run.

### Test-DB schema cache

When `testDb.enabled` is on (auto-detected for Django apps with
`config/settings/test.py`), the pytest command sets `CADENCE_TEST_DB_DIR` to a
directory keyed by the content of `hashPaths`, adds the bundled
`pytest_db_cache` plugin via `PYTHONPATH`, and passes `--reuse-db`. The plugin
points `DATABASES["default"]["TEST"]["NAME"]` at a SQLite file in that
directory, copies `schema-template.sqlite3` to each xdist worker when present,
and snapshots the freshly migrated schema once, before any test drains seed
rows. No application settings or conftest edits are required.

### Dependency caches

- **Node:** `deps:node` installs with pnpm into `$CI_CACHE/node-modules/<dir>/node_modules`,
  symlinks each package directory, and hashes `package.json` (minus `version`)
  plus the lockfile. Both frontend and collab are always hashed/installed so a
  half-only diff cannot thrash two cache entries.
- **Python:** `deps:backend` installs the editable project into
  `$CI_CACHE/backend-venv` using uv and hashes `pyproject.toml` without its
  release version.

## Environment

| Variable | Purpose |
| --- | --- |
| `CI_EVENT`, `CI_BASE_REF`, `CI_BEFORE` | Diff base: merge base for PRs, previous tip for pushes |
| `CI_CHANGED_FILE` | Optional newline-separated file list (local experiments) |
| `CI_FORCE_ALL`, `CI_FORCE_BACKEND`, `CI_FORCE_FRONTEND`, `CI_FORCE_COLLAB` | Force halves (`true`/`1`) |
| `CI_CACHE` | Persistent cache root (defaults to `.cache/cadence`) |
| `CADENCE_CONCURRENCY` | Override scheduler slot capacity |
| `CONFORMANCE_JOBS`, `CONFORMANCE_SERIAL` | Conformance parallelism (when using the managed standards checker) |

`node ci/run.mjs --dry-run` prints the plan and generated steps without running
anything; `--all` forces every half; `--self-check` validates config, impact
maps and the Python selector.

## Reports

Each gate's full output is written to `.ci-logs/<gate>.log`; failures print the
tail, the log path and a copy-paste command. `.ci-logs/summary.json` contains
`schema: "cadence-ci-v1"`, halves, timings, failures and skips.

## Limits

- The auto presets target the pnpm + uv + Django/Vitest/Playwright layout. Other
  stacks are supported by declaring `halves` and `gates`; they do not need the
  presets.
- `backendImpact` assumes the backend root is a top-level directory under the
  repository root (the usual `backend/`).
- Selection is intentionally conservative. If a map is missing, stale or
  uncertain, CI runs the full suite rather than risk a false negative.
- The full browser suite is still a nightly/forced backstop; Cadence's runtime
  makes each spec cheaper, but a complete 187-spec run remains minutes on a
  four-core runner.
