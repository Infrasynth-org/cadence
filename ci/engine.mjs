#!/usr/bin/env node
/**
 * Cadence CI engine — config-driven planning, selection and execution.
 *
 * One job, independent gates scheduled by a dependency DAG, a shared cache,
 * and a single machine-readable summary. Repositories provide a
 * cadence.config.mjs; omitted settings are auto-detected for the common
 * frontend/ + backend/ (+ collab/) layout.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildAutoConfig, buildDefaultGates } from "./defaults.mjs";
import { createE2eSelector } from "./e2e-impact.mjs";
import {
  hashEntries,
  hashText,
  isFile,
  readJson,
  shellQuote,
  toPosix,
} from "./util.mjs";

export const ENGINE_DIR = dirname(fileURLToPath(import.meta.url));
export const CLI_PATH = join(ENGINE_DIR, "cli.mjs");
export const BACKEND_IMPACT_PATH = join(ENGINE_DIR, "backend_impact.py");

export function defineConfig(config = {}) {
  return config;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeValue(base, override) {
  if (override === undefined) return base;
  if (override === null || override === false) return override;
  if (Array.isArray(override)) return override;
  if (isPlainObject(base) && isPlainObject(override)) {
    const result = { ...base };
    for (const [key, value] of Object.entries(override)) {
      if (["command", "when", "needs", "slots", "env", "cwd", "timeoutMs", "stream"].includes(key)) {
        result[key] = value;
        continue;
      }
      result[key] = mergeValue(base[key], value);
    }
    return result;
  }
  return override;
}

export function mergeConfig(base, override) {
  const merged = mergeValue(base, override ?? {});
  if (base.gates && override?.gates) {
    const gates = { ...base.gates };
    for (const [name, value] of Object.entries(override.gates)) {
      if (value === false || value === null) delete gates[name];
      else gates[name] = isPlainObject(gates[name]) && isPlainObject(value) ? mergeValue(gates[name], value) : value;
    }
    merged.gates = gates;
  }
  if (override?.e2e === false) merged.e2e = { enabled: false };
  if (override?.unit === false) merged.unit = { enabled: false };
  if (override?.lint === false) merged.lint = { enabled: false };
  if (override?.backendImpact === false) merged.backendImpact = { enabled: false };
  if (override?.testDb === false) merged.testDb = { enabled: false };
  return merged;
}

export async function loadConfig(root, explicitConfig) {
  root = resolve(root);
  const auto = buildAutoConfig(root);
  let configPath = explicitConfig ? resolve(root, explicitConfig) : null;
  if (!configPath) {
    for (const candidate of ["cadence.config.mjs", "ci/cadence.config.mjs"]) {
      if (isFile(resolve(root, candidate))) {
        configPath = resolve(root, candidate);
        break;
      }
    }
  }
  let user = {};
  if (configPath) {
    const module = await import(`${pathToFileURL(configPath).href}?t=${Date.now()}`);
    user = module.default ?? module.config ?? {};
  }
  const config = mergeConfig(auto, user);
  config.root = root;
  config.cache = resolve(root, config.cache ?? auto.cache);
  config.logDir = resolve(root, config.logDir ?? ".ci-logs");
  config.configPath = configPath;
  if (!config.halves) config.halves = {};
  const defaults = buildDefaultGates(config);
  const gates = { ...defaults };
  for (const [name, value] of Object.entries(user.gates ?? {})) {
    const prefix = name.split(":")[0];
    // A config often overrides a preset gate (e.g. frontend:build) even in a
    // repo part where that half is auto-detected as absent; do not resurrect
    // a gate for a disabled half.
    if (config.halves?.[prefix] && config.halves[prefix].enabled === false) continue;
    if (value === false || value === null) delete gates[name];
    else if (isPlainObject(gates[name]) && isPlainObject(value)) gates[name] = mergeValue(gates[name], value);
    else gates[name] = value;
  }
  config.gates = gates;
  for (const [name, half] of Object.entries(config.halves)) {
    half.paths = half.paths ?? [`${name}/`];
    half.forceEnv = half.forceEnv ?? `CI_FORCE_${name.toUpperCase()}`;
  }
  if (config.e2e?.enabled) {
    config.e2e.specDir = config.e2e.specDir ?? "frontend/e2e";
    config.e2e.cwd = config.e2e.cwd ?? (config.e2e.specDir.includes("/") ? config.e2e.specDir.slice(0, config.e2e.specDir.lastIndexOf("/")) : ".");
    config.e2e.fullEvents = config.e2e.fullEvents ?? ["schedule"];
  }
  return config;
}

function tryGit(root, argv) {
  try {
    return execFileSync("git", argv, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function changedFiles(root, env, forceAll) {
  if (env.CI_CHANGED_FILE) {
    try {
      return readFileSync(resolve(root, env.CI_CHANGED_FILE), "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return null;
    }
  }
  const event = env.CI_EVENT || "";
  if (forceAll) return null;
  if (event === "pull_request") {
    const mergeBase = tryGit(root, ["merge-base", env.CI_BASE_REF || "origin/main", "HEAD"]);
    if (mergeBase) {
      const diff = tryGit(root, ["diff", "--name-only", mergeBase, "HEAD"]);
      if (diff !== null) return diff ? diff.split("\n") : [];
    }
    return null;
  }
  if (event === "push") {
    const before = env.CI_BEFORE || "";
    if (before && !/^0+$/.test(before) && tryGit(root, ["cat-file", "-e", `${before}^{commit}`]) !== null) {
      const diff = tryGit(root, ["diff", "--name-only", before, "HEAD"]);
      if (diff !== null) return diff ? diff.split("\n") : [];
    }
    const mergeBase = tryGit(root, ["merge-base", env.CI_BASE_REF || "origin/main", "HEAD"]);
    if (mergeBase) {
      const diff = tryGit(root, ["diff", "--name-only", mergeBase, "HEAD"]);
      if (diff !== null && diff) return diff.split("\n");
    }
    return null;
  }
  return null;
}

function resolveValue(value, ctx) {
  return typeof value === "function" ? value(ctx) : value;
}

function touched(set, prefixes) {
  if (set === null || set.size === 0) return true;
  return [...set].some((file) => (prefixes ?? []).some((rule) => (rule.endsWith("/") ? file.startsWith(rule) : file === rule)));
}

function relativeSpecs(ctx, specs, cwd) {
  const base = resolve(ctx.root, cwd);
  return specs.map((spec) => toPosix(relative(base, resolve(ctx.root, spec))));
}

export function buildPlan(config, env, options) {
  const root = config.root;
  const isPr = env.CI_EVENT === "pull_request";
  const isPush = env.CI_EVENT === "push";
  const forceAll = options.forceAll;
  const changed = changedFiles(root, env, forceAll);
  const changedList = changed === null ? null : changed;
  const changedSet = changed === null ? null : new Set(changed);
  const baseRef = env.CI_BASE_REF || config.baseRef || "origin/main";

  let diffBase = null;
  if (!env.CI_CHANGED_FILE) {
    if (isPr) diffBase = tryGit(root, ["merge-base", baseRef, "HEAD"]);
    else if (isPush) {
      const before = env.CI_BEFORE || "";
      if (before && !/^0+$/.test(before) && tryGit(root, ["cat-file", "-e", `${before}^{commit}`]) !== null) diffBase = before;
      else diffBase = tryGit(root, ["merge-base", baseRef, "HEAD"]);
    }
  }

  const appShared = touched(changedSet, config.shared?.app);
  const pipelineShared = touched(changedSet, config.shared?.pipeline);
  const forced = {};
  const halves = {};
  for (const [name, half] of Object.entries(config.halves ?? {})) {
    const forceEnv = half.forceEnv ?? `CI_FORCE_${name.toUpperCase()}`;
    forced[name] = ["true", "1", "yes"].includes(String(env[forceEnv] ?? "").toLowerCase());
    halves[name] = half.enabled !== false && (forced[name] || appShared || touched(changedSet, half.paths));
  }
  forced.ALL = forceAll;

  // ---- e2e impact selection ------------------------------------------------
  let e2e = { full: false, specs: [], reason: "e2e disabled" };
  let e2eSelector = null;
  if (config.e2e?.enabled && halves.frontend) {
    e2eSelector = createE2eSelector(config.e2e, { root, readdir: readdirSync });
    const full =
      forceAll ||
      changedSet === null ||
      changedSet.size === 0 ||
      forced.frontend ||
      (config.e2e.fullEvents ?? ["schedule"]).includes(env.CI_EVENT || "");
    if (full) {
      e2e = { full: true, specs: e2eSelector.allSpecs(), reason: `full run (${env.CI_EVENT || "forced"})` };
    } else {
      e2e = e2eSelector.select(changedList);
      if (!e2e.full && e2e.specs.length === 0 && config.e2e.flowSpec) {
        e2e = {
          full: false,
          specs: [`${e2eSelector.specDir}/${config.e2e.flowSpec}`],
          reason: "shared/forced change: flow smoke",
        };
      }
    }
  }

  // ---- frontend unit + lint plans -----------------------------------------
  const unitConfig = config.unit ?? { enabled: false };
  let unit = { mode: "skip", files: [], command: "true", reason: "unit disabled" };
  if (unitConfig.enabled && halves.frontend) {
    const list = changedList ?? [];
    const sourcePrefix = unitConfig.sourcePrefix ?? "frontend/src/";
    const e2ePrefix = unitConfig.e2ePrefix ?? "frontend/e2e/";
    const packageDir = unitConfig.packageDir ?? "frontend";
    const pkgPrefix = `${packageDir}/`;
    const configRiskPrefixes = unitConfig.configRiskPrefixes ?? [`${sourcePrefix}test/`];
    const nonUnit = changedList === null ? [] : list.filter(
      (file) => file.startsWith(pkgPrefix) && !file.startsWith(sourcePrefix) && !file.startsWith(e2ePrefix),
    );
    const configRisk =
      changedList === null ||
      list.length === 0 ||
      appShared ||
      forced.frontend ||
      nonUnit.length > 0 ||
      list.some((file) => configRiskPrefixes.some((prefix) => file.startsWith(prefix)));
    const changedSrc = changedList === null ? [] : list.filter((file) => file.startsWith(sourcePrefix) && !file.startsWith(e2ePrefix));
    const mode = configRisk ? "full" : changedSrc.length > 0 ? "related" : "skip";
    const files = mode === "related" ? changedSrc.map((file) => file.slice(pkgPrefix.length)) : [];
    unit = { mode, files, reason: mode === "full" ? "full suite" : mode === "related" ? `${files.length} related file(s)` : "no unit files changed" };
  }

  const lintConfig = config.lint ?? { enabled: false };
  let lint = { full: false, targets: [], reason: "lint disabled" };
  if (lintConfig.enabled && halves.frontend) {
    const packageDir = lintConfig.packageDir ?? "frontend";
    const pkgPrefix = `${packageDir}/`;
    const changedFrontend = (changedList ?? []).filter((file) => file.startsWith(pkgPrefix));
    const prefixes = lintConfig.prefixes ?? [`${pkgPrefix}src/`, `${pkgPrefix}e2e/`];
    const full =
      changedList === null ||
      changedList.length === 0 ||
      (changedFrontend.length > 0 &&
        changedFrontend.some((file) => !prefixes.some((prefix) => file.startsWith(prefix))));
    if (full) {
      lint = { full: true, targets: [], reason: "full repository" };
    } else {
      const targets = changedFrontend
        .filter((file) => (lintConfig.extensions ?? /\.(ts|tsx|js|mjs|cjs)$/).test(file))
        .filter((file) => !(lintConfig.ignorePrefixes ?? []).some((prefix) => file.startsWith(prefix)))
        .filter((file) => isFile(resolve(root, file)));
      lint = { full: false, targets, reason: targets.length ? `${targets.length} file(s)` : "no lintable files changed" };
    }
  }

  // ---- backend impact selection -------------------------------------------
  const impactConfig = config.backendImpact ?? { enabled: false };
  const backendDir = impactConfig.root ?? config.deps?.python?.dir ?? "backend";
  const mapPath = resolve(config.cache, impactConfig.mapFile ?? "backend-impact.json");
  const impScript = impactConfig.script ? resolve(root, impactConfig.script) : BACKEND_IMPACT_PATH;
  const sourceDirs = impactConfig.sourceDirs ?? config.sourceDirs ?? [];
  const testsDir = impactConfig.testsDir ?? "tests";
  const testDb = config.testDb ?? { enabled: false };
  let testDbDir = null;
  if (testDb.enabled && testDb.hashPaths?.length) {
    testDbDir = resolve(config.cache, "test-db", hashEntries(root, testDb.hashPaths).slice(0, 16));
  }
  let backend = {
    enabled: Boolean(halves.backend && config.deps?.python),
    plan: { mode: "full", targets: [], reason: impactConfig.enabled ? "full run" : "impact map disabled" },
    selected: null,
    workers: impactConfig.maxWorkers ?? 4,
    buildMap: false,
    mapPath,
    script: impScript,
    backendDir,
    sourceDirs,
    testsDir,
    testDbDir,
  };
  if (backend.enabled) {
    const impactEnabled = Boolean(impactConfig.enabled);
    let plan = impactConfig.enabled ? { mode: "full", targets: [], reason: "full run" } : { mode: "full", targets: [], reason: "impact map disabled" };
    const shouldSelect = impactEnabled && (isPr || isPush) && !forceAll && changedSet && changedSet.size > 0 && diffBase && existsSync(mapPath);
    const refreshAlways = impactConfig.refresh === "always";
    if (impactEnabled && isPush && refreshAlways && !forceAll && changedSet && changedSet.size > 0 && diffBase) {
      plan = { mode: "full", targets: [], reason: "map refresh on main" };
    } else if (shouldSelect) {
      const selectArgs = [
        "select",
        "--base",
        diffBase,
        "--map",
        mapPath,
        "--root",
        backendDir,
        ...sourceDirs.flatMap((source) => ["--source", source]),
        "--tests",
        testsDir,
        "--max-selected",
        String(impactConfig.maxSelected ?? 200),
        "--max-fraction",
        String(impactConfig.maxFraction ?? 0.5),
        ...(impactConfig.baselineTests ?? []).flatMap((test) => ["--baseline", test]),
        ...(impactConfig.alwaysFull ?? []).flatMap((pattern) => ["--always-full", pattern]),
        ...(impactConfig.versionFiles ?? []).flatMap((file) => ["--ignore-version-file", file]),
      ];
      try {
        const raw = execFileSync("python3", [impScript, ...selectArgs], {
          cwd: root,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        plan = JSON.parse(raw.trim());
      } catch (error) {
        const detail = error.stderr ? String(error.stderr).trim().split("\n").slice(-1)[0] : "";
        plan = { mode: "full", targets: [], reason: detail ? `selector failed: ${detail}` : "selector failed" };
      }
    } else if (impactEnabled && (isPr || isPush) && !existsSync(mapPath)) {
      plan = { mode: "full", targets: [], reason: "no impact map yet" };
    }
    const selected = plan.mode === "selected" && Array.isArray(plan.targets) ? plan.targets : null;
    const buildMap =
      impactEnabled &&
      !selected &&
      (isPush || env.CI_EVENT === "schedule" || forceAll) &&
      !env.CI_CHANGED_FILE;
    const workers = selected
      ? Math.min(impactConfig.maxWorkers ?? 4, Math.max(1, Math.ceil(selected.length / 8)))
      : impactConfig.maxWorkers ?? 4;
    backend = {
      ...backend,
      plan,
      selected,
      workers,
      buildMap,
      dbCacheEnabled: testDbDir !== null,
      settingsModule: config.settingsModule,
    };
  }

  // ---- context -------------------------------------------------------------
  const ctx = {
    config,
    root,
    cache: config.cache,
    env,
    event: env.CI_EVENT || "local",
    isPr,
    isPush,
    forceAll,
    baseRef,
    diffBase,
    changed: changedList,
    changedSet,
    appShared,
    pipelineShared,
    forced,
    halves,
    e2e,
    e2eSelector,
    unit,
    lint,
    backend,
    testDbDir,
    nodeDepsHash: null,
    engineDir: ENGINE_DIR,
    helpers: {},
  };

  if (config.deps?.node) {
    const parts = [];
    for (const dir of config.deps.node.dirs ?? []) {
      const pkg = readJson(resolve(root, dir, "package.json"));
      if (pkg) {
        const stripped = { ...pkg };
        delete stripped.version;
        parts.push(JSON.stringify(stripped));
      }
      try {
        parts.push(readFileSync(resolve(root, dir, "pnpm-lock.yaml"), "utf8"));
      } catch {
        parts.push("");
      }
    }
    ctx.nodeDepsHash = hashText(parts.join("\0"));
  }

  ctx.helpers = {
    backendTestCommand: () => backendTestCommand(ctx),
    e2eCommand: () => e2eCommand(ctx),
    unitCommand: () => unitCommand(ctx),
    selfCheckCommand: () => selfCheckCommand(config),
  };
  return ctx;
}

function pytestEnvironment(ctx) {
  const parts = [];
  if (ctx.backend.settingsModule) parts.push(`DJANGO_SETTINGS_MODULE=${ctx.backend.settingsModule}`);
  if (ctx.testDbDir) {
    parts.push(`CADENCE_TEST_DB_DIR=${shellQuote(ctx.testDbDir)}`);
    parts.push(`PYTHONPATH=${shellQuote(ENGINE_DIR)}\${PYTHONPATH:+:$PYTHONPATH}`);
  }
  return parts.join(" ");
}

function pytestPluginArgs(ctx) {
  if (!ctx.testDbDir) return "";
  return ` -p ${ctx.config.testDb.module ?? "pytest_db_cache"} --reuse-db`;
}

function backendTestCommand(ctx) {
  const backendDir = ctx.backend.backendDir;
  const python = ".venv/bin/python";
  const envPrefix = pytestEnvironment(ctx);
  const plugin = pytestPluginArgs(ctx);
  const workers = ctx.backend.workers;
  if (ctx.backend.selected) {
    const targets = ctx.backend.selected.map(shellQuote).join(" ");
    return `cd ${shellQuote(backendDir)} && ${envPrefix} ${python} -m pytest -q -p no:cacheprovider --no-header -n ${workers}${plugin} ${targets}`;
  }
  const sources = ctx.backend.sourceDirs ?? [];
  const cov = sources.map((source) => `--cov=${source}`).join(" ");
  const covArgs = cov ? ` ${cov} --cov-report=term-missing` : "";
  const context = ctx.backend.buildMap ? " --cov-context=test" : "";
  let command = `cd ${shellQuote(backendDir)} && ${envPrefix} ${python} -m pytest -q -p no:cacheprovider --no-header -n ${workers}${covArgs}${context}${plugin}`;
  if (ctx.backend.buildMap) {
    const script = shellQuote(ctx.backend.script);
    const args = [
      "build",
      "--coverage",
      ".coverage",
      "--root",
      ".",
      "--commit",
      '"$(git rev-parse HEAD)"',
      "--out",
      shellQuote(ctx.backend.mapPath),
      ...(ctx.backend.sourceDirs ?? []).flatMap((source) => ["--source", shellQuote(source)]),
      "--tests",
      shellQuote(ctx.backend.testsDir),
    ].join(" ");
    command += ` && ${python} ${script} ${args}`;
    const prewarm = ctx.config.backendImpact?.prewarmTests ?? [];
    if (prewarm.length) {
      command += ` && ${envPrefix} ${python} -m pytest -q -p no:cacheprovider --no-header --reuse-db${plugin} ${prewarm.map(shellQuote).join(" ")}`;
    }
  }
  return command;
}

function e2eCommand(ctx) {
  const config = ctx.config.e2e;
  const cwd = config.cwd ?? "frontend";
  const args = ctx.e2e.full ? [] : relativeSpecs(ctx, ctx.e2e.specs, cwd);
  if (typeof config.command === "function") return config.command({ ...ctx, specArgs: args });
  if (typeof config.command === "string" && config.command !== "playwright") {
    return config.command.replaceAll("{specs}", args.map(shellQuote).join(" "));
  }
  const list = args.length ? ` ${args.map(shellQuote).join(" ")}` : "";
  return `cd ${shellQuote(cwd)} && if [ -d /ms-playwright ]; then export PLAYWRIGHT_BROWSERS_PATH=/ms-playwright; else export PLAYWRIGHT_BROWSERS_PATH="$CI_CACHE/ms-playwright"; pnpm exec playwright install --with-deps chromium; fi && E2E_WORKERS="\${E2E_WORKERS:-$(nproc 2>/dev/null || echo 4)}" pnpm exec playwright test${list}`;
}

function unitCommand(ctx) {
  const config = ctx.config.unit;
  const packageDir = config.packageDir ?? "frontend";
  if (ctx.unit.mode === "related") {
    if (typeof config.relatedCommand === "function") return config.relatedCommand({ ...ctx, files: ctx.unit.files });
    return `cd ${shellQuote(packageDir)} && pnpm exec vitest related ${ctx.unit.files.map(shellQuote).join(" ")} --run --maxWorkers=2`;
  }
  if (typeof config.fullCommand === "function") return config.fullCommand(ctx);
  return config.fullCommand ?? `cd ${shellQuote(packageDir)} && pnpm test:ci`;
}

function selfCheckCommand(config) {
  const args = [CLI_PATH, "--root", config.root, "--self-check"];
  if (config.configPath) args.push("--config", config.configPath);
  let command = `node ${args.map(shellQuote).join(" ")}`;
  if (config.backendImpact?.enabled) {
    command += ` && python3 -m py_compile ${shellQuote(BACKEND_IMPACT_PATH)}`;
  }
  return command;
}

export function resolveGates(config, ctx) {
  const definitions = config.gates ?? {};
  const resolved = {};
  for (const [key, raw] of Object.entries(definitions)) {
    if (!raw || raw === false) continue;
    const definition = typeof raw === "function" ? raw(ctx) : raw;
    if (!definition) continue;
    if (definition.when !== undefined && !resolveValue(definition.when, ctx)) continue;
    const command = resolveValue(definition.command, ctx);
    if (!command) throw new Error(`gate ${key} has no command`);
    resolved[key] = {
      key,
      name: definition.name ?? key,
      command,
      cwd: resolveValue(definition.cwd, ctx),
      env: resolveValue(definition.env, ctx) ?? {},
      slots: Math.max(1, Number(resolveValue(definition.slots, ctx) ?? 1)),
      timeoutMs: definition.timeoutMs,
      stream: definition.stream === true,
      needs: resolveValue(definition.needs, ctx) ?? [],
    };
  }
  for (const [key, step] of Object.entries(resolved)) {
    const needs = [];
    for (const need of step.needs) {
      if (need === key) throw new Error(`gate ${key} depends on itself`);
      if (!(need in definitions)) throw new Error(`gate ${key} needs unknown gate ${need}`);
      if (resolved[need]) needs.push(need);
    }
    step.needs = needs;
  }
  return resolved;
}

function capacityFor(config, ctx) {
  if (typeof config.capacity === "function") return Number(config.capacity(ctx));
  if (typeof config.capacity === "number") return config.capacity;
  const env = Number(ctx.env.CADENCE_CONCURRENCY || ctx.env.CI_CONCURRENCY || 0);
  if (env) return env;
  const mixed = (ctx.halves.backend && ctx.halves.frontend) || ctx.halves.collab;
  return mixed ? 5 : 8;
}

function seconds(ms) {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function slug(name) {
  return name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
}

function runStep(step, ctx) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const child = spawn("bash", ["-c", step.command], {
      cwd: step.cwd ? resolve(ctx.root, step.cwd) : ctx.root,
      env: {
        ...ctx.env,
        ...step.env,
        CI_CACHE: ctx.cache,
        CADENCE_ROOT: ctx.root,
        CADENCE_CI: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (step.stream) process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, step.timeoutMs ?? 12 * 60_000);
    child.on("error", (error) => {
      output += `\n[cadence-ci] spawn error: ${error.message}\n`;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      const ok = code === 0 && !timedOut;
      const logPath = resolve(ctx.config.logDir, `${slug(step.name)}.log`);
      writeFileSync(logPath, output);
      resolvePromise({ name: step.name, key: step.key, cmd: step.command, ok, code: code ?? -1, signal, timedOut, durationMs, logPath, output });
    });
  });
}

function reportResult(result) {
  if (result.ok) {
    process.stdout.write(`✅ ${result.name} (${seconds(result.durationMs)})\n`);
    const tail = result.output.trim().split("\n").filter(Boolean).slice(-2);
    for (const line of tail) process.stdout.write(`   ${line.slice(0, 200)}\n`);
    return;
  }
  process.stdout.write(`❌ ${result.name} (${seconds(result.durationMs)}${result.timedOut ? ", timed out" : ""})\n`);
  const lines = result.output.trim().split("\n");
  const shown = lines.slice(-120);
  process.stdout.write(`${shown.join("\n")}\n`);
  if (lines.length > shown.length) process.stdout.write(`   … ${lines.length - shown.length} earlier line(s) in ${result.logPath}\n`);
  process.stdout.write(`   log: ${result.logPath}\n`);
  process.stdout.write(`   repro: ${result.cmd.replace(/\n+/g, " ").slice(0, 240)}\n`);
}

/**
 * DAG scheduler: a gate starts as soon as its dependencies succeeded and the
 * machine has slots for it. Heavier gates acquire more slots so tests do not
 * contend with every light gate at once.
 */
