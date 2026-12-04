"""The worker: one stream to the engine, many runs at once."""

from __future__ import annotations

import asyncio
import contextlib
import itertools
import logging
import os
import socket
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

import grpc

from ._backoff import Backoff
from ._json import Json, from_value, to_stored, to_value
from .context import (
    DEFAULT_MAX_ATTEMPTS,
    MAX_ERROR_MESSAGE,
    MAX_ERROR_TYPE,
    Context,
    RecordedStep,
    RunState,
    StepFailure,
    StepResult,
)
from .errors import (
    DisconnectedError,
    LeaseLostError,
    NonRetryableError,
    RequestFailedError,
    RunSleepingError,
    RunThrottledError,
    RunWaitingError,
    StepFailedError,
    StepMismatchError,
    WorkerStoppedError,
    is_run_stop,
)
from .v1 import workers_pb2 as pb
from .v1 import workers_pb2_grpc as pb_grpc
from .workflow import Workflow

#: The engine renews at most this many leases per heartbeat.
MAX_CONCURRENCY = 1000
#: The step name a failure raised outside any step is recorded under.
OUTSIDE_A_STEP = "(outside a step)"
#: After the worker stops sending, how long the engine gets to end the stream.
CLOSE_GRACE_S = 5.0

_logger = logging.getLogger("spool")


class _Connection:
    """One stream to the engine. Replies are matched to requests by id."""

    def __init__(self) -> None:
        self.requests: asyncio.Queue[pb.ConnectRequest | None] = asyncio.Queue()
        self.pending: dict[int, asyncio.Future[Any]] = {}
        self.open = True
        self.ready = False
        self.heartbeat: asyncio.Task[None] | None = None

    def send(self, request: pb.ConnectRequest) -> None:
        if self.open:
            self.requests.put_nowait(request)

    async def outgoing(self) -> AsyncIterator[pb.ConnectRequest]:
        while (request := await self.requests.get()) is not None:
            yield request

    def request(self, request_id: int, request: pb.ConnectRequest) -> asyncio.Future[Any]:
        """Resolves with the ack, failure or heartbeat ack; fails with DisconnectedError if
        the stream ends first."""
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        if not self.open:
            future.set_exception(DisconnectedError())
            return future
        self.pending[request_id] = future
        self.send(request)
        return future

    def settle(self, request_id: int, reply: Any) -> None:
        future = self.pending.pop(request_id, None)
        if future is not None and not future.done():
            future.set_result(reply)

    def finish(self) -> None:
        """The worker sends nothing more; the engine ends the stream once it has answered."""
        self.requests.put_nowait(None)

    def close(self) -> None:
        self.open = False
        if self.heartbeat is not None:
            self.heartbeat.cancel()
        self.requests.put_nowait(None)
        for future in self.pending.values():
            if not future.done():
                future.set_exception(DisconnectedError())
        self.pending.clear()


@dataclass
class _ActiveRun:
    task_id: int
    attempt: int
    state: RunState = field(default_factory=RunState)
    task: asyncio.Task[None] | None = field(default=None, repr=False)
    #: Requests for this run awaiting the engine's reply; see _heartbeats.
    in_flight: int = 0

    def stop(self, reason: BaseException) -> None:
        self.state.stop(reason)


