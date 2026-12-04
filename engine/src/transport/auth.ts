import { createHash, timingSafeEqual } from "node:crypto";
import { Code, ConnectError, type Interceptor } from "@connectrpc/connect";

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

/**
 * Requires `authorization: Bearer <key>` on every call. Comparing fixed-length digests in
 * constant time reveals neither the key's content nor its length through timing.
 */
export function requireApiKey(apiKey: string): Interceptor {
  const authorized = bearerCheck(apiKey);
  return (next) => (request) => {
    if (!authorized(request.header.get("authorization") ?? undefined)) {
      throw new ConnectError("missing or invalid API key", Code.Unauthenticated);
    }
    return next(request);
  };
}

/** Whether an `authorization` header carries the key, compared as above. */
export function bearerCheck(apiKey: string): (header: string | undefined) => boolean {
  const expected = digest(apiKey);
  return (header) => {
    const value = header ?? "";
    const presented = value.startsWith("Bearer ") ? value.slice("Bearer ".length) : "";
    return timingSafeEqual(digest(presented), expected);
  };
}