async function runScheduled(steps, capacity, ctx) {
  const pending = new Map(steps.map((step) => [step.key, step]));
  const order = steps.map((step) => step.key);
  const ok = new Set();
  const failed = new Set();
  const skipped = [];
  const results = [];
  let active = 0;
  let activeSlots = 0;
  return new Promise((resolvePromise) => {
    const finishIfIdle = () => {
      if (pending.size === 0 && active === 0) resolvePromise({ results, skipped });
    };
    const pump = () => {
      let launched = true;
      while (launched) {
        launched = false;
        // Skip gates whose dependencies failed or were skipped.
        for (const [key, step] of [...pending.entries()]) {
          if (step.needs.some((need) => failed.has(need))) {
            pending.delete(key);
            skipped.push({ name: step.name, reason: "dependency failed" });
            failed.add(key);
          }
        }
        // Heaviest ready gates first, preserving declaration order for ties.
        const ready = order
          .map((key, index) => ({ key, index, step: pending.get(key) }))
          .filter((entry) => entry.step && entry.step.needs.every((need) => ok.has(need)))
          .sort((left, right) => right.step.slots - left.step.slots || left.index - right.index);
        for (const { key, step } of ready) {
          if (!pending.has(key)) continue;
          if (step.slots > capacity) throw new Error(`gate ${step.name} needs ${step.slots} slots but capacity is ${capacity}`);
          if (activeSlots + step.slots > capacity) continue;
          pending.delete(key);
          launched = true;
          active += 1;
          activeSlots += step.slots;
          process.stdout.write(`… ${step.name}\n`);
          runStep(step, ctx).then((result) => {
            active -= 1;
            activeSlots -= step.slots;
            if (result.ok) ok.add(key);
            else failed.add(key);
            results.push(result);
            reportResult(result);
            pump();
          });
        }
      }
      finishIfIdle();
    };
    pump();
  });
}