class Worker:
    """Runs workflows for the engine. It keeps one stream open, reconnecting with backoff
    when it drops, and pulls as many tasks as it has free slots. Each task runs its workflow
    from the top, with recorded steps answered from the journal. Heartbeats renew the leases
    of running runs; a run whose lease is lost stops before its next step.

    Use ``async with Worker(...)``, or ``start()`` and ``await stop()``.
    """

    def __init__(
        self,
        *,
        url: str,
        api_key: str,
        workflows: Sequence[Workflow],
        concurrency: int = 10,
        queue: str = "default",
        worker_id: str | None = None,
        backoff: Backoff | None = None,
        drain_timeout: float = 30.0,
        logger: logging.Logger | None = None,
    ) -> None:
        names = [w.name for w in workflows]
        if not names:
            raise ValueError("a worker needs at least one workflow")
        if len(set(names)) != len(names):
            raise ValueError("workflow names must be unique")
        if not 1 <= concurrency <= MAX_CONCURRENCY:
            raise ValueError(f"concurrency must be from 1 to {MAX_CONCURRENCY}")
        self.worker_id = worker_id or f"{socket.gethostname()}-{os.getpid()}-{uuid.uuid4().hex[:8]}"
        self._workflows = {w.name: w for w in workflows}
        self._url = url
        self._metadata = (("authorization", f"Bearer {api_key}"),)
        self._concurrency = concurrency
        self._queue = queue
        self._backoff = backoff or Backoff()
        self._drain_timeout = drain_timeout
        self._log = logger or _logger
        self._runs: dict[int, _ActiveRun] = {}
        self._request_ids = itertools.count(1)
        self._connection: _Connection | None = None
        self._connection_changed = asyncio.Event()
        self._closed = asyncio.Event()
        self._draining = False
        self._loop_task: asyncio.Task[None] | None = None
        self._stream: grpc.aio.StreamStreamCall | None = None

    @property
    def active_runs(self) -> int:
        return len(self._runs)

    async def __aenter__(self) -> Worker:
        self.start()
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.stop()

    def start(self) -> None:
        """Connects and starts taking work; the worker runs until ``stop()``."""
        if self._loop_task is not None:
            raise RuntimeError("the worker was already started")
        self._loop_task = asyncio.create_task(self._connect_loop())

    async def stop(self) -> None:
        """Stops taking work, lets running runs finish (up to ``drain_timeout`` seconds,
        after which they are abandoned and their leases expire), then closes the stream."""
        loop_task = self._loop_task
        if loop_task is None or self._draining:
            if loop_task is not None:
                await loop_task
            return
        self._draining = True
        await self._drain()
        self._closed.set()
        connection = self._connection
        if connection is not None:
            connection.finish()
        try:
            await asyncio.wait_for(asyncio.shield(loop_task), CLOSE_GRACE_S)
        except TimeoutError:
            if self._stream is not None:
                self._stream.cancel()
            await loop_task

    async def _drain(self) -> None:
        deadline = time.monotonic() + self._drain_timeout
        # Tasks already pulled can still arrive while draining; they run too.
        while self._runs and time.monotonic() < deadline:
            tasks = [run.task for run in self._runs.values() if run.task is not None]
            if not tasks:
                await asyncio.sleep(0.01)
                continue
            await asyncio.wait(tasks, timeout=max(0.0, deadline - time.monotonic()))
        for run in list(self._runs.values()):
            run.stop(WorkerStoppedError())

    async def _connect_loop(self) -> None:
        failures = 0
        address = urlsplit(self._url)
        target = address.netloc
        while not self._closed.is_set():
            channel = (
                grpc.aio.secure_channel(target, grpc.ssl_channel_credentials())
                if address.scheme == "https"
                else grpc.aio.insecure_channel(target)
            )
            connection = _Connection()
            connection.send(
                pb.ConnectRequest(
                    hello=pb.Hello(
                        worker_id=self.worker_id,
                        workflows=list(self._workflows),
                        queue=self._queue,
                        pull=self._free_slots(),
                    )
                )
            )
            self._set_connection(connection)
            error: BaseException | None = None
            try:
                await self._serve(channel, connection)
            except grpc.aio.AioRpcError as caught:
                error = caught
            finally:
                connection.close()
                self._set_connection(None)
                self._stream = None
                await channel.close()
            if self._closed.is_set():
                return
            # Runs keep going while disconnected; their reports wait for the next connection.
            self._log.warning(
                "the stream to the engine %s; reconnecting (%d runs in progress)",
                "closed" if error is None else f"failed: {error.code()}",  # type: ignore[attr-defined]
                len(self._runs),
            )
            if connection.ready:
                failures = 0
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._closed.wait(), self._backoff.delay(failures))
            failures += 1

    async def _serve(self, channel: grpc.aio.Channel, connection: _Connection) -> None:
        stub = pb_grpc.WorkerServiceStub(channel)
        stream = stub.Connect(connection.outgoing(), metadata=self._metadata)
        self._stream = stream
        async for response in stream:
            kind = response.WhichOneof("kind")
            if kind == "ready":
                connection.ready = True
                self._log.info("connected to the engine as %s", self.worker_id)
                interval = response.ready.heartbeat_interval_ms / 1000
                connection.heartbeat = asyncio.create_task(self._heartbeats(connection, interval))
            elif kind == "task":
                self._start_run(response.task)
            elif kind == "ack":
                connection.settle(response.ack.request_id, response.ack)
            elif kind == "failure":
                connection.settle(response.failure.request_id, response.failure)
            elif kind == "heartbeat_ack":
                connection.settle(response.heartbeat_ack.request_id, response.heartbeat_ack)
            # Any other kind comes from a newer engine; nothing here depends on it.

    def _set_connection(self, connection: _Connection | None) -> None:
        self._connection = connection
        self._connection_changed.set()
        self._connection_changed = asyncio.Event()

    def _free_slots(self) -> int:
        return 0 if self._draining else max(0, self._concurrency - len(self._runs))

    def _release_slot(self) -> None:
        """A slot came free: ask for one more task. While disconnected, the next hello
        counts it."""
        if not self._draining and self._connection is not None:
            self._connection.send(pb.ConnectRequest(pull=pb.Pull(count=1)))

    async def _heartbeats(self, connection: _Connection, interval: float) -> None:
        """Renews the leases of running runs. Sent even with none: it is also the
        keep-alive that stops the engine closing an idle stream."""
        while connection.open:
            await asyncio.sleep(interval)
            request_id = next(self._request_ids)
            leases = [
                pb.LeaseRef(task_id=r.task_id, attempt=r.attempt) for r in self._runs.values()
            ]
            try:
                reply = await connection.request(
                    request_id,
                    pb.ConnectRequest(heartbeat=pb.Heartbeat(request_id=request_id, leases=leases)),
                )
            except DisconnectedError:
                return
            if not isinstance(reply, pb.HeartbeatAck):
                self._log.warning("heartbeat failed: %s", getattr(reply, "code", reply))
                continue
            for lost in reply.lost:
                run = self._runs.get(lost.task_id)
                # A run with a request in flight is left to that request's reply. The request
                # may be what ended the lease, such as a completion the engine committed
                # before this heartbeat looked; if the lease was really lost, the reply says
                # so (LEASE_LOST).
                if run is not None and run.attempt == lost.attempt and run.in_flight == 0:
                    run.stop(LeaseLostError())

    def _start_run(self, task: pb.ClaimedTask) -> None:
        if self._closed.is_set():
            self._log.warning("task arrived after the worker stopped; its lease will expire")
            return
        workflow = self._workflows.get(task.workflow)
        journal = [
            RecordedStep(seq=e.seq, name=e.name, output=from_value(e.output)) for e in task.journal
        ]
        if workflow is None or any(e.seq != i for i, e in enumerate(journal)):
            # The engine only sends listed workflows and complete journals; this is a bug.
            self._log.error("task %s cannot be run; its lease will expire", task.task_id)
            self._release_slot()
            return
        previous = self._runs.get(task.task_id)
        if previous is not None:
            # This worker lost the lease and claimed the task again: the old attempt is stale.
            previous.stop(LeaseLostError())
        run = _ActiveRun(task_id=task.task_id, attempt=task.attempt)
        self._runs[task.task_id] = run
        run.task = asyncio.create_task(self._execute(task, workflow, journal, run))

        def finished(_: asyncio.Task[None]) -> None:
            if self._runs.get(task.task_id) is run:
                del self._runs[task.task_id]
                self._release_slot()

        run.task.add_done_callback(finished)

    async def _execute(
        self,
        task: pb.ClaimedTask,
        workflow: Workflow,
        journal: list[RecordedStep],
        run: _ActiveRun,
    ) -> None:
        lease = _Lease(task.task_id, task.attempt)
        fields = f"run {task.run_id} (attempt {task.attempt})"

        port = _Port(self, lease, run)
        ctx = Context(
            run_id=task.run_id,
            workflow=task.workflow,
            attempt=task.attempt,
            journal=journal,
            port=port,
            state=run.state,
        )
        started = time.monotonic()
        try:
            self._log.debug("%s started with %d recorded steps", fields, len(journal))
            result = await workflow.fn(ctx, from_value(task.input))
            output = to_stored(result, "the workflow's output")
            ctx.raise_if_stopped()
            await port.deliver(
                lambda rid: pb.ConnectRequest(
                    completion=pb.Completion(
                        request_id=rid,
                        task_id=lease.task_id,
                        attempt=lease.attempt,
                        output=to_value(output),
                    )
                )
            )
            self._log.info("%s completed", fields)
        except Exception as error:
            if is_run_stop(error) or isinstance(error, StepFailedError | StepMismatchError):
                self._log_stop(fields, ctx, error)
                return
            if ctx.stopped.is_set():
                self._log_stop(fields, ctx, error)
                return
            # Raised by workflow code outside any step: charged to the step it was about to
            # run, so it is retried and bounded like a step failure instead of looping.
            try:
                await port.record_failure(
                    StepFailure(
                        seq=ctx.next_seq,
                        name=OUTSIDE_A_STEP,
                        error_type=type(error).__name__[:MAX_ERROR_TYPE],
                        message=str(error).replace("\x00", "")[:MAX_ERROR_MESSAGE]
                        or "(no message)",
                        retryable=not isinstance(error, NonRetryableError),
                        max_attempts=DEFAULT_MAX_ATTEMPTS,
                        duration_ms=round((time.monotonic() - started) * 1000),
                    )
                )
                self._log.warning("%s failed outside a step: %r", fields, error)
            except Exception as report_error:
                self._log.error(
                    "%s stopped: its failure could not be recorded: %r", fields, report_error
                )

    def _log_stop(self, fields: str, ctx: Context, error: BaseException) -> None:
        reason = ctx.stop_reason or error
        if isinstance(reason, LeaseLostError) and reason.after_resend:
            self._log.info(
                "%s: lease lost after a resend; the first copy may have been applied", fields
            )
        elif isinstance(reason, StepFailedError):
            self._log.warning(
                "%s: step %r failed (retryable: %s)", fields, reason.step, reason.retryable
            )
        elif isinstance(reason, StepMismatchError):
            self._log.error("%s stopped: %s", fields, reason)
        elif isinstance(reason, RunSleepingError):
            self._log.info("%s sleeping for %d ms", fields, reason.duration_ms)
        elif isinstance(reason, RunWaitingError):
            self._log.info("%s waiting for the event %r", fields, reason.event)
        elif isinstance(reason, RunThrottledError):
            self._log.info(
                "%s waiting %d ms for the rate limit %r", fields, reason.wait_ms, reason.key
            )
        else:
            self._log.info("%s stopped on this worker: %s", fields, reason)

    async def _await_connection(self, state: RunState) -> _Connection:
        while self._connection is None:
            await _wait_or_stop(self._connection_changed.wait(), state)
        return self._connection


