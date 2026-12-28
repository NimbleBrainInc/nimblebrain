import { describe, expect, test } from "bun:test";
import {
  MAX_DELIVERY_OFFERS,
  parseDeliveryOffers,
} from "../../../src/connectors/catalog/delivery-offers.ts";
import { serverDetailToCatalogEntry } from "../../../src/connectors/catalog/projection.ts";
import type { ServerDetail } from "../../../src/connectors/catalog/server-detail.ts";
import type { HostManifestMeta } from "../../../src/connectors/runtime/types.ts";

const offer = {
  id: "email-me",
  label: "Email me the result",
  tool: "send_to_me",
  input: { subject: "{{task}}: {{headline}}", markdown_body: "{{output}}", link: "{{ link }}" },
};

function host(deliveries: unknown): HostManifestMeta {
  return { hostVersion: "1.0", deliveries } as HostManifestMeta;
}

describe("parseDeliveryOffers", () => {
  test("keeps a valid offer as declared", () => {
    expect(parseDeliveryOffers(host([offer]))).toEqual([offer]);
  });

  test("none declared, or not a list, is none", () => {
    expect(parseDeliveryOffers(undefined)).toEqual([]);
    expect(parseDeliveryOffers({ hostVersion: "1.0" })).toEqual([]);
    expect(parseDeliveryOffers(host({ id: "x" }))).toEqual([]);
  });

  test("drops an offer that names a qualified tool, a glob or no tool, and keeps the rest", () => {
    const parsed = parseDeliveryOffers(
      host([
        { ...offer, id: "a", tool: "other__send" },
        { ...offer, id: "b", tool: "send_*" },
        { ...offer, id: "c", tool: undefined },
        { ...offer, id: "d" },
      ]),
    );
    expect(parsed.map((o) => o.id)).toEqual(["d"]);
  });

  test("drops an input with an unknown placeholder or past 16 KiB", () => {
    expect(parseDeliveryOffers(host([{ ...offer, input: { to: "{{recipient}}" } }]))).toEqual([]);
    expect(
      parseDeliveryOffers(host([{ ...offer, input: { body: "x".repeat(17 * 1024) } }])),
    ).toEqual([]);
    expect(parseDeliveryOffers(host([{ ...offer, input: ["{{output}}"] }]))).toEqual([]);
  });

  test("checks a key's placeholders too", () => {
    expect(parseDeliveryOffers(host([{ ...offer, input: { "{{secret}}": "x" } }]))).toEqual([]);
  });

  test("drops a bad id, a blank label, and a repeated id after the first", () => {
    const parsed = parseDeliveryOffers(
      host([
        { ...offer, id: "Bad Id" },
        { ...offer, id: "blank", label: "  " },
        offer,
        { ...offer, label: "Second" },
      ]),
    );
    expect(parsed).toEqual([offer]);
  });

  test("bounds the label and description, and keeps at most eight", () => {
    const [one] = parseDeliveryOffers(
      host([{ ...offer, label: "L".repeat(100), description: `  ${"d".repeat(300)}  ` }]),
    );
    expect(one?.label.length).toBe(64);
    expect(one?.description?.length).toBe(200);
    const many = Array.from({ length: 12 }, (_, i) => ({ ...offer, id: `o${i}` }));
    expect(parseDeliveryOffers(host(many))).toHaveLength(MAX_DELIVERY_OFFERS);
  });

  test("copies the input, so the declaration cannot change it later", () => {
    const input = { body: "{{output}}" };
    const [one] = parseDeliveryOffers(host([{ ...offer, input }]));
    input.body = "changed";
    expect(one?.input).toEqual({ body: "{{output}}" });
  });
});

describe("a catalog entry's deliveries", () => {
  const detail = (block: Record<string, unknown>): ServerDetail =>
    ({
      name: "ai.example/mail",
      description: "Mail",
      version: "1.0.0",
      remotes: [{ type: "streamable-http", url: "https://mail.example.test/mcp" }],
      _meta: { "ai.nimblebrain/host": block },
    }) as ServerDetail;

  test("come from the host block, checked", () => {
    const entry = serverDetailToCatalogEntry(
      detail({ hostVersion: "1.0", deliveries: [offer, { ...offer, id: "x", tool: "a__b" }] }),
    );
    expect(entry?.deliveries).toEqual([offer]);
  });

  test("are absent when the block offers none", () => {
    expect(serverDetailToCatalogEntry(detail({ hostVersion: "1.0" }))?.deliveries).toBeUndefined();
  });
});
