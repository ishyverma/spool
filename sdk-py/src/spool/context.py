"""The context a workflow runs with: durable steps, replayed from the run's journal."""

from __future__ import annotations

import asyncio
import inspect
import re
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any, Protocol, TypeVar, overload

from ._json import Json, to_stored
from .errors import (
    NonRetryableError,
    RunSleepingError,
    RunThrottledError,
    RunWaitingError,
    StepFailedError,
    StepMismatchError,
)

T = TypeVar("T")

#: How many tries a step gets by default, and the most it may have (the engine's bound).
DEFAULT_MAX_ATTEMPTS = 3
MAX_ATTEMPTS = 100
#: The names parking steps are recorded under, as the TypeScript SDK records them.
SLEEP_STEP_NAME = "(sleep)"
#: The longest key a rate limit may have, and the most tokens a model call may report.
MAX_RATE_KEY = 128
MAX_LLM_TOKENS = 100_000_000
#: The engine refuses a sleep or a wait longer than a year as a likely bug.
MAX_DURATION_MS = 365 * 24 * 60 * 60 * 1000
#: How often streamed model text is sent, and the most held before it is sent at once.
TOKEN_FLUSH_S = 0.1
TOKEN_FLUSH_CHARS = 16 * 1024


def wait_step_name(event: str) -> str:
    """The name a wait for ``event`` is recorded under; renaming the event is a mismatch."""
    return f"(wait:{event})"


def rate_step_name(key: str) -> str:
    return f"(rate:{key})"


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


@dataclass(frozen=True)
class LlmCall:
    """What a ``ctx.llm`` function returns: the answer to keep, and what producing it used."""

    #: Stored as the step's output and returned by ctx.llm, now and on replay.
    output: Any
    model: str
    input_tokens: int
    output_tokens: int


