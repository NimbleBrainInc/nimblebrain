/**
 * The A2UI `VegaChart` catalog document, v1, as the standard publishes it. The
 * renderer builds its validation from this object and draws the component
 * itself (`VegaChart.tsx`).
 */

export const VEGA_CHART_CATALOG_ID =
  "https://a2ui.org/specification/v1_0/catalogs/vegachart/catalog.json";

export const VEGA_CHART_CATALOG_DOCUMENT = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: VEGA_CHART_CATALOG_ID,
  protocolVersion: "1.0",
  title: "A2UI VegaChart Catalog",
  description:
    "Catalog for rendering Vega and Vega-Lite charts in A2UI surfaces. Declares the VegaChart component for displaying interactive data visualizations from Vega-Lite JSON specifications.",
  catalogId: VEGA_CHART_CATALOG_ID,
  components: {
    VegaChart: {
      type: "object",
      description: "Displays a Vega or Vega-Lite chart.",
      properties: {
        component: {
          const: "VegaChart",
        },
        spec: {
          $ref: "common_types.json#/$defs/DynamicValue",
          description: "The Vega-Lite spec to render as a JSON object.",
        },
        height: {
          $ref: "common_types.json#/$defs/DynamicNumber",
          description: "Optional height of the chart in pixels. Defaults to 290.",
        },
      },
      required: ["component", "spec"],
    },
  },
  $defs: {
    anyComponent: {
      oneOf: [
        {
          $ref: "#/components/VegaChart",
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
