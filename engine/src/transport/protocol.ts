/** Every HTTP/2 connection without TLS begins with these 24 bytes (RFC 9113, section 3.4). */
export const HTTP2_PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "latin1");

export type Protocol = "http1" | "http2" | "undecided";

/**
 * Classifies a connection from its first bytes. No HTTP/1.x request line starts with
 * "PRI", so the bytes stop matching the preface within three bytes for HTTP/1.1.
 */
export function detectProtocol(firstBytes: Uint8Array): Protocol {
  const compared = Math.min(firstBytes.length, HTTP2_PREFACE.length);
  const matches = Buffer.from(firstBytes.buffer, firstBytes.byteOffset, compared).equals(
    HTTP2_PREFACE.subarray(0, compared),
  );
  if (!matches) return "http1";
  return firstBytes.length >= HTTP2_PREFACE.length ? "http2" : "undecided";
}