class RunPort(Protocol):
    """How a run talks to the engine; the worker provides it, tests fake it."""

    async def record(self, step: StepResult) -> None:
        """Returns once the engine acknowledged the step; raises when it never can."""

    async def record_failure(self, failure: StepFailure) -> None:
        """Returns once the engine recorded the failure and released the run."""

    async def record_sleep(self, seq: int, name: str, duration_ms: int) -> None:
        """Returns once the engine recorded the sleep and took the run back."""

    async def record_wait(
        self, seq: int, name: str, event: str, match: dict[str, Json], timeout_ms: int
    ) -> None:
        """Returns once the engine registered the wait (or matched an earlier event)."""

    async def record_throttle(self, seq: int, name: str, key: str) -> int:
        """Milliseconds until the token is due: 0 means go on; more, the run parked."""

    def send_tokens(self, seq: int, text: str) -> None:
        """Sends a model call's text to live viewers; fire and forget."""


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
        rate_limit: str | None = None,
    ) -> T: ...

    @overload
    async def step(
        self,
        name: str,
        fn: Callable[[], T],
        *,
        max_attempts: int = DEFAULT_MAX_ATTEMPTS,
        rate_limit: str | None = None,
    ) -> T: ...

    async def step(
        self,
        name: str,
        fn: Callable[[], Any],
        *,
        max_attempts: int = DEFAULT_MAX_ATTEMPTS,
        rate_limit: str | None = None,
    ) -> Any:
        """Runs ``fn`` once and records its result, which must be JSON; on every later
        attempt of the run, returns the recorded result instead of running it again.
        ``fn`` may be a plain or an async function. If it raises, the failure is recorded
        and the step runs again after a backoff, up to ``max_attempts`` tries; raise
        ``NonRetryableError`` to fail the run at once. With ``rate_limit``, the step first
        takes a token from that key's bucket (set with the engine's LimitsService); when none
        is due, the run parks without holding this worker and resumes when one is."""
        _check_options(max_attempts, rate_limit)
        await self._throttle(rate_limit, "ctx.step")
        # The caller declares T; the SDK cannot check stored JSON against it.
        return await self._run_step(name, "ctx.step", fn, max_attempts)

    async def llm(
        self,
        name: str,
        fn: Callable[[LlmStream], Awaitable[LlmCall] | LlmCall],
        *,
        max_attempts: int = DEFAULT_MAX_ATTEMPTS,
        rate_limit: str | None = None,
    ) -> Any:
        """A step that calls a model: ``fn`` makes the call and returns an ``LlmCall`` with
        the answer to keep and the tokens it used. Recorded like ``ctx.step`` and also as a
        model call, so the engine keeps the model, tokens, latency and cost for the run's
        timeline and metrics. A replay returns the stored answer without calling the model.
        ``fn`` may pass the text it streams from the model to ``stream.token(text)`` for
        anyone following the run live."""
        _check_options(max_attempts, rate_limit)
        await self._throttle(rate_limit, "ctx.llm")

        async def call() -> LlmCall:
            stream = _TokenBuffer(self._next_seq, self._port.send_tokens)
            try:
                result = fn(stream)
                if inspect.isawaitable(result):
                    result = await result
            finally:
                stream.close()
            if not isinstance(result, LlmCall):
                raise TypeError(f'ctx.llm("{name}") must return an LlmCall')
            return result

        def usage(result: LlmCall) -> tuple[Any, LlmUsage]:
            if not 1 <= len(result.model) <= 128:
                raise ValueError(
                    f'ctx.llm("{name}") must return the model name (1 to 128 characters)'
                )
            for tokens in (result.input_tokens, result.output_tokens):
                if not (isinstance(tokens, int) and 0 <= tokens <= MAX_LLM_TOKENS):
                    raise ValueError(
                        f'ctx.llm("{name}") must return input_tokens and output_tokens as whole '
                        f"numbers from 0 to {MAX_LLM_TOKENS}"
                    )
            return result.output, LlmUsage(result.model, result.input_tokens, result.output_tokens)

        return await self._run_step(name, "ctx.llm", call, max_attempts, usage)

    async def sleep(self, duration: Duration) -> None:
        """Pauses the run for ``duration`` without holding this worker: the run stops here
        and resumes, on any worker, once the time has passed. ``duration`` is seconds, a
        ``timedelta``, or text such as ``"30s"``, ``"5m"``, ``"24h"`` or ``"7d"``."""
        duration_ms = to_milliseconds(duration)

        async def report(seq: int) -> None:
            await self._port.record_sleep(seq, SLEEP_STEP_NAME, duration_ms)

        await self._park(
            SLEEP_STEP_NAME, "ctx.sleep", report, lambda: RunSleepingError(duration_ms)
        )

    # timeout is how long the engine keeps the wait, durably, not an asyncio timeout.
    async def wait_for_event(
        self,
        event: str,
        match: dict[str, Json],
        *,
        timeout: Duration,  # noqa: ASYNC109
    ) -> dict[str, Json] | None:
        """Pauses the run until an event named ``event`` arrives whose payload contains
        ``match`` (sent with ``Client.send_event``, for example by an approval UI or a
        webhook), and returns its payload; ``None`` when ``timeout`` passes first. The run
        holds no worker while it waits."""
        if not event:
            raise ValueError("the event name must not be empty")
        timeout_ms = to_milliseconds(timeout)
        stored = to_stored(match, "the match of ctx.wait_for_event")
        if not isinstance(stored, dict):
            raise TypeError("the match of ctx.wait_for_event must be a JSON object")
        name = wait_step_name(event)

        async def report(seq: int) -> None:
            await self._port.record_wait(seq, name, event, stored, timeout_ms)

        output = await self._park(
            name, "ctx.wait_for_event", report, lambda: RunWaitingError(event)
        )
        # The engine records the event's payload, an object, or null on a timeout.
        return output if isinstance(output, dict) else None

    async def _throttle(self, key: str | None, what: str) -> None:
        """Takes the step's rate limit token, when it has one: replayed from the journal
        when recorded; otherwise the engine takes it and records it at this position, and
        the step goes on or, if no token is due yet, the run stops here and resumes later."""
        if key is None:
            return
        name = rate_step_name(key)

        async def report(seq: int) -> int:
            return await self._port.record_throttle(seq, name, key)

        self._claim(what)
        try:
            self.raise_if_stopped()
            seq = self._next_seq
            if self._replayed(seq, name):
                return
            wait_ms = await report(seq)
            self._next_seq += 1
            if wait_ms > 0:
                reason = RunThrottledError(key, wait_ms)
                self.stop(reason)
                raise reason
        finally:
            self._step_running = False

    async def _park(
        self,
        name: str,
        what: str,
        report: Callable[[int], Awaitable[None]],
        stopped: Callable[[], BaseException],
    ) -> Json:
        """A step that parks the run: replayed from the journal when recorded (the sleep
        ended or the wait was resolved), otherwise reported, after which the run stops."""
        self._claim(what)
        try:
            self.raise_if_stopped()
            seq = self._next_seq
            if seq < len(self._journal):
                recorded = self._journal[seq]
                if recorded.name != name:
                    raise StepMismatchError.at(seq, recorded.name, name)
                self._next_seq += 1
                return recorded.output
            await report(seq)
            self._next_seq += 1
            reason = stopped()
            self.stop(reason)
            raise reason
        finally:
            self._step_running = False

    def _claim(self, what: str) -> None:
        if self._step_running:
            raise RuntimeError(
                f"{what} was called while a step was running; await each step before the next"
            )
        self._step_running = True

    def _replayed(self, seq: int, name: str) -> bool:
        """Whether the step at ``seq`` is recorded under ``name``; a mismatch raises."""
        if seq >= len(self._journal):
            return False
        recorded = self._journal[seq]
        if recorded.name != name:
            raise StepMismatchError.at(seq, recorded.name, name)
        self._next_seq += 1
        return True

    async def _run_step(
        self,
        name: str,
        what: str,
        fn: Callable[[], Any],
        max_attempts: int,
        usage: Callable[[Any], tuple[Any, LlmUsage | None]] | None = None,
    ) -> Json:
        _check_options(max_attempts, None)
        # Concurrent steps would take positions in whatever order they were called, so
        # replays could not match them up.
        self._claim(f'{what}("{name}")')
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