function describePlan(ctx, steps) {
  console.log(`cadence-ci plan · event=${ctx.event} · changed=${ctx.changedSet === null ? "unknown → all" : ctx.changedSet.size}`);
  console.log(`halves: ${Object.entries(ctx.halves).map(([name, active]) => `${name}=${active}`).join(" ")}`);
  if (ctx.config.e2e?.enabled && ctx.halves.frontend) {
    console.log(`e2e impact: ${ctx.e2e.full ? "full suite" : `${ctx.e2e.specs.length} spec(s)`} · ${ctx.e2e.reason}`);
  }
  if (ctx.config.unit?.enabled && ctx.halves.frontend) {
    console.log(
      `unit: ${ctx.unit.mode}${ctx.unit.files.length ? ` (${ctx.unit.files.length} file(s))` : ""} · lint: ${ctx.lint.full ? "full" : `${ctx.lint.targets.length} file(s)`} · ${ctx.lint.reason}`,
    );
  }
  if (ctx.backend.enabled) {
    const summary = ctx.backend.selected
      ? `selected ${ctx.backend.selected.length} (${ctx.backend.workers} worker(s))`
      : `full${ctx.backend.buildMap ? " + impact map" : ""}`;
    console.log(`backend tests: ${summary} · ${ctx.backend.plan.reason || "tests covering the changed functions"}`);
  }
  if (ctx.pipelineShared) console.log("pipeline self-check: ci:self");
  console.log(`steps: ${steps.map((step) => step.name).join(", ")}`);
}

