import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";

/**
 * The default Cadence reporter is built for two audiences at once:
 *
 * - a person reading CI output wants a compact scoreboard and the failures;
 * - an agent wants structured facts: what failed, where, how long, the
 *   expected/actual text, the page URL and a copy-paste repro command.
 *
 * It writes `.cadence/last-run.json` (override with CADENCE_REPORT_PATH) and
 * prints an ASCII summary. Set CADENCE_NDJSON=1 to stream one JSON object per
 * line as tests finish.
 */
interface TestRecord {
  file: string;
  line: number;
  title: string;
  fullTitle: string;
  project: string;
  status: TestResult["status"];
  expectedStatus: string;
  durationMs: number;
  retries: number;
  errors: string[];
  attachments: Array<{ name: string; contentType?: string; path?: string }>;
  url?: string;
}

const GREEN = "\u001b[32m";
const RED = "\u001b[31m";
const YELLOW = "\u001b[33m";
const DIM = "\u001b[2m";
const BOLD = "\u001b[1m";
const RESET = "\u001b[0m";

function color(enabled: boolean, code: string, text: string): string {
  return enabled ? `${code}${text}${RESET}` : text;
}

function seconds(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
}

function errorText(errors: TestResult["errors"]): string[] {
  return errors
    .map((error) => {
      const message = (error.message ?? error.value ?? "").trim();
      if (message) return message;
      return error.stack ? error.stack.split("\n").slice(0, 8).join("\n") : "";
    })
    .filter(Boolean);
}

export default class CadenceReporter implements Reporter {
  private readonly records: TestRecord[] = [];
  private readonly started = Date.now();
  private readonly useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  private readonly ndjson = process.env.CADENCE_NDJSON === "1";
  private config?: FullConfig;

  onBegin(config: FullConfig, suite: Suite): void {
    this.config = config;
    this.emit(`cadence · ${suite.allTests().length} tests · ${config.projects.length} project(s) · ${config.workers} worker(s)`);
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const record: TestRecord = {
      file: test.location.file,
      line: test.location.line,
      title: test.title,
      fullTitle: test.titlePath().filter(Boolean).join(" › "),
      project: test.parent.project()?.name ?? "",
      status: result.status,
      expectedStatus: test.expectedStatus,
      durationMs: result.duration,
      retries: result.retry,
      errors: errorText(result.errors),
      attachments: result.attachments.map((attachment) => ({
        name: attachment.name,
        contentType: attachment.contentType,
        path: attachment.path,
      })),
    };
    const state = result.attachments.find((attachment) => attachment.name === "cadence-page-state");
    if (state?.body) {
      const body = state.body.toString("utf8");
      const match = /^URL: (.+)$/m.exec(body);
      if (match) record.url = match[1];
    }
    this.records.push(record);
    if (this.ndjson) this.emit(JSON.stringify({ type: "test", ...record }));
  }

  onError(error: { message?: string; stack?: string }): void {
    this.emit(color(this.useColor, RED, `cadence error: ${error.message ?? error.stack ?? "unknown"}`));
  }

