/** The datasets contract the kernel consumes (`contracts/datasets/CONTRACT.md`), by its permanent name. */
export const DATASETS_CONTRACT = "ai.nimblebrain.datasets";

/**
 * How much of a table's text reaches a model that reads the file, while a datasets
 * implementation is bound: enough rows to see its layout, the title lines and the
 * header among them. A larger table is shown this much, with advice to query it,
 * because an answer worked out from text costs every row and is added up by the model.
 */
export const TABLE_PREVIEW_BYTES = 8 * 1024;
