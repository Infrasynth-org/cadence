#!/usr/bin/env python3
"""Coverage-context test impact analysis.

A full run records which tests execute each source function using coverage.py's
dynamic contexts. A subsequent pull request maps its changed hunks to the
functions that contain them (via the HEAD AST) and selects the tests that
executed those functions on the base commit. The map is conservative: a
changed function with no recorded test, a module/class-level change, a schema
or settings edit, a stale map, or too many selected tests all fall back to the
full suite.

The coverage map must be built with coverage.py's default core. Under
``COVERAGE_CORE=sysmon`` most tests lose their dynamic context, so the map
silently under-selects; the map carries a version so such a map is rejected.

This file is dependency-free (stdlib + the coverage package that wrote the
data). It is generic: source roots and the test directory are arguments.
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import subprocess
import sys
import tomllib
from pathlib import Path

MAP_VERSION = 2
HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def functions_by_line(source: str) -> list[tuple[int, int, str]]:
    """(start, end, qualname) for every function/method in a Python file."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return []
    ranges: list[tuple[int, int, str]] = []

    def visit(node: ast.AST, prefix: list[str]) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                qual = ".".join([*prefix, child.name])
                if isinstance(child, ast.ClassDef):
                    visit(child, [*prefix, child.name])
                else:
                    end = getattr(child, "end_lineno", child.lineno) or child.lineno
                    ranges.append((child.lineno, end, qual))
                    visit(child, [*prefix, child.name])
            else:
                visit(child, prefix)

    visit(tree, [])
    return ranges


def enclosing_function(ranges: list[tuple[int, int, str]], line: int) -> str | None:
    best: tuple[int, str] | None = None
    for start, end, qual in ranges:
        if start <= line <= end and (best is None or start > best[0]):
            best = (start, qual)
    return best[1] if best else None


def discover_sources(root: Path) -> list[str]:
    """Top-level Python packages under ``root`` (excluding tests/config/venv)."""
    ignored = {"tests", "test", "config", "migrations", "venv", ".venv", "__pycache__"}
    found = []
    if not root.is_dir():
        return found
    for child in sorted(root.iterdir()):
        if child.is_dir() and child.name not in ignored and (child / "__init__.py").is_file():
            found.append(child.name)
    return found


def parse_diff(diff_text: str) -> dict[str, list[tuple[int, int, int, int]]]:
    """file -> [(old_start, old_count, new_start, new_count), ...]."""
    files: dict[str, list[tuple[int, int, int, int]]] = {}
    current: str | None = None
    old_left = new_left = 0
    for line in diff_text.splitlines():
        if old_left > 0 or new_left > 0:
            if line.startswith("-") and old_left > 0:
                old_left -= 1
            elif line.startswith("+") and new_left > 0:
                new_left -= 1
            elif line.startswith(" "):
                old_left = max(0, old_left - 1)
                new_left = max(0, new_left - 1)
            continue
        if line.startswith("+++ b/"):
            current = line[6:]
            files.setdefault(current, [])
            continue
        if line.startswith("@@") and current is not None:
            match = HUNK.match(line)
            if match:
                old_start, old_count, new_start, new_count = (
                    int(match.group(1)),
                    int(match.group(2) or "1"),
                    int(match.group(3)),
                    int(match.group(4) or "1"),
                )
                files[current].append((old_start, old_count, new_start, new_count))
                old_left, new_left = old_count, new_count
    return files


def git(root: Path, *argv: str) -> str:
    return subprocess.run(
        ["git", *argv],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    ).stdout


