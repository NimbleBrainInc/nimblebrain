/**
 * The `Table` catalog document: the source `schemas/a2ui/catalogs/table/v1/catalog.json`
 * is written from (`bun run gen:table-catalog`). The renderer builds its
 * validation from this object, so a layout is checked against the document
 * that is published.
 */

export const TABLE_CATALOG_ID =
  "https://schemas.nimblebrain.ai/a2ui/catalogs/table/v1/catalog.json";

export const TABLE_CATALOG_DOCUMENT = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: TABLE_CATALOG_ID,
  protocolVersion: "1.0",
  title: "NimbleBrain Table Catalog",
  description:
    "Catalog for showing records as a table in A2UI surfaces. Declares the Table component: a header row and one row per record.",
  catalogId: TABLE_CATALOG_ID,
  components: {
    Table: {
      type: "object",
      description:
        "Shows an array of records as a table with a header row. Cell values are shown as text.",
      properties: {
        component: {
          const: "Table",
        },
        rows: {
          $ref: "common_types.json#/$defs/DynamicValue",
          description:
            "The records to show: an array of objects, one per row, usually bound to the data model.",
        },
        columns: {
          type: "array",
          description:
            "The columns to show, in order. When absent, the columns are the keys of the first row.",
          items: {
            type: "object",
            properties: {
              key: {
                type: "string",
                description: "The key of each row's value for this column.",
              },
              label: {
                type: "string",
                description: "The header text. Defaults to the key.",
              },
              align: {
                type: "string",
                enum: ["left", "center", "right"],
                description:
                  "How the column's cells are aligned. Defaults to right for a column of numbers and left otherwise.",
              },
            },
            required: ["key"],
            additionalProperties: false,
          },
        },
      },
      required: ["component", "rows"],
    },
  },
  $defs: {
    anyComponent: {
      oneOf: [
        {
          $ref: "#/components/Table",
        },
      ],
      discriminator: {
        propertyName: "component",
      },
    },
    anyFunction: {
      not: {},
    },
  },
};

/** The bytes of the published document. */
export function serializeTableCatalog(): string {
  return `${JSON.stringify(TABLE_CATALOG_DOCUMENT, null, 2)}\n`;
}
