from __future__ import annotations

import asyncio
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from spool import Backoff, Client, Context, NonRetryableError, Worker, Workflow, workflow

from .conftest import API_KEY, Engine


def queue() -> str:
    return f"q-{uuid.uuid4()}"


def make_worker(engine: Engine, flows: list[Workflow], queue_name: str, **options: Any) -> Worker:
    worker = Worker(
        url=engine.url,
        api_key=API_KEY,
        workflows=flows,
        queue=queue_name,
        backoff=Backoff(base_ms=10, cap_ms=100),
        **options,
    )
    return worker


async def until(check: Callable[[], Awaitable[bool]], what: str, within: float = 15) -> None:
    deadline = asyncio.get_running_loop().time() + within
    while not await check():
        if asyncio.get_running_loop().time() > deadline:
            pytest.fail(f"timed out waiting for {what}")
        await asyncio.sleep(0.05)


async def finished(client: Client, run_id: str, status: str = "succeeded") -> dict[str, Any]:
    async def done() -> bool:
        return bool((await client.get_run(run_id))["status"] == status)

    await until(done, f"run {run_id} to be {status}")
    return await client.get_run(run_id)


async def test_runs_each_step_once_and_records_its_output(engine: Engine, client: Client) -> None:
    calls: list[str] = []

    @workflow("greet")
    async def greet(ctx: Context, input: dict[str, Any]) -> str:
        def hello() -> str:
            calls.append("hello")
            return f"Hello, {input['name']}"

        async def count() -> dict[str, Any]:
            calls.append("count")
            return {"n": 1, "items": (1, 2.5)}

        text = await ctx.step("hello", hello)
        stats = await ctx.step("count", count)
        return f"{text} ({stats['n']})"

    name = queue()
    async with make_worker(engine, [greet], name):
        run = await client.trigger("greet", {"name": "Ada"}, tenant_id="t", queue=name)
        detail = await finished(client, run.run_id)

    assert calls == ["hello", "count"]
    assert detail["output"] == "Hello, Ada (1)"
    # Whole numbers come back as int; tuples are stored as lists.
    assert [s["output"] for s in detail["steps"]] == ["Hello, Ada", {"n": 1, "items": [1, 2.5]}]


async def test_retries_a_failed_step_with_the_same_idempotency_key(
    engine: Engine, client: Client
) -> None:
    keys: list[str] = []

    @workflow("flaky")
    async def flaky(ctx: Context, _: object) -> int:
        def charge() -> int:
            keys.append(ctx.idempotency_key)
            if len(keys) < 3:
                raise ConnectionError("provider timed out")
            return 42

        return await ctx.step("charge", charge, max_attempts=5)

    name = queue()
    async with make_worker(engine, [flaky], name):
        run = await client.trigger("flaky", None, tenant_id="t", queue=name)
        detail = await finished(client, run.run_id)

    assert detail["output"] == 42
    assert keys == [f"{run.run_id}:0"] * 3
    assert [a["error"]["type"] for a in detail["attempts"]] == ["ConnectionError"] * 2


async def test_fails_the_run_at_once_on_a_non_retryable_error(
    engine: Engine, client: Client
) -> None:
    tries = 0

    @workflow("invalid")
    async def invalid(ctx: Context, _: object) -> None:
        def validate() -> None:
            nonlocal tries
            tries += 1
            raise NonRetryableError("the card number is invalid")

        await ctx.step("validate", validate)

    name = queue()
    async with make_worker(engine, [invalid], name):
        run = await client.trigger("invalid", None, tenant_id="t", queue=name)
        detail = await finished(client, run.run_id, "failed")

    assert tries == 1
    assert detail["error"]["reason"] == "non_retryable"
    assert detail["error"]["error"]["message"] == "the card number is invalid"


async def test_stops_a_cancelled_run_before_its_next_step(engine: Engine, client: Client) -> None:
    started = asyncio.Event()
    reached_next = False

    @workflow("long")
    async def long(ctx: Context, _: object) -> None:
        nonlocal reached_next

        async def wait() -> int:
            started.set()
            # Work that gives up when the run stops, as a well-behaved step should.
            await ctx.stopped.wait()
            return 1

        await ctx.step("wait", wait)
        reached_next = True
        await ctx.step("after", lambda: 2)

    name = queue()
    async with make_worker(engine, [long], name) as worker:
        run = await client.trigger("long", None, tenant_id="t", queue=name)
        await asyncio.wait_for(started.wait(), 15)
        assert await client.cancel(run.run_id)
        await until(lambda: _no_runs(worker), "the worker to drop the run")

    detail = await client.get_run(run.run_id)
    assert detail["status"] == "cancelled"
    assert detail["steps"] == []
    assert not reached_next


async def _no_runs(worker: Worker) -> bool:
    return worker.active_runs == 0


async def test_charges_an_error_outside_any_step_to_the_next_step(
    engine: Engine, client: Client
) -> None:
    @workflow("broken")
    async def broken(ctx: Context, _: object) -> None:
        await ctx.step("first", lambda: 1)
        raise NonRetryableError("bad configuration")

    name = queue()
    async with make_worker(engine, [broken], name):
        run = await client.trigger("broken", None, tenant_id="t", queue=name)
        detail = await finished(client, run.run_id, "failed")

    assert detail["error"]["step"] == {"seq": 1, "name": "(outside a step)"}


async def test_refuses_outputs_that_are_not_json(engine: Engine, client: Client) -> None:
    @workflow("unstorable")
    async def unstorable(ctx: Context, _: object) -> None:
        await ctx.step("set", lambda: {1, 2}, max_attempts=1)

    name = queue()
    async with make_worker(engine, [unstorable], name):
        run = await client.trigger("unstorable", None, tenant_id="t", queue=name)
        detail = await finished(client, run.run_id, "failed")

    assert detail["attempts"][0]["error"]["type"] == "TypeError"


async def test_lets_running_runs_finish_when_stopped(engine: Engine, client: Client) -> None:
    started = asyncio.Event()
    release = asyncio.Event()

    @workflow("drain")
    async def drain(ctx: Context, _: object) -> str:
        async def work() -> str:
            started.set()
            await release.wait()
            return "done"

        return await ctx.step("work", work)

    name = queue()
    worker = make_worker(engine, [drain], name)
    worker.start()
    run = await client.trigger("drain", None, tenant_id="t", queue=name)
    await asyncio.wait_for(started.wait(), 15)
    stopping = asyncio.create_task(worker.stop())
    await asyncio.sleep(0.2)
    assert not stopping.done()
    release.set()
    await stopping

    assert (await client.get_run(run.run_id))["status"] == "succeeded"


def test_refuses_bad_settings() -> None:
    @workflow("w")
    async def w(ctx: Context, _: object) -> None:
        return None

    with pytest.raises(ValueError, match="at least one workflow"):
        Worker(url="http://x", api_key="k", workflows=[])
    with pytest.raises(ValueError, match="unique"):
        Worker(url="http://x", api_key="k", workflows=[w, w])
    with pytest.raises(ValueError, match="concurrency"):
        Worker(url="http://x", api_key="k", workflows=[w], concurrency=0)
