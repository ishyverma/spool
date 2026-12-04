from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from .context import Context

WorkflowFunction = Callable[[Context, Any], Awaitable[Any]]


@dataclass(frozen=True)
class Workflow:
    """A named workflow: an async function of the context and the run's input (JSON)."""

    name: str
    fn: WorkflowFunction


def workflow(name: str) -> Callable[[WorkflowFunction], Workflow]:
    """Declares a workflow under the name runs are triggered with::

        @workflow("research-agent")
        async def research(ctx: Context, input: dict[str, Any]) -> str:
            plan = await ctx.step("plan", lambda: make_plan(input["topic"]))
            ...

    The input is whatever JSON the run was triggered with; its type is not checked.
    """
    if not name:
        raise ValueError("a workflow needs a name")

    def define(fn: WorkflowFunction) -> Workflow:
        return Workflow(name=name, fn=fn)

    return define
