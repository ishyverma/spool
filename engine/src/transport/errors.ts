import { Code, ConnectError, type Interceptor } from "@connectrpc/connect";
import type { Logger } from "pino";
import { DatabaseUnavailableError, OverloadedError, SpoolError } from "../domain/errors.js";

const wireCodes: Readonly<Record<string, Code>> = {
  INVALID_ARGUMENT: Code.InvalidArgument,
  IDEMPOTENCY_CONFLICT: Code.AlreadyExists,
  LEASE_LOST: Code.FailedPrecondition,
};

/**
 * Converts every error leaving a handler into one that is safe to send: known errors keep
 * their message, anything else is logged here and sent as a bare INTERNAL, because its
 * message may contain SQL, internals or payload data.
 *
 * Covers unary calls; errors raised while a streaming response is iterated need their own
 * handling when streams are added.
 */
export function errorBoundary(logger: Logger): Interceptor {
  return (next) => async (request) => {
    try {
      return await next(request);
    } catch (error) {
      if (error instanceof ConnectError) throw error;
      if (error instanceof DatabaseUnavailableError) {
        // An outage, not a bug: a warning, and a code clients know to retry.
        logger.warn({ err: error, procedure: request.method.name }, "database unavailable");
        throw new ConnectError(error.message, Code.Unavailable);
      }
      if (error instanceof OverloadedError) {
        // Connect sends this as HTTP 429; the header tells plain HTTP clients when to retry.
        throw new ConnectError(error.message, Code.ResourceExhausted, {
          "retry-after": String(error.retryAfterSeconds),
        });
      }
      if (error instanceof SpoolError) {
        throw new ConnectError(error.message, wireCodes[error.code] ?? Code.Internal);
      }
      logger.error({ err: error, procedure: request.method.name }, "unhandled error in handler");
      throw new ConnectError("internal error", Code.Internal);
    }
  };
}