def _check_options(max_attempts: int, rate_limit: str | None) -> None:
    """Refuses options the engine would refuse, before anything is reported or taken."""
    if not 1 <= max_attempts <= MAX_ATTEMPTS:
        raise ValueError(f"max_attempts must be from 1 to {MAX_ATTEMPTS}")
    if rate_limit is not None and not 1 <= len(rate_limit) <= MAX_RATE_KEY:
        raise ValueError(f"rate_limit must be a key of 1 to {MAX_RATE_KEY} characters")


#: A length of time: seconds, a timedelta, or text such as "500ms", "30s", "5m", "1.5h", "7d".
Duration = float | timedelta | str

_UNIT_MS = {"ms": 1, "s": 1000, "m": 60_000, "h": 3_600_000, "d": 86_400_000}
_DURATION = re.compile(r"^(\d+(?:\.\d+)?)(ms|s|m|h|d)$")


def to_milliseconds(duration: Duration) -> int:
    """Whole milliseconds from 0 to 365 days; raises ValueError on anything else."""
    if isinstance(duration, timedelta):
        ms = round(duration.total_seconds() * 1000)
    elif isinstance(duration, str):
        match = _DURATION.match(duration)
        if match is None:
            raise ValueError(
                f'"{duration}" is not a duration: use a number and one of ms, s, m, h or d, '
                'such as "30s"'
            )
        ms = round(float(match[1]) * _UNIT_MS[match[2]])
    else:
        ms = round(duration * 1000)
    if not 0 <= ms <= MAX_DURATION_MS:
        raise ValueError(f"a duration must be from 0 to 365 days, not {ms} ms")
    return ms


class LlmStream(Protocol):
    """Passed to a ``ctx.llm`` function to show its text live as the model produces it, on
    the run's event stream and in the dashboard, while someone is watching. Best effort and
    never stored; the step's output is what is kept."""

    def token(self, text: str) -> None: ...


class _TokenBuffer:
    """Collects a model call's streamed text and sends it in batches, every TOKEN_FLUSH_S
    or once TOKEN_FLUSH_CHARS are waiting, and what is left when the call ends."""

    def __init__(self, seq: int, send: Callable[[int, str], None]) -> None:
        self._seq = seq
        self._send = send
        self._text = ""
        self._timer: asyncio.TimerHandle | None = None
        self._closed = False

    def token(self, text: str) -> None:
        if self._closed or not text:
            return
        self._text += text
        if len(self._text) >= TOKEN_FLUSH_CHARS:
            self._flush()
        elif self._timer is None:
            self._timer = asyncio.get_running_loop().call_later(TOKEN_FLUSH_S, self._flush)

    def close(self) -> None:
        self._flush()
        self._closed = True

    def _flush(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        # Pieces of at most TOKEN_FLUSH_CHARS, so one large token() never makes a message
        # over the engine's 64 KiB bound.
        for start in range(0, len(self._text), TOKEN_FLUSH_CHARS):
            self._send(self._seq, self._text[start : start + TOKEN_FLUSH_CHARS])
        self._text = ""
