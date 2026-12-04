"""The guarantees under failure: a killed worker's run resumes elsewhere from its last
recorded step, and a dropped connection costs a run nothing."""

from __future__ import annotations

import asyncio
import contextlib
import os
import signal
import sys
import uuid
from pathlib import Path

from spool import Backoff, Client, Context, Worker, workflow

from .conftest import API_KEY, Engine
from .test_worker import finished, until


async def test_a_run_survives_kill_9_of_its_worker(
    engine: Engine, client: Client, tmp_path: Path
) -> None:
    ledger = tmp_path / "ledger.txt"
    queue = f"q-{uuid.uuid4()}"
    env = {
        **os.environ,
        "SPOOL_URL": engine.url,
        "SPOOL_API_KEY": API_KEY,
        "SPOOL_QUEUE": queue,
        "SPOOL_LEDGER": str(ledger),
    }
    script = Path(__file__).with_name("ledger_worker.py")
    doomed = await asyncio.create_subprocess_exec(
        sys.executable, str(script), env={**env, "SPOOL_BLOCK_AT": "2"}
    )
    run = await client.trigger("ledger", {"steps": 4}, tenant_id="t", queue=queue)

    async def blocked_in_step_2() -> bool:
        return ledger.exists() and any(
            line.startswith("2 ") for line in ledger.read_text().splitlines()
        )

    await until(blocked_in_step_2, "the worker to reach step 2")
    doomed.send_signal(signal.SIGKILL)
    await doomed.wait()
    survivor = await asyncio.create_subprocess_exec(sys.executable, str(script), env=env)
    try:
        detail = await finished(client, run.run_id)
    finally:
        survivor.terminate()
        await survivor.wait()

    lines = ledger.read_text().splitlines()
    # Steps 0 and 1 were recorded before the kill and never ran again; step 2 ran on both
    # workers with the same idempotency key, so an API keyed by it applies it once.
    assert lines == [
        f"0 {run.run_id}:0",
        f"1 {run.run_id}:1",
        f"2 {run.run_id}:2",
        f"2 {run.run_id}:2",
        f"3 {run.run_id}:3",
    ]
    assert detail["output"] == 0 + 1 + 2 + 3


class Proxy:
    """A TCP proxy to the engine whose connections the test can cut."""

    def __init__(self, target: str) -> None:
        host, port = target.rsplit(":", 1)
        self._target = (host, int(port))
        self._writers: set[asyncio.StreamWriter] = set()
        self._server: asyncio.Server | None = None

    async def start(self) -> str:
        self._server = await asyncio.start_server(self._accept, "127.0.0.1", 0)
        port = self._server.sockets[0].getsockname()[1]
        return f"http://127.0.0.1:{port}"

    async def _accept(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        upstream_reader, upstream_writer = await asyncio.open_connection(*self._target)
        self._writers.update({writer, upstream_writer})

        async def pipe(source: asyncio.StreamReader, sink: asyncio.StreamWriter) -> None:
            with contextlib.suppress(ConnectionError):
                while data := await source.read(65536):
                    sink.write(data)
                    await sink.drain()
            sink.close()

        await asyncio.gather(pipe(reader, upstream_writer), pipe(upstream_reader, writer))

    def cut(self) -> None:
        for writer in self._writers:
            writer.transport.abort()
        self._writers.clear()

    async def close(self) -> None:
        self.cut()
        if self._server is not None:
            self._server.close()


async def test_a_dropped_connection_costs_a_run_nothing(engine: Engine, client: Client) -> None:
    proxy = Proxy(engine.url.removeprefix("http://"))
    url = await proxy.start()
    gate = asyncio.Event()
    calls: list[str] = []

    @workflow("resilient")
    async def resilient(ctx: Context, _: object) -> str:
        async def before() -> str:
            calls.append("before")
            return "a"

        async def across() -> str:
            calls.append("across")
            # The connection is cut while this step runs; its report waits for a new one.
            await gate.wait()
            return "b"

        return await ctx.step("before", before) + await ctx.step("across", across)

    queue = f"q-{uuid.uuid4()}"
    worker = Worker(
        url=url,
        api_key=API_KEY,
        workflows=[resilient],
        queue=queue,
        backoff=Backoff(base_ms=10, cap_ms=100),
    )
    try:
        async with worker:
            run = await client.trigger("resilient", None, tenant_id="t", queue=queue)

            async def across_started() -> bool:
                return "across" in calls

            await until(across_started, "the second step to start")
            proxy.cut()
            gate.set()
            detail = await finished(client, run.run_id)
    finally:
        await proxy.close()

    assert detail["output"] == "ab"
    assert calls == ["before", "across"]
