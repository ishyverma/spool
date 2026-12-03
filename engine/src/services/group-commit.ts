/** What one item of a flushed batch came to. */
export type ItemOutcome<R> =
  { readonly ok: true; readonly value: R } | { readonly ok: false; readonly error: Error };

export interface GroupCommitOptions<T> {
  /** Items per flush at most. */
  readonly maxBatch: number;
  /** Flushes in progress at once at most; each holds one database connection. */
  readonly maxFlushes: number;
  /** Items with the same key never share a flush: they would race on the same rows. */
  readonly key: (item: T) => string;
}

interface Waiting<T, R> {
  readonly item: T;
  readonly resolve: (value: R) => void;
  readonly reject: (error: Error) => void;
}

/**
 * Group commit: items submitted while flushes are running wait and go out together in the
 * next flush, one transaction for many. There is no timer: a flush starts as soon as a slot
 * is free, so a lone item waits for nothing at light load and batches grow by themselves as
 * load rises. Each item settles with its own outcome; if the flush itself fails (the
 * transaction rolled back), every item in it fails with that error.
 */
export class GroupCommit<T, R> {
  readonly #queue: Waiting<T, R>[] = [];
  #flushing = 0;

  constructor(
    private readonly flush: (items: readonly T[]) => Promise<ItemOutcome<R>[]>,
    private readonly options: GroupCommitOptions<T>,
  ) {
    if (!Number.isInteger(options.maxBatch) || options.maxBatch < 1) {
      throw new RangeError("maxBatch must be a positive integer");
    }
    if (!Number.isInteger(options.maxFlushes) || options.maxFlushes < 1) {
      throw new RangeError("maxFlushes must be a positive integer");
    }
  }

  submit(item: T): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      this.#queue.push({ item, resolve, reject });
      this.#startFlushes();
    });
  }

  #startFlushes(): void {
    while (this.#flushing < this.options.maxFlushes && this.#queue.length > 0) {
      const batch = this.#takeBatch();
      this.#flushing++;
      void this.#run(batch).finally(() => {
        this.#flushing--;
        this.#startFlushes();
      });
    }
  }

  /** The oldest waiting items, at most maxBatch, at most one per key; the rest keep their order. */
  #takeBatch(): Waiting<T, R>[] {
    const batch: Waiting<T, R>[] = [];
    const keys = new Set<string>();
    for (let i = 0; i < this.#queue.length && batch.length < this.options.maxBatch;) {
      const waiting = this.#queue[i];
      if (waiting === undefined) break;
      const key = this.options.key(waiting.item);
      if (keys.has(key)) {
        i++;
        continue;
      }
      keys.add(key);
      batch.push(waiting);
      this.#queue.splice(i, 1);
    }
    return batch;
  }

  async #run(batch: readonly Waiting<T, R>[]): Promise<void> {
    let outcomes: ItemOutcome<R>[];
    try {
      outcomes = await this.flush(batch.map((w) => w.item));
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const waiting of batch) waiting.reject(failure);
      return;
    }
    for (const [index, waiting] of batch.entries()) {
      const outcome = outcomes[index];
      if (outcome === undefined) {
        waiting.reject(new Error("the flush returned no outcome for this item"));
      } else if (outcome.ok) {
        waiting.resolve(outcome.value);
      } else {
        waiting.reject(outcome.error);
      }
    }
  }
}