export async function selfCheck(root, explicitConfig) {
  const errors = [];
  let config;
  try {
    config = await loadConfig(root, explicitConfig);
  } catch (error) {
    return { ok: false, errors: [`cannot load config: ${error.message}`] };
  }
  if (config.e2e?.enabled) {
    try {
      const selector = createE2eSelector(config.e2e, { root: config.root, readdir: readdirSync });
      const result = selector.selfCheck();
      if (!result.ok) errors.push(...result.errors);
      else {
        console.log(
          `e2e impact map: ${result.specs} specs assigned across ${result.groups} groups${config.e2e.buildSmoke?.length ? ` · build config runs ${config.e2e.buildSmoke.length} smoke spec pattern(s)` : ""}`,
        );
      }
    } catch (error) {
      errors.push(`e2e impact check failed: ${error.message}`);
    }
  }
  const gateNames = Object.keys(config.gates ?? {}).filter((name) => config.gates[name]);
  if (gateNames.length === 0) errors.push("no gates configured or auto-detected");
  for (const [name, raw] of Object.entries(config.gates ?? {})) {
    if (!raw) continue;
    const def = typeof raw === "function" ? {} : raw;
    for (const need of Array.isArray(def.needs) ? def.needs : []) {
      if (!(need in config.gates)) errors.push(`gate ${name} needs unknown gate ${need}`);
    }
  }
  if (config.backendImpact?.enabled) {
    try {
      execFileSync("python3", ["-m", "py_compile", BACKEND_IMPACT_PATH], { stdio: "ignore" });
    } catch (error) {
      errors.push(`backend impact script does not compile: ${error.message}`);
    }
  }
  return { ok: errors.length === 0, errors, config };
}

