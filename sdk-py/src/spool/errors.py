"""Errors the SDK raises inside a run. Each has the engine's stable code, and `retryable`
says whether the same request can succeed later."""

from __future__ import annotations


class SpoolError(Exception):
    code: str = "SPOOL_ERROR"
    retryable: bool = False


class LeaseLostError(SpoolError):
    """This worker no longer holds the run: its lease expired, another worker took it, or it
    was cancelled. The run stops here; whoever holds it now carries on."""

    code = "LEASE_LOST"

    def __init__(self, after_resend: bool = False) -> None:
        super().__init__("the lease for this attempt is no longer held")
        #: True when a resend after a dropped connection was refused: the first copy may
        #: have been applied before the connection dropped.
        self.after_resend = after_resend


class StepMismatchError(SpoolError):
    """A step's name differs from the one recorded at its position: the workflow's code
    changed while the run was in flight."""

    code = "STEP_MISMATCH"

    @classmethod
    def at(cls, seq: int, recorded: str, called: str) -> StepMismatchError:
        return cls(
            f'step {seq} is "{called}" in this code but was recorded as "{recorded}"; '
            "the workflow changed while the run was in flight"
        )


class WorkerStoppedError(SpoolError):
    code = "WORKER_STOPPED"

    def __init__(self) -> None:
        super().__init__("the worker stopped before the run finished; its lease will expire")


class DisconnectedError(SpoolError):
    code = "DISCONNECTED"
    retryable = True

    def __init__(self) -> None:
        super().__init__("the stream to the engine closed before the reply")


class RequestFailedError(SpoolError):
    """The engine refused a request with a code the SDK has no class for."""

    def __init__(self, code: str, message: str, retryable: bool) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.retryable = retryable


class NonRetryableError(Exception):
    """Raise this (or a subclass) from a step for an error that running the step again
    cannot fix, such as a validation error or a 4xx: the run fails at once."""


class StepFailedError(SpoolError):
    """A step raised. The engine has recorded the failure and either runs the step again
    later or has failed the run. Workflow code that catches this must re-raise it."""

    code = "STEP_FAILED"

    def __init__(self, step: str, retryable: bool) -> None:
        super().__init__(f'step "{step}" failed')
        self.step = step
        self.retryable = retryable


class RunSleepingError(SpoolError):
    """The run is asleep (ctx.sleep): it stops on this worker and resumes later."""

    code = "RUN_SLEEPING"

    def __init__(self, duration_ms: int) -> None:
        super().__init__(f"the run sleeps for {duration_ms} ms")
        self.duration_ms = duration_ms


class RunWaitingError(SpoolError):
    """The run waits for an event (ctx.wait_for_event): it stops here and resumes later."""

    code = "RUN_WAITING"

    def __init__(self, event: str) -> None:
        super().__init__(f'the run waits for the event "{event}"')
        self.event = event


class RunThrottledError(SpoolError):
    """The run's rate limit token is not due yet: it stops here and resumes when it is."""

    code = "RUN_THROTTLED"

    def __init__(self, key: str, wait_ms: int) -> None:
        super().__init__(f'the rate limit "{key}" is due in {wait_ms} ms')
        self.key = key
        self.wait_ms = wait_ms


def is_run_stop(error: BaseException) -> bool:
    """Whether the error means "this run stops on this worker", not "it failed"."""
    return isinstance(
        error,
        LeaseLostError
        | WorkerStoppedError
        | RunSleepingError
        | RunWaitingError
        | RunThrottledError,
    )
