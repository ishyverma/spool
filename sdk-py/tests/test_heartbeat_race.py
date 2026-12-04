"""A heartbeat that reports a lease lost while the run's completion is in flight: the order
the real engine's replies can arrive in under load, scripted so it happens every time."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator
from typing import Any

import grpc
import pytest

from spool import Context, Worker, workflow
from spool._json import to_value
from spool.v1 import workers_pb2 as pb
from spool.v1 import workers_pb2_grpc as pb_grpc

from .test_worker import until

TASK_ID = 1
ATTEMPT = 1


class ScriptedEngine(pb_grpc.WorkerServiceServicer):  # type: ignore[misc]
    """Acknowledges the step at once, holds the completion's acknowledgement, answers the
    next heartbeat listing the run's lease with "lost", as the real engine does once the
    completion has committed and deleted the task, and only then acknowledges it."""

    async def Connect(
        self, requests: AsyncIterator[pb.ConnectRequest], context: Any
    ) -> AsyncIterator[pb.ConnectResponse]:
        held: int | None = None
        async for request in requests:
            kind = request.WhichOneof("kind")
            if kind == "hello":
                yield pb.ConnectResponse(ready=pb.Ready(lease_ms=30_000, heartbeat_interval_ms=20))
                yield pb.ConnectResponse(
                    task=pb.ClaimedTask(
                        task_id=TASK_ID,
                        run_id="01a2a000-0000-7000-8000-000000000001",
                        tenant_id="t",
                        workflow="w",
                        attempt=ATTEMPT,
                        input=to_value(None),
                    )
                )
            elif kind == "step":
                yield pb.ConnectResponse(
                    ack=pb.Ack(request_id=request.step.request_id, recorded=True)
                )
            elif kind == "completion":
                held = request.completion.request_id
            elif kind == "heartbeat":
                lists_run = any(lease.task_id == TASK_ID for lease in request.heartbeat.leases)
                lost = (
                    [pb.LeaseRef(task_id=TASK_ID, attempt=ATTEMPT)]
                    if held is not None and lists_run
                    else []
                )
                yield pb.ConnectResponse(
                    heartbeat_ack=pb.HeartbeatAck(
                        request_id=request.heartbeat.request_id, lost=lost
                    )
                )
                if lost and held is not None:
                    # Later than the heartbeat's reply, as from a busy engine: the worker
                    # has acted on the reply before the completion's acknowledgement comes.
                    await asyncio.sleep(0.2)
                    yield pb.ConnectResponse(ack=pb.Ack(request_id=held, recorded=True))
                    held = None


async def test_leaves_the_run_to_its_completions_reply(caplog: pytest.LogCaptureFixture) -> None:
    server = grpc.aio.server()
    pb_grpc.add_WorkerServiceServicer_to_server(ScriptedEngine(), server)
    port = server.add_insecure_port("127.0.0.1:0")
    await server.start()

    @workflow("w")
    async def only(ctx: Context, _: object) -> int:
        return await ctx.step("only", lambda: 1)

    caplog.set_level(logging.INFO, logger="spool")
    try:
        async with Worker(url=f"http://127.0.0.1:{port}", api_key="k", workflows=[only]):

            async def ended() -> bool:
                return any(
                    "completed" in r.getMessage()
                    or "stopped" in r.getMessage()
                    or r.levelno > logging.INFO
                    for r in caplog.records
                )

            await until(ended, "the run to end")
    finally:
        await server.stop(grace=None)

    messages = [r.getMessage() for r in caplog.records if r.name == "spool"]
    assert [r.getMessage() for r in caplog.records if r.levelno > logging.INFO] == []
    assert any(m.endswith("completed") for m in messages), messages
    assert not any("stopped" in m for m in messages), messages
