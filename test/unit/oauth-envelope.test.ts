import { describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import {
  ALLOWED_TID_PATTERN,
  EnvelopeError,
  isUniformByte,
  signMacEnvelope,
} from "../../src/oauth/envelope.ts";

const KEY = randomBytes(32);

describe("signMacEnvelope", () => {
  test("wire format is v1.<b64url(payload)>.<b64url(mac)>", () => {
    const wire = signMacEnvelope({ a: 1 }, KEY);
    const parts = wire.split(".");
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe("v1");
    expect(parts[1]).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(parts[2]).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(parts[1] as string, "base64url").toString("utf8"))).toEqual({
      a: 1,
    });
  });

  test("the MAC covers the version prefix and the encoded payload", () => {
    const wire = signMacEnvelope({ a: 1 }, KEY);
    const [version, payloadB64, macB64] = wire.split(".");
    const expected = createHmac("sha256", KEY).update(`${version}.${payloadB64}`).digest();
    expect(Buffer.from(macB64 as string, "base64url").equals(expected)).toBe(true);
  });

  test("a different key yields a different MAC", () => {
    const a = signMacEnvelope({ a: 1 }, KEY).split(".")[2];
    const b = signMacEnvelope({ a: 1 }, randomBytes(32)).split(".")[2];
    expect(a).not.toBe(b);
  });

  test("an oversize payload fails at the signer with invalid_payload", () => {
    try {
      signMacEnvelope({ big: "x".repeat(2048) }, KEY);
      throw new Error("expected signMacEnvelope to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(EnvelopeError);
      expect((err as EnvelopeError).code).toBe("invalid_payload");
    }
  });
});

describe("ALLOWED_TID_PATTERN", () => {
  test("pins to RFC 1123 DNS label grammar", () => {
    for (const ok of ["tenant-a", "tenant-c", "tenant-b", "client-7", "a", "a1b2c3", "ab"]) {
      expect(ALLOWED_TID_PATTERN.test(ok)).toBe(true);
    }
    for (const bad of [
      "",
      "1starts-with-digit",
      "-leading-dash",
      "UPPER",
      "has.dot",
      "has/slash",
      "trailing-",
      "../../etc/passwd",
    ]) {
      expect(ALLOWED_TID_PATTERN.test(bad)).toBe(false);
    }
  });
});

describe("isUniformByte", () => {
  test("flags all-0x00 and all-0xff keys", () => {
    expect(isUniformByte(Buffer.alloc(32, 0), 0)).toBe(true);
    expect(isUniformByte(Buffer.alloc(32, 0xff), 0xff)).toBe(true);
  });

  test("a single differing byte is not uniform", () => {
    const nearZero = Buffer.alloc(32, 0);
    nearZero[7] = 0x42;
    expect(isUniformByte(nearZero, 0)).toBe(false);
  });
});
