/**
 * The private tools' schemas: the TypeBox authoring source for the `$defs`
 * entries of every tool `contract.ts` marks private. Only the host calls them.
 *
 * `contracts/scripts/emit-contracts.ts` turns this file into JSON, and
 * `--check` fails when the committed document differs. Nothing at runtime
 * imports this file.
 *
 * The byte flow (CONTRACT.md §5): the host asks with `begin_load` whether a
 * file is held, streams the body to the upload URL when it is not, and calls
 * `complete_load`. The URL and the transfer follow the files contract's §7.
 *
 * Every private input and output is closed (host-context §9).
 */

import { type Static, Type } from "@sinclair/typebox";

const CLOSED = { additionalProperties: false } as const;

/** The latest an upload URL may expire, in seconds after it is issued (files contract §7). */
const MAX_UPLOAD_TTL_SECONDS = 900;
const MAX_URL_LENGTH = 4096;
const MAX_UPLOAD_HEADERS = 16;
/** An HTTP field name: an RFC 9110 token. */
const HEADER_NAME_PATTERN = "^[!#$%&'*+.^_`|~0-9A-Za-z-]+$";
/** An HTTP field value: visible ASCII, space, tab and obs-text; never CR, LF or NUL. */
const HEADER_VALUE_PATTERN = "^[\\t\\x20-\\x7e\\x80-\\xff]*$";

const LoadId = (description: string) => Type.String({ minLength: 1, maxLength: 512, description });

/** The file's bytes are held: there is nothing to send. */
const Held = Type.Object({ held: Type.Literal(true) }, CLOSED);

/** The file's bytes are not held: where the host sends them. */
const Opened = Type.Object(
  {
    held: Type.Literal(false),
    loadId: LoadId("Names this load to complete_load."),
    url: Type.String({
      minLength: 1,
      maxLength: MAX_URL_LENGTH,
      pattern: "^https?://",
      description:
        "Where the host PUTs the body. An absolute http(s) URL and a bearer capability: it MUST NOT appear in a public output, an error or a log (files contract §7).",
    }),
    method: Type.Literal("PUT"),
    headers: Type.Record(
      Type.String({ pattern: HEADER_NAME_PATTERN }),
      Type.String({ maxLength: 1024, pattern: HEADER_VALUE_PATTERN }),
      {
        additionalProperties: false,
        propertyNames: { minLength: 1, maxLength: 128 },
        maxProperties: MAX_UPLOAD_HEADERS,
        description: "Headers the host sends with the PUT, verbatim (files contract §7).",
      },
    ),
    expiresAt: Type.String({
      format: "date-time",
      description: `When the URL stops accepting a request (RFC 3339), on the implementation's own clock: at most ${MAX_UPLOAD_TTL_SECONDS} seconds after it was issued.`,
    }),
  },
  CLOSED,
);

/** Every private tool: name → input and output schema. */
export const PRIVATE_SCHEMAS = {
  begin_load: {
    input: Type.Object(
      {
        file: Type.Object(
          {
            id: Type.String({
              pattern: "^[a-z0-9][a-z0-9_-]{0,63}$",
              description: "The file's id, from its record.",
            }),
            filename: Type.String({ minLength: 1, maxLength: 255 }),
            mimeType: Type.String({ minLength: 1, maxLength: 255 }),
            size: Type.Integer({
              minimum: 0,
              description: "The body's exact length in bytes. The host sends exactly this many.",
            }),
          },
          CLOSED,
        ),
      },
      CLOSED,
    ),
    // Rooted at `type: object`, as MCP requires of an output schema.
    output: Type.Unsafe<Static<typeof Held> | Static<typeof Opened>>({
      type: "object",
      anyOf: [Held, Opened],
    }),
  },
  complete_load: {
    input: Type.Object({ loadId: LoadId("The loadId begin_load answered.") }, CLOSED),
    output: Held,
  },
  delete_workspace: {
    input: Type.Object({}, CLOSED),
    output: Type.Object(
      {
        removed: Type.Object(
          { bodies: Type.Integer({ minimum: 0 }) },
          {
            ...CLOSED,
            description:
              "The held bodies dropped, across every owner. Open loads and what was derived from a body go too and are not counted.",
          },
        ),
      },
      CLOSED,
    ),
  },
};
