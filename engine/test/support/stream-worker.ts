import {
  create,
  fromJson,
  type JsonObject,
  type JsonValue,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { ConnectError, createClient, type Transport } from "@connectrpc/connect";
import {
  ConnectRequestSchema,
  WorkerService,
  type ConnectRequest,
  type ConnectResponse,
  type HelloSchema,
} from "@spool/proto/spool/v1/workers_pb";
import { Channel } from "../../src/transport/channel.js";
import { waitFor } from "./wait.js";

type Kind = NonNullable<ConnectResponse["kind"]["case"]>;
type Values = { [C in Kind]: Extract<ConnectResponse["kind"], { case: C }>["value"] };
type ValueOf<K extends Kind> = Values[K];
type RequestInit = MessageInitShape<typeof ConnectRequestSchema>;

export const json = (value: JsonValue) => fromJson(ValueSchema, value);

/** The value of a response if it is of the given kind. */
function valueOf<K extends Kind>(response: ConnectResponse, kind: K): ValueOf<K> | undefined {
  const { kind: oneof } = response;
  if (oneof.case !== kind) return undefined;
  // TypeScript cannot narrow a oneof by a generic case; the check above makes this true.
  return oneof.value as ValueOf<K>;
}

export interface StreamOutcome {
  /** Undefined when the stream ended cleanly. */
  readonly error: ConnectError | undefined;
}

/**
 * Drives one worker stream from a test: send requests, and wait for responses by kind or
 * by request id. Every response is kept in order so tests can assert on the full history.
 */
export class StreamWorker {
  readonly responses: ConnectResponse[] = [];
  readonly ended: Promise<StreamOutcome>;
  readonly #requests = new Channel<ConnectRequest>();
  readonly #abort = new AbortController();
  readonly #consumed = new Set<ConnectResponse>();
  #nextRequestId = 1n;
  #isEnded = false;

  /** `hello: null` opens the stream without a hello, to test the protocol rules. */
  constructor(
    transport: Transport,
    hello: (MessageInitShape<typeof HelloSchema> & { workerId: string }) | null,
  ) {
    const client = createClient(WorkerService, transport);
    if (hello !== null) {
      this.send({ kind: { case: "hello", value: { workflows: ["w"], ...hello } } });
    }
    this.ended = (async (): Promise<StreamOutcome> => {
      try {
        for await (const response of client.connect(this.#requests, {
          signal: this.#abort.signal,
        })) {
          this.responses.push(response);
        }
        return { error: undefined };
      } catch (error) {
        return { error: ConnectError.from(error) };
      } finally {
        this.#isEnded = true;
      }
    })();
  }

  get isEnded(): boolean {
    return this.#isEnded;
  }

  send(request: RequestInit): void {
    this.#requests.push(create(ConnectRequestSchema, request));
  }

  pull(count: number): void {
    this.send({ kind: { case: "pull", value: { count } } });
  }

  /** The next response of this kind not yet returned by an earlier call. */
  async next<K extends Kind>(
    kind: K,
    matches: (value: ValueOf<K>) => boolean = () => true,
    timeoutMs?: number,
  ): Promise<ValueOf<K>> {
    let found: { response: ConnectResponse; value: ValueOf<K> } | undefined;
    await waitFor(
      () => {
        for (const response of this.responses) {
          const value = valueOf(response, kind);
          if (value !== undefined && !this.#consumed.has(response) && matches(value)) {
            found = { response, value };
            return true;
          }
        }
        return this.#isEnded;
      },
      `a ${kind} response`,
      timeoutMs,
    );
    if (found === undefined) throw new Error(`stream ended before a ${kind} response arrived`);
    this.#consumed.add(found.response);
    return found.value;
  }

  /** Every task received so far. */
  tasks(): ValueOf<"task">[] {
    return this.responses.flatMap((r) => valueOf(r, "task") ?? []);
  }

  report(step: {
    taskId: bigint;
    attempt: number;
    seq: number;
    name: string;
    output: JsonValue;
    durationMs?: number;
  }) {
    const requestId = this.#nextRequestId++;
    this.send({
      kind: {
        case: "step",
        value: { ...step, requestId, durationMs: step.durationMs ?? 0, output: json(step.output) },
      },
    });
    return this.reply(requestId);
  }

  failStep(failure: {
    taskId: bigint;
    attempt: number;
    seq: number;
    name: string;
    error?: { type: string; message: string };
    retryable?: boolean;
    maxAttempts?: number;
  }) {
    const requestId = this.#nextRequestId++;
    this.send({
      kind: {
        case: "stepFailure",
        value: {
          error: { type: "Error", message: "boom" },
          retryable: true,
          maxAttempts: 3,
          durationMs: 5,
          ...failure,
          requestId,
        },
      },
    });
    return this.reply(requestId);
  }

  sleep(sleep: {
    taskId: bigint;
    attempt: number;
    seq: number;
    name?: string;
    durationMs: bigint;
  }) {
    const requestId = this.#nextRequestId++;
    this.send({ kind: { case: "sleep", value: { name: "(sleep)", ...sleep, requestId } } });
    return this.reply(requestId);
  }

  waitForEvent(wait: {
    taskId: bigint;
    attempt: number;
    seq: number;
    eventName: string;
    match: JsonObject;
    timeoutMs: bigint;
    name?: string;
  }) {
    const requestId = this.#nextRequestId++;
    this.send({
      kind: {
        case: "waitForEvent",
        value: { name: `(wait:${wait.eventName})`, ...wait, requestId },
      },
    });
    return this.reply(requestId);
  }

  throttle(throttle: {
    taskId: bigint;
    attempt: number;
    seq: number;
    key: string;
    cost?: number;
    name?: string;
  }) {
    const requestId = this.#nextRequestId++;
    this.send({
      kind: {
        case: "throttle",
        value: { name: `(rate:${throttle.key})`, cost: 1, ...throttle, requestId },
      },
    });
    return this.reply(requestId);
  }

  complete(completion: { taskId: bigint; attempt: number; output: JsonValue }) {
    const requestId = this.#nextRequestId++;
    this.send({
      kind: {
        case: "completion",
        value: { ...completion, requestId, output: json(completion.output) },
      },
    });
    return this.reply(requestId);
  }

  heartbeat(leases: { taskId: bigint; attempt: number }[]) {
    const requestId = this.#nextRequestId++;
    this.send({ kind: { case: "heartbeat", value: { requestId, leases } } });
    return this.next("heartbeatAck", (ack) => ack.requestId === requestId);
  }

  /** The ack or failure answering a request. */
  async reply(requestId: bigint): Promise<ConnectResponse["kind"]> {
    let found: ConnectResponse | undefined;
    await waitFor(
      () => {
        found = this.responses.find(
          (r) =>
            (r.kind.case === "ack" || r.kind.case === "failure") &&
            r.kind.value.requestId === requestId,
        );
        return found !== undefined || this.#isEnded;
      },
      `the reply to request ${String(requestId)}`,
    );
    if (found === undefined) throw new Error("stream ended before the reply arrived");
    return found.kind;
  }

  /** Half-closes: the worker sends nothing more, as on a clean shutdown. */
  finish(): void {
    this.#requests.close();
  }

  /** Drops the connection, as a crashed or cut-off worker would. */
  async disconnect(): Promise<void> {
    this.#abort.abort();
    await this.ended;
  }
}
