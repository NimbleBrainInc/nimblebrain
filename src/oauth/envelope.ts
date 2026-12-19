import { createHmac } from "node:crypto";

/**
 * Signed MAC envelope: a payload object serialized to a compact, URL-safe,
 * version-tagged wire and authenticated with an HMAC.
 *
 * Wire format:
 *
 *     v1.<base64url(payload)>.<base64url(mac)>
 *
 *     mac = HMAC-SHA256(key, "v1.<base64url(payload)>")
 *
 * The tenant-key mint request (`tenant-key-mint.ts`) rides it. The payload
 * schema, including any temporal fields, belongs to the caller.
 */

const ENVELOPE_VERSION = "v1";
const VERSION_PREFIX = `${ENVELOPE_VERSION}.`;

const MAX_PAYLOAD_BYTES = 1024;

/**
 * Tenant identifiers are interpolated into hostnames downstream. The regex
 * pins them to RFC 1123 §2.1 DNS label grammar (1–63 chars, leading letter,
 * alphanumeric or hyphen interior, trailing alphanumeric) so a payload cannot
 * smuggle path segments, ports, or percent-encoding into a host.
 */
export const ALLOWED_TID_PATTERN = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

export type EnvelopeFailureCode = "invalid_payload" | "invalid_tid";

export class EnvelopeError extends Error {
  readonly code: EnvelopeFailureCode;
  constructor(code: EnvelopeFailureCode) {
    super(`oauth envelope rejected: ${code}`);
    this.code = code;
    this.name = "EnvelopeError";
  }
}

/**
 * Detect placeholder/footgun key material (all 0x00 or all 0xff): no CSPRNG
 * output matches, so a key that does was never generated. Shared by every
 * key loader so the predicate has one source of truth.
 */
export function isUniformByte(buf: Buffer, byte: number): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== byte) return false;
  }
  return true;
}

/**
 * Serialize a payload object to the versioned wire
 * `v1.<b64url(json)>.<b64url(hmac)>`, with the HMAC taken over the
 * `v1.<b64url(json)>` prefix (NOT the raw JSON), so the version is bound into
 * the signature.
 *
 * Serialization + MAC only, never clock or field semantics. Throws
 * `invalid_payload` if the serialized payload exceeds the verifier's wire cap,
 * so an over-long payload fails at the signer rather than producing bytes every
 * peer refuses.
 */
export function signMacEnvelope(payload: object, tenantKey: Buffer): string {
  const payloadB64 = base64UrlEncode(Buffer.from(JSON.stringify(payload)));
  if (payloadB64.length > MAX_PAYLOAD_BYTES) {
    throw new EnvelopeError("invalid_payload");
  }
  const signed = `${VERSION_PREFIX}${payloadB64}`;
  const macB64 = base64UrlEncode(createHmac("sha256", tenantKey).update(signed).digest());
  return `${signed}.${macB64}`;
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64url");
}
