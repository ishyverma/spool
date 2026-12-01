import { createHash, timingSafeEqual } from "node:crypto";
import { Code, ConnectError, type Interceptor } from "@connectrpc/connect";

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

/**
 * Requires `authorization: Bearer <key>` on every call. Comparing fixed-length digests in
 * constant time reveals neither the key's content nor its length through timing.
 */
export function requireApiKey(apiKey: string): Interceptor {
  const expected = digest(apiKey);
  return (next) => (request) => {
    const header = request.header.get("authorization") ?? "";
    const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    if (!timingSafeEqual(digest(presented), expected)) {
      throw new ConnectError("missing or invalid API key", Code.Unauthenticated);
    }
    return next(request);
  };
}
