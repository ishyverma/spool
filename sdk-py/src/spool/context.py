"""The context a workflow runs with: durable steps, replayed from the run's journal."""

from __future__ import annotations

import asyncio
import inspect
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol, TypeVar, overload

from ._json import Json, to_stored
from .errors import NonRetryableError, StepFailedError, StepMismatchError

T = TypeVar("T")

#: How many tries a step gets by default, and the most it may have (the engine's bound).
DEFAULT_MAX_ATTEMPTS = 3
MAX_ATTEMPTS = 100
#: What the engine keeps of an error's type and message.
MAX_ERROR_TYPE = 128
MAX_ERROR_MESSAGE = 4096


@dataclass(frozen=True)
class RecordedStep:
    seq: int
    name: str
    output: Json


@dataclass(frozen=True)
class StepResult:
    seq: int
    name: str
    output: Json
    duration_ms: int
    llm: LlmUsage | None = None


@dataclass(frozen=True)
class LlmUsage:
    model: str
    input_tokens: int
    output_tokens: int


@dataclass(frozen=True)
class StepFailure:
    seq: int
    name: str
    error_type: str
    message: str
    retryable: bool
    max_attempts: int
    duration_ms: int


class RunPort(Protocol):
    """How a run talks to the engine; the worker provides it, tests fake it."""

    async def record(self, step: StepResult) -> None:
        """Returns once the engine acknowledged the step; raises when it never can."""

    async def record_failure(self, failure: StepFailure) -> None:
        """Returns once the engine recorded the failure and released the run."""


@dataclass
class RunState:
    """Whether a run has stopped on this worker, and why: shared by its context and the
    worker's requests for it, which give up as soon as it is set."""

    stopped: asyncio.Event = field(default_factory=asyncio.Event)
    reason: BaseException | None = None

    def stop(self, reason: BaseException) -> None:
        if self.reason is None:
            self.reason = reason
        self.stopped.set()

    def raise_if_stopped(self) -> None:
        if self.reason is not None:
            raise self.reason


class Context:
    """The context for one attempt at a run. The first steps the code calls are matched
    against the journal the engine sent with the task, by position and name, and answered
    from it; the first step past its end really runs.

    Execution is at least once: a step whose report never reached the engine runs again on
    the next attempt. Give side effects ``ctx.idempotency_key``.
    """

    def __init__(
        self,
        *,
        run_id: str,
        workflow: str,
        attempt: int,
        journal: Sequence[RecordedStep],
        port: RunPort,
        state: RunState | None = None,
    ) -> None:
        self.run_id = run_id
        self.workflow = workflow
        self.attempt = attempt
        self._journal = journal
        self._port = port
        self._state = state or RunState()
        self._next_seq = 0
        self._step_running = False
        self._executing_seq: int | None = None

    @property
    def stopped(self) -> asyncio.Event:
        """Set when the run stops on this worker: its lease was lost, it was cancelled, or
        the worker is stopping. Long step functions can wait on it to give up early; their
        result would be refused anyway."""
        return self._state.stopped

    @property
    def idempotency_key(self) -> str:
        """``run_id:seq`` of the step running now: the same on every try of that step, so an
        API that deduplicates by key (payments, email) applies its effect once."""
        if self._executing_seq is None:
            raise RuntimeError(
                "ctx.idempotency_key is only available inside a step function: "
                "outside one, no step is running to name"
            )
        return f"{self.run_id}:{self._executing_seq}"

    @property
    def next_seq(self) -> int:
        """The position the next step takes: where a failure outside a step is charged."""
        return self._next_seq

    @property
    def stop_reason(self) -> BaseException | None:
        return self._state.reason

    def stop(self, reason: BaseException) -> None:
        """Stops the run on this worker before its next step."""
        self._state.stop(reason)

    def raise_if_stopped(self) -> None:
        self._state.raise_if_stopped()

    # An async function's result is awaited: the first overload, which matches async
    # functions, is tried before the one for plain functions.
    @overload
    async def step(
        self,
        name: str,
        fn: Callable[[], Awaitable[T]],
        *,
        max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    ) -> T: ...

    @overload
    async def step(
        self,
        name: str,
        fn: Callable[[], T],
        *,
        max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    ) -> T: ...

    async def step(
        self,
        name: str,
        fn: Callable[[], Any],
        *,
        max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    ) -> Any:
        """Runs ``fn`` once and records its result, which must be JSON; on every later
        attempt of the run, returns the recorded result instead of running it again.
        ``fn`` may be a plain or an async function. If it raises, the failure is recorded
        and the step runs again after a backoff, up to ``max_attempts`` tries; raise
        ``NonRetryableError`` to fail the run at once."""
        # The caller declares T; the SDK cannot check stored JSON against it.
        return await self._run_step(name, "ctx.step", fn, max_attempts)

    async def _run_step(
        self,
        name: str,
        what: str,
        fn: Callable[[], Any],
        max_attempts: int,
        usage: Callable[[Any], tuple[Any, LlmUsage | None]] | None = None,
    ) -> Json:
        if not 1 <= max_attempts <= MAX_ATTEMPTS:
            raise ValueError(f"max_attempts must be from 1 to {MAX_ATTEMPTS}")
        if self._step_running:
            # Concurrent steps would take positions in whatever order they were called, so
            # replays could not match them up.
            raise RuntimeError(
                f'{what}("{name}") was called while another step was running; '
                "await each step before starting the next"
            )
        self._step_running = True
        try:
            # A run whose lease is gone stops before its next step, recorded or not.
            self.raise_if_stopped()
            seq = self._next_seq
            if seq < len(self._journal):
                recorded = self._journal[seq]
                if recorded.name != name:
                    raise StepMismatchError.at(seq, recorded.name, name)
                self._next_seq += 1
                return recorded.output

            started = time.monotonic()
            llm: LlmUsage | None = None
            try:
                self._executing_seq = seq
                result = fn()
                if inspect.isawaitable(result):
                    result = await result
                if usage is not None:
                    result, llm = usage(result)
                output = to_stored(result, f'the output of step "{name}"')
            except Exception as error:
                # Stopped for another reason while fn ran: that reason wins.
                self.raise_if_stopped()
                retryable = not isinstance(error, NonRetryableError)
                await self._port.record_failure(
                    StepFailure(
                        seq=seq,
                        name=name,
                        error_type=_storable(type(error).__name__, MAX_ERROR_TYPE) or "Error",
                        message=_storable(str(error), MAX_ERROR_MESSAGE) or "(no message)",
                        retryable=retryable,
                        max_attempts=max_attempts,
                        duration_ms=_elapsed_ms(started),
                    )
                )
                stopped = StepFailedError(name, retryable)
                self.stop(stopped)
                raise stopped from error
            # The lease may have been lost while fn ran; the engine would refuse the report.
            self.raise_if_stopped()
            await self._port.record(
                StepResult(
                    seq=seq,
                    name=name,
                    output=output,
                    duration_ms=_elapsed_ms(started),
                    llm=llm,
                )
            )
            self._next_seq += 1
            # The JSON form of what fn returned, which is what a replay returns.
            return output
        finally:
            self._step_running = False
            self._executing_seq = None


def _elapsed_ms(started: float) -> int:
    return round((time.monotonic() - started) * 1000)


def _storable(text: str, limit: int) -> str:
    """Bounded, and without NUL, which Postgres text cannot hold."""
    return text.replace("\x00", "")[:limit]