def build(args: argparse.Namespace) -> int:
    try:
        import coverage  # type: ignore[import-not-found]
    except Exception as exc:  # pragma: no cover
        print(f"cadence-impact: coverage is unavailable: {exc}", file=sys.stderr)
        return 1
    root = Path(args.root).resolve()
    sources = args.source or discover_sources(root)
    if not sources:
        print("cadence-impact: no --source roots given and none discovered", file=sys.stderr)
        return 1
    cov = coverage.Coverage(data_file=str(Path(args.coverage).resolve()))
    cov.load()
    data = cov.get_data()
    tests_prefix = args.tests.rstrip("/") + "/"

    test_names: set[str] = set()
    line_tests: dict[str, dict[int, set[str]]] = {}
    for measured in data.measured_files():
        try:
            rel = os.path.relpath(measured, root)
        except ValueError:
            continue
        normalized = rel.replace(os.sep, "/")
        if normalized.startswith("..") or not any(normalized.startswith(f"{source}/") for source in sources):
            continue
        contexts = data.contexts_by_lineno(measured)
        per_line: dict[int, set[str]] = {}
        for lineno, names in contexts.items():
            tests = {name.rsplit("|", 1)[0] for name in names if name.startswith(tests_prefix)}
            if tests:
                per_line[lineno] = tests
                test_names.update(tests)
        if per_line:
            line_tests[normalized] = per_line

    tests = sorted(test_names)
    index = {name: position for position, name in enumerate(tests)}
    files: dict[str, dict[str, list[int]]] = {}
    for rel, per_line in sorted(line_tests.items()):
        source_path = root / rel
        try:
            source = source_path.read_text(encoding="utf-8")
        except OSError:
            continue
        ranges = functions_by_line(source)
        if not ranges:
            continue
        symbols: dict[str, set[int]] = {}
        for lineno, names in per_line.items():
            qual = enclosing_function(ranges, lineno)
            if qual is None:
                continue
            bucket = symbols.setdefault(qual, set())
            bucket.update(index[name] for name in names)
        if symbols:
            files[rel] = {qual: sorted(ids) for qual, ids in sorted(symbols.items())}

    payload = {"version": MAP_VERSION, "commit": args.commit, "tests": tests, "files": files}
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(f"{out.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, out)
    print(f"cadence-impact: map {len(tests)} tests across {len(files)} files at {args.commit[:12]} -> {out}")
    return 0


def _manifest_without_version(text: str, path: str) -> str | None:
    """Normalize a dependency manifest without its release version field."""
    if path.endswith(".toml"):
        data = tomllib.loads(text)
        data.get("project", {}).pop("version", None)
        return json.dumps(data, sort_keys=True)
    if path.endswith(".json"):
        data = json.loads(text)
        data.pop("version", None)
        return json.dumps(data, sort_keys=True)
    return None


def select(args: argparse.Namespace) -> int:
    def full(reason: str) -> int:
        print(json.dumps({"mode": "full", "reason": reason}))
        return 0

    root = Path(args.root).resolve()
    repo = root.parent
    sources = args.source or discover_sources(root)
    tests_dir = args.tests.rstrip("/")
    map_path = Path(args.map)
    if not map_path.is_file():
        return full("no impact map yet")
    try:
        payload = json.loads(map_path.read_text(encoding="utf-8"))
    except Exception:
        return full("unreadable impact map")
    if payload.get("version") != MAP_VERSION:
        return full("unsupported impact map")
    map_commit = payload.get("commit", "")
    if map_commit != args.base:
        try:
            git(repo, "merge-base", "--is-ancestor", map_commit, args.base)
        except subprocess.CalledProcessError:
            return full("impact map is not an ancestor of the base commit")
        ignore_version = set(args.ignore_version_file or [])
        moved: list[str] = []
        for path in git(repo, "diff", "--name-only", map_commit, args.base, "--", root.name).splitlines():
            if not path:
                continue
            prefix = f"{root.name}/"
            rel = path[len(prefix):] if path.startswith(prefix) else path
            if rel in ignore_version:
                try:
                    old = _manifest_without_version(git(repo, "show", f"{map_commit}:{path}"), rel)
                    new = _manifest_without_version(git(repo, "show", f"{args.base}:{path}"), rel)
                except Exception:
                    moved.append(rel)
                    continue
                if old is not None and old == new:
                    continue
            moved.append(rel)
        if moved:
            return full("backend changed since the impact map was built")

    diff_text = git(repo, "diff", "--unified=0", args.base, "HEAD", "--", root.name)
    hunks = {
        path[len(root.name) + 1:]: value
        for path, value in parse_diff(diff_text).items()
        if path.startswith(f"{root.name}/")
    }
    changed = git(repo, "diff", "--name-only", args.base, "HEAD", "--", root.name).splitlines()
    changed = [path[len(root.name) + 1:] for path in changed if path.startswith(f"{root.name}/")]
    if not changed:
        return full("no backend change")

    always_full = [
        re.compile(rf"^{re.escape(source)}/models\.py$") for source in sources
    ] + [
        re.compile(rf"^{re.escape(source)}/migrations/") for source in sources
    ] + [
        re.compile(r"^config/"),
        re.compile(r"^(pyproject\.toml|manage\.py)$"),
    ] + [re.compile(pattern) for pattern in (args.always_full or [])]

    targets: set[str] = set()
    files = payload.get("files", {})
    tests = payload.get("tests", [])
    for rel in changed:
        if rel.startswith(f"{tests_dir}/"):
            name = Path(rel).name
            if name.startswith("test_") and rel.endswith(".py"):
                targets.add(rel)
                continue
            return full(f"{rel} is a test helper")
        if any(pattern.search(rel) for pattern in always_full):
            return full(f"{rel} is shared/global")
        if not rel.endswith(".py") or not any(rel.startswith(f"{source}/") for source in sources):
            return full(f"{rel} is not a mapped source file")
        rel_hunks = hunks.get(rel, [])
        if not rel_hunks:
            return full(f"no diff hunks for {rel}")
        file_entry = files.get(rel)
        if not file_entry:
            return full(f"{rel} has no coverage mapping")
        source_path = root / rel
        try:
            source = source_path.read_text(encoding="utf-8")
        except OSError:
            return full(f"cannot read {rel}")
        ranges = functions_by_line(source)
        for _old_start, _old_count, new_start, new_count in rel_hunks:
            quals: set[str] = set()
            if new_count > 0:
                for line in range(new_start, new_start + new_count):
                    qual = enclosing_function(ranges, line)
                    if qual is None:
                        return full(f"{rel}: change outside a function (line {line})")
                    quals.add(qual)
            else:
                last_line = source.count("\n") + (0 if source.endswith("\n") else 1)
                neighbours = [line for line in (new_start, new_start + 1) if 1 <= line <= last_line]
                neighbour_quals = {enclosing_function(ranges, line) for line in neighbours}
                if len(neighbours) < 2 or None in neighbour_quals or len(neighbour_quals) != 1:
                    return full(f"{rel}: deletion outside a function (line {new_start})")
                quals.update(neighbour_quals)
            for qual in quals:
                ids = file_entry.get(qual)
                if not ids:
                    return full(f"{rel}: no tests executed {qual}")
                targets.update(tests[i] for i in ids)

    if not targets:
        return full("no tests matched the changed functions")
    for baseline in args.baseline or []:
        if (root / baseline).is_file():
            targets.add(baseline)
    total = len(tests)
    limit = max(args.max_selected, int(total * args.max_fraction)) if total else args.max_selected
    if total and len(targets) > limit:
        return full(f"{len(targets)}/{total} tests matched; running the full suite is cheaper")
    print(json.dumps({"mode": "selected", "targets": sorted(targets), "total": total}))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    build_parser = sub.add_parser("build")
    build_parser.add_argument("--coverage", required=True)
    build_parser.add_argument("--root", required=True)
    build_parser.add_argument("--commit", required=True)
    build_parser.add_argument("--out", required=True)
    build_parser.add_argument("--source", action="append", default=[])
    build_parser.add_argument("--tests", default="tests")
    build_parser.set_defaults(func=build)

    select_parser = sub.add_parser("select")
    select_parser.add_argument("--base", required=True)
    select_parser.add_argument("--map", required=True)
    select_parser.add_argument("--root", required=True)
    select_parser.add_argument("--source", action="append", default=[])
    select_parser.add_argument("--tests", default="tests")
    select_parser.add_argument("--baseline", action="append", default=[])
    select_parser.add_argument("--always-full", action="append", default=[])
    select_parser.add_argument("--ignore-version-file", action="append", default=[])
    select_parser.add_argument("--max-selected", type=int, default=200)
    select_parser.add_argument("--max-fraction", type=float, default=0.5)
    select_parser.set_defaults(func=select)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
