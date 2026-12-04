"""A worker process for the crash test: each step appends `seq key` to a ledger file, and
with SPOOL_BLOCK_AT set, the step at that seq writes its line and then hangs, until the
test kills the process."""

from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from spool import Context, Worker, workflow

LEDGER = Path(os.environ["SPOOL_LEDGER"])
BLOCK_AT = int(os.environ.get("SPOOL_BLOCK_AT", "-1"))


def append(line: str) -> None:
    with LEDGER.open("a") as file:
        file.write(f"{line}\n")


@workflow("ledger")
async def ledger(ctx: Context, input: dict[str, Any]) -> int:
    def effect(seq: int) -> Callable[[], Awaitable[int]]:
        async def run() -> int:
            append(f"{seq} {ctx.idempotency_key}")
            if seq == BLOCK_AT:
                await asyncio.Event().wait()
            return seq

        return run

    total = 0
    for seq in range(int(input["steps"])):
        total += await ctx.step(f"s{seq}", effect(seq))
    return total


async def main() -> None:
    worker = Worker(
        url=os.environ["SPOOL_URL"],
        api_key=os.environ["SPOOL_API_KEY"],
        workflows=[ledger],
        queue=os.environ["SPOOL_QUEUE"],
    )
    async with worker:
        await asyncio.Event().wait()


if __name__ == "__main__":
    asyncio.run(main())
