"""Triggering and managing runs: the engine's RunService, over gRPC."""

from __future__ import annotations

from dataclasses import dataclass
from types import TracebackType
from typing import Any
from urllib.parse import urlsplit

import grpc

from ._json import Json, from_value, to_value
from .v1 import runs_pb2 as pb
from .v1 import runs_pb2_grpc as pb_grpc


@dataclass(frozen=True)
class TriggeredRun:
    run_id: str
    #: False when an earlier run with the same idempotency key was returned.
    created: bool


class Client:
    """Starts, inspects, cancels and replays runs, and delivers events::

    async with Client(url="http://127.0.0.1:7070", api_key=key) as spool:
        run = await spool.trigger("research-agent", {"topic": "queues"}, tenant_id="acme")
    """

    def __init__(self, *, url: str, api_key: str) -> None:
        address = urlsplit(url)
        self._channel = (
            grpc.aio.secure_channel(address.netloc, grpc.ssl_channel_credentials())
            if address.scheme == "https"
            else grpc.aio.insecure_channel(address.netloc)
        )
        self._stub = pb_grpc.RunServiceStub(self._channel)
        self._metadata = (("authorization", f"Bearer {api_key}"),)

    async def __aenter__(self) -> Client:
        return self

    async def __aexit__(
        self,
        _type: type[BaseException] | None,
        _error: BaseException | None,
        _traceback: TracebackType | None,
    ) -> None:
        await self.close()

    async def close(self) -> None:
        await self._channel.close()

    async def trigger(
        self,
        workflow: str,
        input: Json,
        *,
        tenant_id: str,
        idempotency_key: str | None = None,
        queue: str | None = None,
        concurrency_key: str | None = None,
    ) -> TriggeredRun:
        """Creates a run, or returns the one ``idempotency_key`` already started."""
        request = pb.TriggerRunRequest(
            tenant_id=tenant_id, workflow=workflow, input=to_value(input)
        )
        if idempotency_key is not None:
            request.idempotency_key = idempotency_key
        if queue is not None:
            request.queue = queue
        if concurrency_key is not None:
            request.concurrency_key = concurrency_key
        reply = await self._stub.TriggerRun(request, metadata=self._metadata)
        return TriggeredRun(run_id=reply.run_id, created=reply.created)

    async def send_event(self, name: str, payload: dict[str, Json], *, tenant_id: str) -> int:
        """Delivers an event to the runs waiting for it; returns how many it resumed now."""
        request = pb.SendEventRequest(tenant_id=tenant_id, name=name)
        request.payload.CopyFrom(to_value(payload).struct_value)
        reply = await self._stub.SendEvent(request, metadata=self._metadata)
        resumed: int = reply.resumed
        return resumed

    async def get_run(self, run_id: str) -> dict[str, Any]:
        """The run with its journal, failed attempts and task or wait, as plain data."""
        reply = await self._stub.GetRun(pb.GetRunRequest(run_id=run_id), metadata=self._metadata)
        run = reply.run
        return {
            "run_id": run.run_id,
            "tenant_id": run.tenant_id,
            "workflow": run.workflow,
            "status": run.status,
            "input": from_value(reply.input),
            "output": from_value(reply.output) if reply.HasField("output") else None,
            "error": from_value(reply.error) if reply.HasField("error") else None,
            "steps": [
                {"seq": s.seq, "name": s.name, "kind": s.kind, "output": from_value(s.output)}
                for s in reply.steps
            ],
            "attempts": [
                {"seq": a.seq, "failure": a.failure, "error": from_value(a.error)}
                for a in reply.attempts
            ],
            "replay_of": run.replay_of if run.HasField("replay_of") else None,
        }

    async def cancel(self, run_id: str) -> bool:
        """Cancels a run that has not finished; False when it already had."""
        reply = await self._stub.CancelRun(
            pb.CancelRunRequest(run_id=run_id), metadata=self._metadata
        )
        cancelled: bool = reply.cancelled
        return cancelled

    async def replay(self, run_id: str, from_seq: int) -> TriggeredRun:
        """Runs a finished run again from ``from_seq`` as a new run."""
        reply = await self._stub.ReplayRun(
            pb.ReplayRunRequest(run_id=run_id, from_seq=from_seq), metadata=self._metadata
        )
        return TriggeredRun(run_id=reply.run_id, created=reply.created)
