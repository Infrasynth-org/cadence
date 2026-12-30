"""Reusable SQLite test-schema cache for pytest-django.

Usage: set ``CADENCE_TEST_DB_DIR`` to a per-schema directory, load this module
with ``-p cadence_pytest_db``, and keep pytest-django's ``--reuse-db`` flag.

On the first run pytest-django migrates a fresh SQLite test database; this
plugin snapshots it immediately after ``django_db_setup``. Later runs copy that
pristine template to each xdist worker's database file, so they skip migrations
and start from the migration-seeded state every time (transactional tests can
drain seed rows, which is why the template is taken before any test runs).

Nothing changes for local runs without ``CADENCE_TEST_DB_DIR``; the plugin is
inert and the app's normal test database settings apply.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

import pytest


def _cache_dir() -> Path | None:
    value = os.environ.get("CADENCE_TEST_DB_DIR")
    return Path(value) if value else None


def _template(directory: Path) -> Path:
    return directory / "schema-template.sqlite3"


def _worker_path(directory: Path) -> Path:
    # pytest-django appends _gwN to a file database name under xdist.
    worker = os.environ.get("PYTEST_XDIST_WORKER")
    base = directory / "cadence.sqlite3"
    return Path(f"{base}_{worker}") if worker else base


def _copy_template(directory: Path) -> None:
    template = _template(directory)
    if not template.is_file():
        return
    target = _worker_path(directory)
    tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    shutil.copyfile(template, tmp)
    os.replace(tmp, target)


@pytest.hookimpl(trylast=True)
def pytest_configure(config) -> None:
    directory = _cache_dir()
    if directory is None:
        return
    directory.mkdir(parents=True, exist_ok=True)
    _copy_template(directory)
    try:
        from django.conf import settings

        databases = getattr(settings, "DATABASES", None)
        if not isinstance(databases, dict) or "default" not in databases:
            return
        database = databases["default"]
        if not str(database.get("ENGINE", "")).endswith("sqlite3"):
            return
        test = database.get("TEST")
        if not isinstance(test, dict):
            test = {}
            database["TEST"] = test
        test["NAME"] = str(directory / "cadence.sqlite3")
    except Exception:
        # Settings may not be configured yet during collection; the plugin
        # simply behaves as inert if it cannot patch the database.
        return


@pytest.fixture(scope="session", autouse=True)
def _cadence_schema_template(django_db_setup):
    directory = _cache_dir()
    if directory is None:
        return
    template = _template(directory)
    if template.exists():
        return
    from django.db import connection

    engine = str(connection.settings_dict.get("ENGINE", ""))
    if not engine.endswith("sqlite3"):
        return
    name = str(connection.settings_dict.get("NAME", ""))
    if not name or name == ":memory:" or not Path(name).is_file():
        return
    tmp = template.with_name(f"schema-template.{os.getpid()}.tmp")
    shutil.copyfile(name, tmp)
    os.replace(tmp, template)
