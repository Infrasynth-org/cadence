#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "0.1.0";
const HERE = dirname(fileURLToPath(import.meta.url));

interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

function resolvePlaywrightCli(): string {
  const candidates: Array<() => string> = [
    () => createRequire(join(process.cwd(), "package.json")).resolve("@playwright/test/cli"),
    () => createRequire(import.meta.url).resolve("@playwright/test/cli"),
  ];
  for (const candidate of candidates) {
    try {
      return candidate();
    } catch {
      // try the next resolution root
    }
  }
  throw new Error("Cadence needs @playwright/test in the project (pnpm add -D @playwright/test)");
}

function playwrightVersion(): string {
  try {
    const cli = resolvePlaywrightCli();
    let dir = dirname(cli);
    for (let index = 0; index < 5; index += 1) {
      const manifest = join(dir, "package.json");
      if (existsSync(manifest)) {
        const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string };
        if (parsed.name === "playwright" || parsed.name === "@playwright/test") return parsed.version ?? "unknown";
      }
      dir = dirname(dir);
    }
  } catch {
    // playwright is optional for doctor
  }
  return "not installed";
}

function reportPath(args: string[]): string | undefined {
  const index = args.indexOf("--report");
  if (index >= 0 && args[index + 1]) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith("--report="));
  return inline?.slice("--report=".length);
}

function stripCadenceFlags(args: string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--report") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--report=")) continue;
    out.push(arg);
  }
  return out;
}

function runCommand(args: string[], io: CliIo): number | Promise<number> {
  const cli = resolvePlaywrightCli();
  const report = reportPath(args);
  const forwarded = stripCadenceFlags(args);
  const env: NodeJS.ProcessEnv = { ...process.env, CADENCE: "1" };
  if (report) env.CADENCE_REPORT_PATH = resolve(report);
  return new Promise<number>((done) => {
    const child = spawn(process.execPath, [cli, "test", ...forwarded], { stdio: "inherit", env });
    const forward = (signal: NodeJS.Signals) => {
      try {
        child.kill(signal);
      } catch {
        // child already gone
      }
    };
    process.once("SIGINT", () => forward("SIGINT"));
    process.once("SIGTERM", () => forward("SIGTERM"));
    child.on("error", (error) => {
      io.stderr(`cadence: could not start Playwright: ${error.message}\n`);
      done(1);
    });
    child.on("exit", (code, signal) => {
      if (signal) done(1);
      else done(code ?? 1);
    });
  });
}

