import { Code, ConnectError, type Interceptor } from "@connectrpc/connect";
import type { Logger } from "pino";
import { DatabaseUnavailableError, OverloadedError, SpoolError } from "../domain/errors.js";

/** Carries a SpoolError's stable code, such as LEASE_LOST or STEP_MISMATCH. */
export const ERROR_CODE_HEADER = "spool-error-code";

const wireCodes: Readonly<Record<string, Code>> = {
  INVALID_ARGUMENT: Code.InvalidArgument,
  IDEMPOTENCY_CONFLICT: Code.AlreadyExists,
  LEASE_LOST: Code.FailedPrecondition,
  STEP_MISMATCH: Code.FailedPrecondition,
  TOO_MANY_STREAMS: Code.ResourceExhausted,
  TRANSACTION_CONFLICT: Code.Aborted,
  RUN_NOT_FOUND: Code.NotFound,
  RUN_NOT_FINISHED: Code.FailedPrecondition,
};

/**
 * Converts any error into one that is safe to send: known errors keep their message and
 * stable code, anything else is logged here and sent as a bare INTERNAL, because its
 * message may contain SQL, internals or payload data.
 */
export function toConnectError(error: unknown, logger: Logger, procedure: string): ConnectError {
  if (error instanceof ConnectError) return error;
  if (error instanceof DatabaseUnavailableError) {
    // An outage, not a bug: a warning, and a code clients know to retry.
    logger.warn({ err: error, procedure }, "database unavailable");
    return new ConnectError(error.message, Code.Unavailable, {
      [ERROR_CODE_HEADER]: error.code,
    });
  }
  if (error instanceof OverloadedError) {
    // Connect sends this as HTTP 429; the header tells plain HTTP clients when to retry.
    return new ConnectError(error.message, Code.ResourceExhausted, {
      "retry-after": String(error.retryAfterSeconds),
      [ERROR_CODE_HEADER]: error.code,
    });
  }
  if (error instanceof SpoolError) {
    // Several codes share a Connect code; the header lets clients tell them apart.
    return new ConnectError(error.message, wireCodes[error.code] ?? Code.Internal, {
      [ERROR_CODE_HEADER]: error.code,
    });
  }
  logger.error({ err: error, procedure }, "unhandled error in handler");
  return new ConnectError("internal error", Code.Internal);
}

export interface WireFailure {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

/**
 * The same rules for one failed request inside a stream, which answers with a message
 * instead of ending the stream.
 */
export function toFailure(error: unknown, logger: Logger, procedure: string): WireFailure {
  if (error instanceof SpoolError) {
    if (error instanceof DatabaseUnavailableError) {
      logger.warn({ err: error, procedure }, "database unavailable");
    }
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  logger.error({ err: error, procedure }, "unhandled error in handler");
  return { code: "INTERNAL", message: "internal error", retryable: false };
}

/**
 * Applies toConnectError to every unary call. Streaming handlers raise errors while their
 * response is iterated, after this returns, so they apply it themselves.
 */
export function errorBoundary(logger: Logger): Interceptor {
  return (next) => async (request) => {
    try {
      return await next(request);
    } catch (error) {
      throw toConnectError(error, logger, request.method.name);
    }
  };
}
