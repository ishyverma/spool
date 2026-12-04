from __future__ import annotations

import random
from dataclasses import dataclass


@dataclass(frozen=True)
class Backoff:
    """Delays between reconnects and between resends of a request."""

    #: The first delay is drawn from [0, base_ms).
    base_ms: int = 100
    #: No delay exceeds this.
    cap_ms: int = 5000

    def delay(self, attempt: int, rng: random.Random | None = None) -> float:
        """Seconds to wait before try `attempt` (from 0), with full jitter: a uniform draw
        from [0, min(cap, base * 2^attempt)), so workers that lost the engine together do
        not all come back together."""
        ceiling = min(self.cap_ms, self.base_ms << min(attempt, 62))
        draw = rng.random() if rng is not None else random.random()
        return draw * ceiling / 1000
