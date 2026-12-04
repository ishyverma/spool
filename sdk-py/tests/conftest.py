"""A real engine for the SDK's tests: Postgres 18 in a container, and the built engine
(engine/dist, from `pnpm -r run build`) as a process on a free port."""

from __future__ import annotations

import json
import os
import subprocess
import threading
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass
from pathlib import Path

import pytest
from testcontainers.community.postgres import PostgresContainer

from spool import Client

# Ryuk, which removes the containers of a crashed session, races its own startup on Docker
# Desktop ("port mapping ... not available"). The fixture removes the container whenever
# the session ends normally; set TESTCONTAINERS_RYUK_DISABLED=false to use Ryuk anyway.
os.environ.setdefault("TESTCONTAINERS_RYUK_DISABLED", "true")

ENGINE = Path(__file__).resolve().parents[2] / "engine" / "dist" / "main.js"
API_KEY = "python-sdk-tests-key-0123456789abcdef"


@dataclass(frozen=True)
class Engine:
    url: str
    process: subprocess.Popen[str]


@pytest.fixture(scope="session")
def database_url() -> Iterator[str]:
    with PostgresContainer("postgres:18", driver=None) as postgres:
        yield postgres.get_connection_url()


@pytest.fixture(scope="session")
def engine(database_url: str) -> Iterator[Engine]:
    if not ENGINE.exists():
        pytest.fail(f"{ENGINE} is missing: build the engine first (pnpm -r run build)")
    env = {
        **os.environ,
        "DATABASE_URL": database_url,
        "SPOOL_API_KEY": API_KEY,
        "SPOOL_PORT": "0",
        # Short leases and fast loops, so recovery and retries happen within a test.
        "SPOOL_LEASE_SECONDS": "2",
        "SPOOL_REAPER_INTERVAL_MS": "100",
        "SPOOL_WAKER_INTERVAL_MS": "50",
        "SPOOL_POLL_INTERVAL_MS": "20",
        "SPOOL_RETRY_BASE_MS": "20",
        "SPOOL_RETRY_CAP_MS": "100",
        "SPOOL_LOG_LEVEL": "info",
    }
    process = subprocess.Popen(
        ["node", str(ENGINE)], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
    )
    assert process.stdout is not None
    url: str | None = None
    for line in process.stdout:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("msg") == "listening":
            url = entry["url"]
            break
    if url is None:
        process.kill()
        pytest.fail("the engine exited before it listened")
    # Keep reading its logs, so a full pipe never blocks the engine.
    threading.Thread(target=lambda: [None for _ in process.stdout or []], daemon=True).start()
    yield Engine(url=url, process=process)
    process.terminate()
    process.wait(timeout=30)


@pytest.fixture
async def client(engine: Engine) -> AsyncIterator[Client]:
    async with Client(url=engine.url, api_key=API_KEY) as spool:
        yield spool