function loadReport(path: string): Record<string, unknown> {
  if (!existsSync(path)) {
    throw new Error(`No Cadence report at ${path}. Run \`cadence run\` first.`);
  }
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function explainCommand(args: string[], io: CliIo): number {
  const asJson = args.includes("--json");
  const explicit = args.find((arg) => !arg.startsWith("-"));
  const path = resolve(explicit ?? process.env.CADENCE_REPORT_PATH ?? ".cadence/last-run.json");
  const report = loadReport(path) as {
    counts?: Record<string, number>;
    wallMs?: number;
    workerMs?: number;
    parallelism?: number;
    failures?: Array<Record<string, unknown>>;
    flaky?: Array<Record<string, unknown>>;
    slowest?: Array<Record<string, unknown>>;
  };
  if (asJson) {
    io.stdout(
      `${JSON.stringify(
        {
          report: path,
          counts: report.counts,
          wallMs: report.wallMs,
          failures: report.failures,
          flaky: report.flaky,
          slowest: report.slowest,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  const counts = report.counts ?? {};
  io.stdout(
    `cadence report ${path}\n  ${counts.passed ?? 0} passed, ${counts.failed ?? 0} failed, ${counts.flaky ?? 0} flaky, ${counts.skipped ?? 0} skipped in ${((report.wallMs ?? 0) / 1000).toFixed(1)}s\n`,
  );
  const failures = report.failures ?? [];
  if (!failures.length) {
    io.stdout("No failures.\n");
    return 0;
  }
  io.stdout(`\n${failures.length} failure(s):\n`);
  for (const failure of failures) {
    const title = String(failure.title ?? "");
    const file = String(failure.file ?? "");
    const line = Number(failure.line ?? 0);
    io.stdout(`\n✗ ${title}\n  ${file}:${line}\n`);
    const errors = (failure.errors as string[] | undefined) ?? [];
    for (const error of errors.slice(0, 2)) {
      io.stdout(`  ${error.split("\n").slice(0, 10).join("\n  ")}\n`);
    }
    if (failure.url) io.stdout(`  URL: ${String(failure.url)}\n`);
    if (failure.reproduce) io.stdout(`  Repro: ${String(failure.reproduce)}\n`);
  }
  return 1;
}

function doctorCommand(args: string[], io: CliIo): number {
  const asJson = args.includes("--json");
  const cwd = process.cwd();
  const packageJson = join(cwd, "package.json");
  let hasPlaywright = false;
  let hasCadence = false;
  if (existsSync(packageJson)) {
    try {
      const manifest = JSON.parse(readFileSync(packageJson, "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const all = { ...manifest.dependencies, ...manifest.devDependencies };
      hasPlaywright = Boolean(all["@playwright/test"]);
      hasCadence = Boolean(all["@infrasynth/cadence"] || all["cadence"]);
    } catch {
      // ignore malformed manifest
    }
  }
  const configCandidates = ["cadence.config.ts", "playwright.config.ts", "cadence.config.js", "playwright.config.js"];
  const config = configCandidates.find((candidate) => existsSync(join(cwd, candidate))) ?? null;
  const facts = {
    cadence: VERSION,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    playwright: playwrightVersion(),
    project: { name: existsSync(packageJson) ? JSON.parse(readFileSync(packageJson, "utf8")).name ?? null : null, hasPlaywright, hasCadence },
    config,
    report: process.env.CADENCE_REPORT_PATH ?? ".cadence/last-run.json",
    hints: [
      "Add `import { test, expect } from \"@infrasynth/cadence\"` to specs.",
      "Expose window.__cadence { reset, open, reload, ready } in the e2e build for soft navigation.",
      "Without the bridge Cadence still runs, isolating each test in a fresh page.",
    ],
  };
  if (asJson) {
    io.stdout(`${JSON.stringify(facts, null, 2)}\n`);
    return 0;
  }
  io.stdout(`cadence ${VERSION} · node ${facts.node} · playwright ${facts.playwright}\n`);
  io.stdout(`project: ${facts.project.name ?? "(no package.json)"} · config: ${config ?? "(none found)"}\n`);
  io.stdout(`bridge: exposes window.__cadence { reset, open, reload, ready } in VITE_E2E builds\n`);
  return 0;
}

function usage(io: CliIo): void {
  io.stdout(
    `cadence ${VERSION} — fast browser tests for agents

Usage:
  cadence run [playwright args...] [--report <path>]   Run the suite through Playwright's runner
  cadence explain [report.json] [--json]               Summarise the last run's failures
  cadence doctor [--json]                              Check the local setup
  cadence version

The runtime is opt-in per spec: import { test, expect } from "@infrasynth/cadence".
`,
  );
}

async function main(): Promise<number> {
  const io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
  const [command = "help", ...args] = process.argv.slice(2);
  switch (command) {
    case "run":
      return runCommand(args, io);
    case "explain":
      return explainCommand(args, io);
    case "doctor":
      return doctorCommand(args, io);
    case "version":
    case "--version":
    case "-v":
      io.stdout(`${VERSION}\n`);
      return 0;
    case "help":
    case "--help":
    case "-h":
      usage(io);
      return 0;
    default:
      io.stderr(`cadence: unknown command ${JSON.stringify(command)}\n\n`);
      usage(io);
      return 2;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`cadence: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });

export { HERE };
