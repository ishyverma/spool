"""Sleeps, event waits, rate limits and model calls, against the real engine."""

from __future__ import annotations

import asyncio
import json
import time
import uuid
from datetime import timedelta
from typing import Any
from urllib.parse import urlsplit

import pytest

from spool import Client, Context, LlmCall, LlmStream, workflow
from spool.context import to_milliseconds

from .conftest import API_KEY, Engine
from .test_worker import finished, make_worker, until


def queue() -> str:
    return f"q-{uuid.uuid4()}"


async def test_a_sleeping_run_frees_its_worker_and_resumes(engine: Engine, client: Client) -> None:
    events: list[str] = []

    @workflow("nap")
    async def nap(ctx: Context, input: dict[str, Any]) -> str:
        await ctx.step("before", lambda: events.append(f"before {input['name']}"))
        await ctx.sleep(1)

        def after() -> str:
            events.append(f"after {input['name']}")
            return "rested"

        return await ctx.step("after", after)

    name = queue()
    # One slot: the second run can only start while the first sleeps if sleeping frees it.
    async with make_worker(engine, [nap], name, concurrency=1):
        sleeper = await client.trigger("nap", {"name": "sleeper"}, tenant_id="t", queue=name)

        async def asleep() -> bool:
            return bool((await client.get_run(sleeper.run_id))["status"] == "sleeping")

        await until(asleep, "the first run to sleep")
        quick = await client.trigger("nap", {"name": "quick"}, tenant_id="t", queue=name)
        detail = await finished(client, sleeper.run_id)
        await finished(client, quick.run_id)

    assert detail["output"] == "rested"
    assert [s["name"] for s in detail["steps"]] == ["before", "(sleep)", "after"]
    # Each step ran once, though each run ran from the top again after its sleep; and the
    # second run started while the first was asleep.
    assert sorted(events) == ["after quick", "after sleeper", "before quick", "before sleeper"]
    assert events.index("before quick") < events.index("after sleeper")


async def test_an_event_resumes_a_waiting_run_with_its_payload(
    engine: Engine, client: Client
) -> None:
    tenant = f"t-{uuid.uuid4()}"

    @workflow("approval")
    async def approval(ctx: Context, input: dict[str, Any]) -> Any:
        decision = await ctx.wait_for_event(
            "approved", {"order": input["order"]}, timeout=timedelta(hours=1)
        )
        expired = await ctx.wait_for_event("never", {}, timeout="1s")
        return {"decision": decision, "expired": expired}

    name = queue()
    async with make_worker(engine, [approval], name):
        run = await client.trigger("approval", {"order": 7}, tenant_id=tenant, queue=name)

        async def waiting() -> bool:
            return bool((await client.get_run(run.run_id))["status"] == "waiting")

        await until(waiting, "the run to wait")
        assert await client.send_event("approved", {"order": 7, "by": "ada"}, tenant_id=tenant) == 1
        detail = await finished(client, run.run_id)

    assert detail["output"] == {"decision": {"order": 7, "by": "ada"}, "expired": None}


async def test_a_rate_limit_parks_runs_instead_of_holding_workers(
    engine: Engine, client: Client
) -> None:
    key = f"provider-{uuid.uuid4()}"
    await client.set_rate_limit(key, capacity=1, refill_per_second=2)
    calls: list[float] = []

    @workflow("limited")
    async def limited(ctx: Context, _: object) -> None:
        await ctx.step("call", lambda: calls.append(time.monotonic()), rate_limit=key)

    name = queue()
    async with make_worker(engine, [limited], name):
        runs = [await client.trigger("limited", None, tenant_id="t", queue=name) for _ in range(3)]
        for run in runs:
            detail = await finished(client, run.run_id)
            assert [s["name"] for s in detail["steps"]] == [f"(rate:{key})", "call"]

    # One token at once, two a second: three calls take about a second.
    assert len(calls) == 3
    assert calls[-1] - calls[0] >= 0.8
    assert await client.delete_rate_limit(key)


async def test_records_a_model_call_and_streams_its_text_live(
    engine: Engine, client: Client
) -> None:
    watching = asyncio.Event()
    words = ["Durable ", "runs ", "for ", "agents."]

    @workflow("writer")
    async def writer(ctx: Context, _: object) -> Any:
        async def call(stream: LlmStream) -> LlmCall:
            # Produce text until someone watches, then the answer, word by word.
            while not watching.is_set():
                stream.token("…")
                await asyncio.sleep(0.05)
            for word in words:
                stream.token(word)
                await asyncio.sleep(0.15)
            return LlmCall(output="".join(words), model="m", input_tokens=3, output_tokens=4)

        return await ctx.llm("draft", call)

    name = queue()
    async with make_worker(engine, [writer], name):
        run = await client.trigger("writer", None, tenant_id="t", queue=name)
        text = await follow_tokens(engine.url, run.run_id, watching)
        detail = await finished(client, run.run_id)

    assert detail["output"] == "".join(words)
    assert detail["steps"][0]["kind"] == "llm"
    assert text.replace("…", "") == "".join(words)


async def follow_tokens(url: str, run_id: str, watching: asyncio.Event) -> str:
    """Reads the run's event stream (SSE) until it ends; returns the text of its tokens."""
    address = urlsplit(url)
    reader, writer = await asyncio.open_connection(address.hostname, address.port)
    writer.write(
        f"GET /v1/runs/{run_id}/events HTTP/1.1\r\nHost: {address.netloc}\r\n"
        f"Authorization: Bearer {API_KEY}\r\nConnection: close\r\n\r\n".encode()
    )
    await writer.drain()
    text = ""
    event = ""
    try:
        async with asyncio.timeout(30):
            while line := (await reader.readline()).decode():
                if line.startswith("event: "):
                    event = line.removeprefix("event: ").strip()
                elif line.startswith("data: ") and event == "token":
                    watching.set()
                    text += json.loads(line.removeprefix("data: "))["text"]
                elif line.startswith("data: ") and event == "end":
                    break
    finally:
        writer.close()
    return text


@pytest.mark.parametrize(
    ("duration", "ms"),
    [
        (1.5, 1500),
        (timedelta(minutes=2), 120_000),
        ("30s", 30_000),
        ("1.5h", 5_400_000),
        ("7d", 604_800_000),
    ],
)
def test_reads_durations(duration: float | timedelta | str, ms: int) -> None:
    assert to_milliseconds(duration) == ms


@pytest.mark.parametrize("duration", ["soon", "5 minutes", -1, "400d"])
def test_refuses_what_is_not_a_duration(duration: float | str) -> None:
    with pytest.raises(ValueError, match="duration"):
        to_milliseconds(duration)
