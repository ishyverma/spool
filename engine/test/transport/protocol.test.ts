import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { detectProtocol, HTTP2_PREFACE } from "../../src/transport/protocol.js";

const bytes = (text: string) => Buffer.from(text, "latin1");

describe("detectProtocol", () => {
  it("recognises the HTTP/2 preface, alone or followed by frames", () => {
    expect(detectProtocol(HTTP2_PREFACE)).toBe("http2");
    expect(detectProtocol(Buffer.concat([HTTP2_PREFACE, bytes("\x00\x00\x12\x04")]))).toBe("http2");
  });

  it("waits while the bytes so far are a prefix of the preface", () => {
    for (let length = 0; length < HTTP2_PREFACE.length; length++) {
      expect(detectProtocol(HTTP2_PREFACE.subarray(0, length))).toBe("undecided");
    }
  });

  it.each(["GET / HTTP/1.1\r\n", "POST /x HTTP/1.1\r\n", "PUT /", "PATCH /", "PRIX", "OPTIONS *"])(
    "treats %j as HTTP/1.1",
    (request) => {
      expect(detectProtocol(bytes(request))).toBe("http1");
    },
  );

  it("decides HTTP/1.1 within three bytes for any HTTP method", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Z]{3,10} \/\S* HTTP\/1\.[01]\r\n$/), (line) => {
        fc.pre(!line.startsWith("PRI "));
        expect(detectProtocol(bytes(line).subarray(0, 3))).toBe("http1");
      }),
    );
  });

  it("never calls a non-preface byte sequence HTTP/2", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 24, maxLength: 64 }), (data) => {
        fc.pre(!Buffer.from(data).subarray(0, 24).equals(HTTP2_PREFACE));
        expect(detectProtocol(data)).toBe("http1");
      }),
    );
  });

  it("handles a view into a larger buffer", () => {
    const shared = Buffer.concat([bytes("junk"), HTTP2_PREFACE]);

    expect(detectProtocol(shared.subarray(4))).toBe("http2");
  });
});