@dataclass(frozen=True)
class _Lease:
    task_id: int
    attempt: int


class _Port:
    """A run's line to the engine: each request is resent until acknowledged."""

    def __init__(self, worker: Worker, lease: _Lease, run: _ActiveRun) -> None:
        self._worker = worker
        self._lease = lease
        self._run = run
        self._state = run.state

    async def record(self, step: StepResult) -> None:
        await self.deliver(
            lambda rid: pb.ConnectRequest(
                step=pb.StepReport(
                    request_id=rid,
                    seq=step.seq,
                    name=step.name,
                    output=to_value(step.output),
                    duration_ms=step.duration_ms,
                    llm=None
                    if step.llm is None
                    else pb.LlmUsage(
                        model=step.llm.model,
                        input_tokens=step.llm.input_tokens,
                        output_tokens=step.llm.output_tokens,
                    ),
                    task_id=self._lease.task_id,
                    attempt=self._lease.attempt,
                )
            )
        )

    async def record_failure(self, failure: StepFailure) -> None:
        await self.deliver(
            lambda rid: pb.ConnectRequest(
                step_failure=pb.StepFailure(
                    request_id=rid,
                    seq=failure.seq,
                    name=failure.name,
                    error=pb.StepError(type=failure.error_type, message=failure.message),
                    retryable=failure.retryable,
                    max_attempts=failure.max_attempts,
                    duration_ms=failure.duration_ms,
                    task_id=self._lease.task_id,
                    attempt=self._lease.attempt,
                )
            )
        )

    async def record_sleep(self, seq: int, name: str, duration_ms: int) -> None:
        await self.deliver(
            lambda rid: pb.ConnectRequest(
                sleep=pb.Sleep(
                    request_id=rid,
                    task_id=self._lease.task_id,
                    attempt=self._lease.attempt,
                    seq=seq,
                    name=name,
                    duration_ms=duration_ms,
                )
            )
        )

    async def record_wait(
        self, seq: int, name: str, event: str, match: dict[str, Json], timeout_ms: int
    ) -> None:
        await self.deliver(
            lambda rid: pb.ConnectRequest(
                wait_for_event=pb.WaitForEvent(
                    request_id=rid,
                    task_id=self._lease.task_id,
                    attempt=self._lease.attempt,
                    seq=seq,
                    name=name,
                    event_name=event,
                    match=to_value(match).struct_value,
                    timeout_ms=timeout_ms,
                )
            )
        )

    async def record_throttle(self, seq: int, name: str, key: str) -> int:
        ack = await self.deliver(
            lambda rid: pb.ConnectRequest(
                throttle=pb.Throttle(
                    request_id=rid,
                    task_id=self._lease.task_id,
                    attempt=self._lease.attempt,
                    seq=seq,
                    name=name,
                    key=key,
                    cost=1,
                )
            )
        )
        wait_ms: int = ack.wait_ms
        return wait_ms

    def send_tokens(self, seq: int, text: str) -> None:
        # Not answered, so not tracked: text sent while disconnected is simply lost.
        connection = self._worker._connection
        if connection is not None:
            connection.send(
                pb.ConnectRequest(
                    llm_tokens=pb.LlmTokens(
                        task_id=self._lease.task_id, attempt=self._lease.attempt, seq=seq, text=text
                    )
                )
            )

    async def deliver(self, build: Callable[[int], pb.ConnectRequest]) -> pb.Ack:
        """Sends until acknowledged, counting the request as in flight meanwhile."""
        self._run.in_flight += 1
        try:
            return await self._send_until_acked(build)
        finally:
            self._run.in_flight -= 1

    async def _send_until_acked(self, build: Callable[[int], pb.ConnectRequest]) -> pb.Ack:
        """Sends until acknowledged, resending with backoff across disconnects and
        retryable failures. Raises on a non-retryable failure, or when the run stops."""
        worker = self._worker
        resent = False
        for attempt in itertools.count():
            if attempt > 0:
                await _wait_or_stop(asyncio.sleep(worker._backoff.delay(attempt - 1)), self._state)
            connection = await worker._await_connection(self._state)
            request_id = next(worker._request_ids)
            try:
                reply = await _wait_or_stop(
                    connection.request(request_id, build(request_id)), self._state
                )
            except DisconnectedError:
                resent = True
                continue
            if isinstance(reply, pb.Ack):
                return reply
            if not isinstance(reply, pb.Failure):
                raise RuntimeError("the engine answered a request with a heartbeat ack")
            if not reply.retryable:
                raise _error_for(reply, resent)
            worker._log.warning("request failed (%s); resending", reply.code)
        raise AssertionError("unreachable")


async def _wait_or_stop(work: Awaitable[Any], state: RunState) -> Any:
    """The result of `work`, unless the run stops first; then raises why it stopped."""
    state.raise_if_stopped()
    work_future = asyncio.ensure_future(work)
    halt = asyncio.ensure_future(state.stopped.wait())
    try:
        await asyncio.wait([work_future, halt], return_when=asyncio.FIRST_COMPLETED)
    finally:
        halt.cancel()
    if work_future.done():
        return work_future.result()
    work_future.cancel()
    state.raise_if_stopped()
    raise AssertionError("the run stopped without a reason")


def _error_for(failure: pb.Failure, resent: bool) -> Exception:
    if failure.code == "LEASE_LOST":
        return LeaseLostError(after_resend=resent)
    if failure.code == "STEP_MISMATCH":
        return StepMismatchError(failure.message)
    return RequestFailedError(failure.code, failure.message, failure.retryable)