  onEnd(result: FullResult): void {
    const wallMs = Date.now() - this.started;
    const passed = this.records.filter((record) => record.status === "passed" && record.retries === 0);
    const flaky = this.records.filter((record) => record.status === "passed" && record.retries > 0);
    const failed = this.records.filter((record) => record.status !== "passed" && record.status !== "skipped");
    const skipped = this.records.filter((record) => record.status === "skipped");
    const workerMs = this.records.reduce((sum, record) => sum + record.durationMs, 0);

    const report = {
      schema: "cadence-report-v1",
      startedAt: new Date(this.started).toISOString(),
      wallMs,
      workerMs,
      parallelism: wallMs > 0 ? Number((workerMs / wallMs).toFixed(2)) : 0,
      status: result.status,
      counts: {
        total: this.records.length,
        passed: passed.length,
        failed: failed.length,
        flaky: flaky.length,
        skipped: skipped.length,
      },
      slowest: [...this.records]
        .sort((left, right) => right.durationMs - left.durationMs)
        .slice(0, 10)
        .map((record) => ({ durationMs: record.durationMs, title: record.fullTitle, file: record.file, line: record.line })),
      failures: failed.map((record) => ({
        file: record.file,
        line: record.line,
        title: record.title,
        fullTitle: record.fullTitle,
        durationMs: record.durationMs,
        errors: record.errors,
        url: record.url,
        attachments: record.attachments,
        reproduce: this.reproduce(record),
      })),
      flaky: flaky.map((record) => ({ title: record.fullTitle, file: record.file, line: record.line, retries: record.retries })),
      tests: this.records.map((record) => ({
        file: record.file,
        line: record.line,
        title: record.fullTitle,
        status: record.status,
        durationMs: record.durationMs,
        retries: record.retries,
      })),
    };

    const reportPath = resolve(process.env.CADENCE_REPORT_PATH ?? ".cadence/last-run.json");
    try {
      if (!existsSync(dirname(reportPath))) mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    } catch {
      // A read-only workspace must not fail the test run over a report file.
    }

    const c = (code: string, text: string) => color(this.useColor, code, text);
    const lines: string[] = [];
    lines.push(
      `${c(BOLD, "cadence")} · ${c(GREEN, `${passed.length} passed`)}${failed.length ? ` · ${c(RED, `${failed.length} failed`)}` : ""}${flaky.length ? ` · ${c(YELLOW, `${flaky.length} flaky`)}` : ""}${skipped.length ? ` · ${skipped.length} skipped` : ""} · ${seconds(wallMs)} wall · ${seconds(workerMs)} worker · ${report.parallelism}x parallel`,
    );
    if (failed.length) {
      lines.push("");
      lines.push(c(BOLD, "Failures"));
      for (const record of failed) {
        const where = `${record.file}:${record.line}`;
        const retried = record.retries ? ` (after ${record.retries} retr${record.retries === 1 ? "y" : "ies"})` : "";
        lines.push(`${c(RED, "✗")} ${record.title} ${c(DIM, `${where} · ${seconds(record.durationMs)}${retried}`)}`);
        for (const error of record.errors.slice(0, 2)) {
          const [first, ...rest] = error.split("\n");
          lines.push(`    ${first}`);
          for (const line of rest.slice(0, 6)) lines.push(`    ${line}`);
        }
        if (record.url) lines.push(`    ${c(DIM, `URL: ${record.url}`)}`);
        lines.push(`    ${c(DIM, `Repro: ${this.reproduce(record)}`)}`);
        const evidence = record.attachments.filter((attachment) => attachment.path);
        if (evidence.length) lines.push(`    ${c(DIM, `Evidence: ${evidence.map((attachment) => attachment.path).join(", ")}`)}`);
      }
    }
    if (flaky.length) {
      lines.push("");
      lines.push(c(BOLD, "Flaky (passed on retry)"));
      for (const record of flaky) {
        lines.push(`${c(YELLOW, "↻")} ${record.title} ${c(DIM, `${record.file}:${record.line} · passed on retry ${record.retries}`)}`);
      }
    }
    if (report.slowest.length) {
      lines.push("");
      lines.push(c(BOLD, "Slowest"));
      for (const entry of report.slowest) {
        lines.push(`  ${seconds(entry.durationMs).padStart(6)}  ${entry.title} ${c(DIM, `${entry.file}:${entry.line}`)}`);
      }
    }
    lines.push("");
    lines.push(c(DIM, `Report: ${reportPath}`));
    this.emit(lines.join("\n"));
  }

  private reproduce(record: TestRecord): string {
    const file = this.config?.rootDir ? record.file.replace(`${this.config.rootDir}/`, "") : record.file;
    const title = record.title.replace(/"/g, '\\"');
    return `pnpm exec cadence run ${file} -g "${title}"`;
  }

  private emit(message: string): void {
    process.stdout.write(`${message}\n`);
  }
}
