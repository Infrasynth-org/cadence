/**
 * Auto-detection and default gates for Cadence CI.
 *
 * The defaults target the common app layout (frontend/ with pnpm, backend/
 * with uv + Django/pytest, optional collab/), but every recipe can be
 * replaced through cadence.config.mjs. A repo with a different layout can
 * define its own halves and gates while keeping the planner, impact selectors,
 * cache conventions and DAG scheduler.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import {
  defaultCache,
  hashEntries,
  isDir,
  isFile,
  readJson,
  shellQuote,
} from "./util.mjs";

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function hasDep(pkg, name) {
  if (!pkg) return false;
  return Boolean(
    pkg.dependencies?.[name] || pkg.devDependencies?.[name] || pkg.optionalDependencies?.[name],
  );
}

function hasScript(pkg, name) {
  return Boolean(pkg?.scripts?.[name]);
}

function packageManager(pkg) {
  const declared = typeof pkg?.packageManager === "string" ? pkg.packageManager : "";
  const match = /^pnpm@(.+)$/.exec(declared);
  return match ? match[1] : null;
}

function discoverSources(root) {
  const backend = resolve(root, "backend");
  if (!isDir(backend)) return [];
  const ignored = new Set(["tests", "test", "config", "migrations", "venv", ".venv", "__pycache__"]);
  return readdirSync(backend)
    .filter((name) => !ignored.has(name) && isDir(join(backend, name)) && isFile(join(backend, name, "__init__.py")))
    .sort();
}

function discoverMigrations(root) {
  const backend = resolve(root, "backend");
  const entries = [];
  if (!isDir(backend)) return entries;
  for (const name of readdirSync(backend).sort()) {
    const migrations = join(backend, name, "migrations");
    if (isDir(migrations)) entries.push(`backend/${name}/migrations`);
  }
  return entries;
}

function testDbHashPaths(root) {
  const paths = [];
  const backend = resolve(root, "backend");
  if (!isDir(backend)) return paths;
  for (const name of readdirSync(backend).sort()) {
    const models = `backend/${name}/models.py`;
    if (isFile(resolve(root, models))) paths.push(models);
  }
  paths.push(...discoverMigrations(root));
  for (const file of ["backend/config/settings/test.py", "backend/tests/conftest.py"]) {
    if (isFile(resolve(root, file))) paths.push(file);
  }
  return paths;
}

export function buildAutoConfig(root) {
  root = resolve(root);
  const frontendPkg = readJson(resolve(root, "frontend/package.json"));
  const collabPkg = readJson(resolve(root, "collab/package.json"));
  const backendPyproject = readText(resolve(root, "backend/pyproject.toml"));
  const hasFrontend = Boolean(frontendPkg);
  const hasCollab = Boolean(collabPkg);
  const hasBackend = backendPyproject.trim().length > 0;
  const sourceDirs = discoverSources(root);
  const settingsModule = isFile(resolve(root, "backend/config/settings/test.py"))
    ? "config.settings.test"
    : null;
  const conformanceFile = isFile(resolve(root, "scripts/conformance.py"));
  const standardsLock = readText(resolve(root, "standards.lock"));
  const profile = /^profile\s*=\s*"([^"]+)"/m.exec(standardsLock)?.[1] ?? "child-app";
  const frontendDir = "frontend";

  const nodeDirs = [];
  if (hasFrontend) nodeDirs.push(frontendDir);
  if (hasCollab) nodeDirs.push("collab");

  const e2eEnabled = hasFrontend && isDir(resolve(root, "frontend/e2e"));
  const e2e = e2eEnabled
    ? {
        enabled: true,
        specDir: "frontend/e2e",
        cwd: "frontend",
        command: "playwright",
        relevantPaths: ["frontend/"],
        groups: {},
        crossSmoke: {},
        buildConfigPaths: [
          "frontend/index.html",
          "frontend/package.json",
          "frontend/pnpm-lock.yaml",
          "frontend/vite.config.ts",
          "frontend/vitest.config.ts",
          "frontend/vitest.setup.ts",
          "frontend/playwright.config.ts",
          "frontend/playwright.real.config.ts",
          "frontend/tsconfig.json",
          "frontend/tsconfig.app.json",
          "frontend/tsconfig.node.json",
          "frontend/orval.config.ts",
          "frontend/scripts/",
        ],
        buildSmoke: [],
        globalPaths: [],
        flowSpec: null,
        fullEvents: ["schedule"],
      }
    : { enabled: false };

  const unitEnabled = hasFrontend && (hasScript(frontendPkg, "test") || hasScript(frontendPkg, "test:ci") || hasDep(frontendPkg, "vitest"));
  const eslintEnabled = hasFrontend && hasDep(frontendPkg, "eslint") && hasScript(frontendPkg, "lint");
  const buildEnabled = hasFrontend && (hasScript(frontendPkg, "build") || hasDep(frontendPkg, "vite"));
  const typecheckEnabled = hasFrontend && (hasScript(frontendPkg, "typecheck") || hasDep(frontendPkg, "typescript") || hasDep(frontendPkg, "typescript7"));
  const localesEnabled = hasFrontend && hasScript(frontendPkg, "check:locales");

  const backendImpactEnabled =
    hasBackend &&
    isDir(resolve(root, "backend/tests")) &&
    /pytest|django/i.test(backendPyproject) &&
    sourceDirs.length > 0;

  const baselineTests = backendImpactEnabled
    ? ["tests/test_health.py", "tests/test_deployment_contract.py"].filter((file) => isFile(resolve(root, "backend", file)))
    : [];

  const config = {
    name: basename(root),
    root,
    cache: defaultCache(root),
    baseRef: "origin/main",
    logDir: ".ci-logs",
    shared: {
      // Root tooling (scripts/, standards/, Makefile) is checked by its own
      // gates and does not change app behaviour; contracts do affect both
      // halves. Repositories with other cross-cutting dirs list them here.
      app: ["contracts/"],
      pipeline: ["ci/", ".forgejo/"],
    },
    halves: {
      backend: { enabled: hasBackend, paths: ["backend/"], forceEnv: "CI_FORCE_BACKEND" },
      frontend: { enabled: hasFrontend, paths: ["frontend/"], forceEnv: "CI_FORCE_FRONTEND" },
      collab: { enabled: hasCollab, paths: ["collab/"], forceEnv: "CI_FORCE_COLLAB" },
    },
    e2e,
    unit: unitEnabled
      ? {
          enabled: true,
          sourcePrefix: "frontend/src/",
          e2ePrefix: "frontend/e2e/",
          packageDir: "frontend",
          configRiskPrefixes: ["frontend/src/test/"],
          fullCommand: hasScript(frontendPkg, "test:ci")
            ? "cd frontend && pnpm run test:ci"
            : "cd frontend && pnpm test",
          relatedCommand: null,
        }
      : { enabled: false },
    lint: eslintEnabled
      ? {
          enabled: true,
          packageDir: "frontend",
          prefixes: ["frontend/src/", "frontend/e2e/"],
          extensions: /\.(ts|tsx|js|mjs|cjs)$/,
          ignorePrefixes: ["frontend/src/api/generated/", "frontend/src/routeTree.gen.ts"],
          fullCommand: "cd frontend && pnpm run lint",
          changedCommand: null,
        }
      : { enabled: false },
    backendImpact: backendImpactEnabled
      ? {
          enabled: true,
          sourceDirs,
          testsDir: "tests",
          baselineTests,
          prewarmTests: baselineTests.slice(0, 1),
          alwaysFull: [],
          versionFiles: isFile(resolve(root, "backend/pyproject.toml")) ? ["pyproject.toml"] : [],
          refresh: "always",
          maxSelected: 200,
          maxFraction: 0.5,
        }
      : { enabled: false },
    testDb: {
      enabled: hasBackend && settingsModule !== null && testDbHashPaths(root).length > 0,
      hashPaths: testDbHashPaths(root),
      module: "pytest_db_cache",
    },
    deps: {
      node: hasFrontend || hasCollab
        ? {
            dirs: nodeDirs,
            postInstall: "",
            install: "pnpm install --frozen-lockfile",
          }
        : null,
      python: hasBackend
        ? {
            dir: "backend",
            pythonVersion: "3.12",
            install: 'uv pip install --python "$CI_CACHE/backend-venv/bin/python" -e ".[dev]"',
          }
        : null,
    },
    sourceDirs,
    settingsModule,
    conformanceProfile: profile,
    conformanceEnabled: conformanceFile,
    capacity: undefined,
    gates: {},
  };

  config.deps.nodeHash = config.deps.node
    ? (() => {
        const parts = [];
        for (const dir of nodeDirs) {
          const pkg = readJson(resolve(root, dir, "package.json"));
          if (pkg) {
            const stripped = { ...pkg };
            delete stripped.version;
            parts.push(JSON.stringify(stripped));
          }
          parts.push(readText(resolve(root, dir, "pnpm-lock.yaml")));
        }
        return hashEntries(root, []).then ? null : parts.join("\0");
      })()
    : null;

  return config;
}

export function buildDefaultGates(config) {
  const frontendPkg = readJson(resolve(config.root, "frontend/package.json"));
  const collabPkg = readJson(resolve(config.root, "collab/package.json"));
  const gates = {
    "ci:self": {
      name: "ci:self",
      command: (ctx) => ctx.helpers.selfCheckCommand(),
      slots: 1,
      when: (ctx) => ctx.pipelineShared,
    },
  };

  if (isFile(resolve(config.root, "scripts/standards.py"))) {
    gates.standards = {
      name: "standards",
      command: "python3 scripts/standards.py check",
      slots: 1,
    };
  }
  if (isFile(resolve(config.root, "scripts/design_context.py"))) {
    const extra = isFile(resolve(config.root, "scripts/design_coverage.py"))
      ? " && python3 scripts/design_coverage.py"
      : "";
    gates.design = {
      name: "design",
      command: `python3 scripts/design_context.py check${extra}`,
      slots: 1,
    };
  }
  if (config.conformanceEnabled) {
    gates.commits = {
      name: "commits",
      command: (ctx) => `python3 scripts/conformance.py commits --base ${shellQuote(ctx.baseRef)}`,
      when: (ctx) => ctx.isPr,
      slots: 1,
    };
    gates.conformance = {
      name: "conformance",
      needs: (ctx) => (ctx.halves.backend ? ["deps:backend"] : []),
      command: (ctx) =>
        ctx.halves.backend
          ? `"$CI_CACHE/backend-venv/bin/python" scripts/conformance.py check --profile ${config.conformanceProfile} --runtime --schema`
          : `python3 scripts/conformance.py check --profile ${config.conformanceProfile}`,
      env: (ctx) => (ctx.halves.backend && config.settingsModule ? { DJANGO_SETTINGS_MODULE: config.settingsModule } : {}),
      slots: 1,
    };
  }

  if (config.deps?.python) {
    const py = config.deps.python;
    gates["deps:backend"] = {
      name: "deps:backend",
      slots: 2,
      command: `set -euo pipefail
export PATH="$CI_CACHE/bin:$PATH"
export UV_CACHE_DIR="$CI_CACHE/uv-cache" UV_PYTHON_INSTALL_DIR="$CI_CACHE/python"
if [ ! -x "$CI_CACHE/bin/uv" ]; then
  curl -LsSf https://astral.sh/uv/install.sh | UV_INSTALL_DIR="$CI_CACHE/bin" sh
fi
if command -v flock >/dev/null 2>&1; then exec 9>"$CI_CACHE/backend.lock"; flock 9; fi
HASH="$(python3 -c 'import hashlib, json, tomllib, pathlib; p = tomllib.load(open(pathlib.Path("${py.dir}/pyproject.toml"), "rb")); p.get("project", {}).pop("version", None); print(hashlib.sha256(json.dumps(p, sort_keys=True).encode()).hexdigest())')"
if [ -x "$CI_CACHE/backend-venv/bin/python" ] && [ -f "$CI_CACHE/backend-venv.hash" ] && [ "$(cat "$CI_CACHE/backend-venv.hash")" = "$HASH" ]; then
  echo "backend deps: cache hit ($HASH)"
else
  if [ ! -x "$CI_CACHE/backend-venv/bin/python" ]; then
    uv venv --python ${py.pythonVersion} "$CI_CACHE/backend-venv"
  fi
  (cd ${py.dir} && ${py.install})
  printf '%s\\n' "$HASH" > "$CI_CACHE/backend-venv.hash"
fi
ln -sfn "$CI_CACHE/backend-venv" ${py.dir}/.venv
`,
    };
  }

  if (config.deps?.node) {
    const node = config.deps.node;
    gates["deps:node"] = {
      name: "deps:node",
      slots: 2,
      command: (ctx) => {
        const hash = ctx.nodeDepsHash;
        const dirs = node.dirs;
        const pnpm = packageManager(frontendPkg ?? collabPkg) ?? "10.12.1";
        const quote = (value) => shellQuote(value);
        const setup = dirs
          .map((dir) => {
            const cache = `"$NODE_CACHE/${dir}/node_modules"`;
            return `if [ -d "$NODE_CACHE/${dir}" ] && [ ! -d ${cache} ]; then
  rm -rf "$NODE_CACHE/${dir}.migrating"
  mv "$NODE_CACHE/${dir}" "$NODE_CACHE/${dir}.migrating"
  mkdir -p "$NODE_CACHE/${dir}"
  mv "$NODE_CACHE/${dir}.migrating" ${cache}
fi`;
          })
          .join("\n");
        const links = dirs.map((dir) => `ln -sfn "$NODE_CACHE/${dir}/node_modules" ${dir}/node_modules`).join("\n");
        const installs = dirs
          .map(
            (dir) =>
              `(cd ${quote(dir)} && ${node.install} --store-dir "$CI_CACHE/pnpm-store")`,
          )
          .join("\n");
        const caches = dirs
          .map(
            (dir) =>
              `mkdir -p "$NODE_CACHE/${dir}"
rm -rf "$NODE_CACHE/${dir}/node_modules.new" && cp -a ${dir}/node_modules "$NODE_CACHE/${dir}/node_modules.new" && rm -rf "$NODE_CACHE/${dir}/node_modules" && mv "$NODE_CACHE/${dir}/node_modules.new" "$NODE_CACHE/${dir}/node_modules"`,
          )
          .join("\n");
        const hitDirs = dirs.map((dir) => `[ -d "$NODE_CACHE/${dir}/node_modules" ]`).join(" && ");
        const post = node.postInstall ? `\n${node.postInstall}` : "";
        return `set -euo pipefail
export PATH="$CI_CACHE/bin:$PATH"
export COREPACK_HOME="$CI_CACHE/corepack"
if command -v corepack >/dev/null 2>&1; then
  corepack enable
elif ! command -v pnpm >/dev/null 2>&1; then
  PNPM_VERSION="${pnpm}"
  echo "corepack unavailable; installing pnpm $PNPM_VERSION into $CI_CACHE/bin"
  npm install --global --prefix "$CI_CACHE" "pnpm@$PNPM_VERSION"
fi
if command -v flock >/dev/null 2>&1; then exec 9>"$CI_CACHE/node-deps.lock"; flock 9; fi
HASH="${hash}"
NODE_CACHE="$CI_CACHE/node-modules"
${setup}
NODE_STATUS="hit"
if [ -f "$NODE_CACHE/.hash" ] && [ "$(cat "$NODE_CACHE/.hash")" = "$HASH" ] && ${hitDirs}; then
  echo "node deps: cache hit ($HASH)"
  ${links}
else
  NODE_STATUS="miss"
  echo "node deps: cache miss ($HASH)"
  rm -rf ${dirs.map((dir) => `${dir}/node_modules`).join(" ")}
${installs}
${caches}
  printf '%s\\n' "$HASH" > "$NODE_CACHE/.hash"
fi${post}
echo "node deps: cache $NODE_STATUS (\${HASH:0:12})"
`;
      },
    };
  }

  if (config.deps?.python) {
    const py = config.deps.python;
    const sourceDirs = config.sourceDirs;
    const ruff = /\[tool\.ruff|ruff/.test(readText(resolve(config.root, "backend/pyproject.toml")));
    const mypy = /\[tool\.mypy|mypy/.test(readText(resolve(config.root, "backend/pyproject.toml")));
    if (ruff) {
      gates["backend:ruff"] = {
        name: "backend:ruff",
        needs: ["deps:backend"],
        command: `cd ${py.dir} && .venv/bin/ruff check . && .venv/bin/ruff format --check .`,
        slots: 1,
      };
    }
    if (mypy) {
      const targets = [...sourceDirs, ...(isDir(resolve(config.root, "backend/config")) ? ["config"] : [])];
      gates["backend:mypy"] = {
        name: "backend:mypy",
        needs: ["deps:backend"],
        command: `cd ${py.dir} && .venv/bin/mypy --cache-dir "$CI_CACHE/mypy-cache" ${targets.join(" ")}`,
        slots: 1,
      };
    }
    if (isFile(resolve(config.root, "backend/manage.py")) && config.settingsModule) {
      gates["backend:migrations"] = {
        name: "backend:migrations",
        needs: ["deps:backend"],
        when: (ctx) => !ctx.backend?.selected,
        command: `cd ${py.dir} && DJANGO_SETTINGS_MODULE=${config.settingsModule} .venv/bin/python manage.py makemigrations --check --dry-run --skip-checks`,
        slots: 1,
      };
    }
    gates["backend:tests"] = {
      name: "backend:tests",
      needs: ["deps:backend"],
      slots: (ctx) => (ctx.backend?.selected && ctx.backend.workers <= 2 ? 2 : 4),
      command: (ctx) => ctx.helpers.backendTestCommand(),
    };
  }

  if (config.halves.frontend.enabled && config.deps?.node) {
    const pkg = readJson(resolve(config.root, "frontend/package.json"));
    const typecheck = hasScript(pkg, "typecheck") || hasDep(pkg, "typescript") || hasDep(pkg, "typescript7");
    const locales = hasScript(pkg, "check:locales");
    const build = hasScript(pkg, "build") || hasDep(pkg, "vite");
    const unit = hasScript(pkg, "test") || hasScript(pkg, "test:ci") || hasDep(pkg, "vitest");
    if (typecheck) {
      gates["frontend:typecheck"] = {
        name: "frontend:typecheck",
        needs: ["deps:node"],
        command: () => {
          if (hasDep(pkg, "typescript7")) return "cd frontend && node node_modules/typescript7/bin/tsc --noEmit";
          if (hasScript(pkg, "typecheck")) return "cd frontend && pnpm run typecheck";
          return "cd frontend && pnpm exec tsc --noEmit";
        },
        slots: 1,
      };
    }
    if (config.lint?.enabled) {
      gates["frontend:lint"] = {
        name: "frontend:lint",
        needs: ["deps:node"],
        command: (ctx) => {
          if (ctx.lint.full) return config.lint.fullCommand ?? "cd frontend && pnpm run lint";
          const targets = ctx.lint.targets.map((file) => file.slice(`${config.lint.packageDir}/`.length));
          return `cd ${config.lint.packageDir} && pnpm exec eslint ${targets.map(shellQuote).join(" ")} --cache --cache-location "$CI_CACHE/eslintcache"`;
        },
        when: (ctx) => ctx.lint.full || ctx.lint.targets.length > 0,
        slots: (ctx) => (ctx.lint.full ? 2 : 1),
      };
    }
    if (locales) {
      gates["frontend:locales"] = {
        name: "frontend:locales",
        needs: ["deps:node"],
        command: "cd frontend && pnpm run check:locales",
        slots: 1,
      };
    }
    if (unit && config.unit?.enabled) {
      gates["frontend:unit"] = {
        name: "frontend:unit",
        needs: ["deps:node"],
        when: (ctx) => ctx.unit.mode !== "skip",
        slots: (ctx) => (ctx.unit.mode === "related" ? 2 : 4),
        command: (ctx) => ctx.helpers.unitCommand(),
      };
    }
    if (build) {
      gates["frontend:build"] = {
        name: "frontend:build",
        needs: ["deps:node"],
        command: "cd frontend && pnpm run build",
        slots: 2,
      };
    }
    if (config.e2e?.enabled) {
      gates["frontend:e2e"] = {
        name: "frontend:e2e",
        needs: ["deps:node"],
        when: (ctx) => ctx.e2e.full || ctx.e2e.specs.length > 0,
        slots: 4,
        stream: true,
        timeoutMs: 20 * 60_000,
        command: (ctx) => ctx.helpers.e2eCommand(),
      };
    }
  }

  if (config.deps?.node) {
    for (const [script, name] of [
      ["typecheck", "collab:typecheck"],
      ["test", "collab:test"],
      ["build", "collab:build"],
    ]) {
      if (hasScript(collabPkg, script)) {
        gates[name] = {
          name,
          needs: ["deps:node"],
          command: `cd collab && pnpm ${script}`,
          slots: script === "test" ? 2 : 1,
        };
      }
    }
  }

  // Backend, frontend and collab gates are only planned when their half is
  // active. Node dependencies serve both frontend and collab.
  for (const [name, gate] of Object.entries(gates)) {
    if (name.startsWith("backend:") || name === "deps:backend") {
      gate.when = ((previous) => (ctx) => ctx.halves.backend && (previous ? previous(ctx) : true))(gate.when);
    } else if (name.startsWith("frontend:")) {
      gate.when = ((previous) => (ctx) => ctx.halves.frontend && (previous ? previous(ctx) : true))(gate.when);
    } else if (name.startsWith("collab:")) {
      gate.when = ((previous) => (ctx) => ctx.halves.collab && (previous ? previous(ctx) : true))(gate.when);
    } else if (name === "deps:node") {
      gate.when = ((previous) => (ctx) => (ctx.halves.frontend || ctx.halves.collab) && (previous ? previous(ctx) : true))(gate.when);
    }
  }
  return gates;
}