export async function runCli(argv = process.argv.slice(2)) {
  const args = new Set(argv);
  let root = process.cwd();
  let explicitConfig = null;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--root" && argv[index + 1]) root = resolve(argv[index + 1]);
    if (argv[index] === "--config" && argv[index + 1]) explicitConfig = argv[index + 1];
  }
  if (args.has("--self-check")) {
    const result = await selfCheck(root, explicitConfig);
    if (!result.ok) {
      for (const error of result.errors) console.error(`self-check: ${error}`);
      console.error(`self-check failed (${result.errors.length} error(s))`);
      return 1;
    }
    console.log("self-check ok");
    return 0;
  }
  const config = await loadConfig(root, explicitConfig);
  const forceAll = args.has("--all") || ["true", "1", "yes"].includes(String(process.env.CI_FORCE_ALL ?? "").toLowerCase());
  const ctx = buildPlan(config, process.env, { forceAll });
  const steps = Object.values(resolveGates(config, ctx));
  describePlan(ctx, steps);
  if (args.has("--dry-run")) return 0;
  mkdirSync(config.logDir, { recursive: true });
  mkdirSync(config.cache, { recursive: true });

  const started = Date.now();
  const capacity = capacityFor(config, ctx);
  const { results, skipped } = await runScheduled(steps, capacity, ctx);
  const failed = results.filter((result) => !result.ok);
  const totalMs = Date.now() - started;
  const summary = {
    schema: "cadence-ci-v1",
    event: ctx.event,
    changed: ctx.changedSet === null ? null : ctx.changedSet.size,
    halves: ctx.halves,
    totalMs,
    passed: results.filter((result) => result.ok).map((result) => ({ name: result.name, durationMs: result.durationMs })),
    failed: failed.map((result) => ({ name: result.name, durationMs: result.durationMs, cmd: result.cmd, log: result.logPath })),
    skipped,
  };
  writeFileSync(resolve(config.logDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(
    `\n${failed.length ? "❌" : "✅"} cadence-ci · ${results.filter((result) => result.ok).length} passed · ${failed.length} failed${skipped.length ? ` · ${skipped.length} skipped` : ""} · ${seconds(totalMs)} total\n`,
  );
  if (failed.length) process.stdout.write(`failed: ${failed.map((result) => result.name).join(", ")}\n`);
  return failed.length ? 1 : 0;
}
