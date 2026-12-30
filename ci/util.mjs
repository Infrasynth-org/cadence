import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function toPosix(value) {
  return String(value).split(sep).join("/");
}

export function matchesRule(file, rule) {
  const path = toPosix(file);
  const target = toPosix(rule);
  return target.endsWith("/") ? path.startsWith(target) : path === target;
}

export function matchesAny(file, rules) {
  return (rules ?? []).some((rule) => matchesRule(file, rule));
}

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function collectFiles(root, entries) {
  const files = [];
  const visit = (path) => {
    let stats;
    try {
      stats = statSync(path);
    } catch {
      return;
    }
    if (stats.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (name === "__pycache__" || name === ".git" || name === "node_modules") continue;
        visit(join(path, name));
      }
    } else if (stats.isFile()) {
      files.push(path);
    }
  };
  for (const entry of entries ?? []) visit(resolve(root, entry));
  return files.sort();
}

export function hashEntries(root, entries) {
  const hash = createHash("sha256");
  for (const file of collectFiles(root, entries)) {
    hash.update(toPosix(relative(root, file)));
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function hashText(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function ensureDir(path) {
  // mkdirSync with recursive is safe to call repeatedly.
  return import("node:fs").then((fs) => fs.mkdirSync(path, { recursive: true }));
}

export function relativeTo(from, to) {
  return toPosix(relative(from, to));
}

export function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function isDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function defaultCache(root, name) {
  return resolve(process.env.CI_CACHE || resolve(root, ".cache", "cadence"));
}

export { existsSync, readFileSync, readdirSync, dirname, join, relative, resolve };
