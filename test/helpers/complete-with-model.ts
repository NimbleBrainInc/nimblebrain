import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { Complete } from "../../src/history/completion.ts";
import { tokenUsageFromV4 } from "../../src/usage/types.ts";

/**
 * A `Complete` answered by one `doGenerate` of a fake model, for tests of the
 * door's model work (titles, summaries) that script the answer as a model's.
 * The runtime runs that work as an internal run on an agent runtime
 * (`src/runtime/aux-run.ts`); this stands in for the run.
 */
export function completeWithModel(model: LanguageModelV4): Complete {
  return async ({ system, text, maxOutputTokens, signal }) => {
    const result = await model.doGenerate({
      prompt: [
        { role: "system", content: system },
        { role: "user", content: [{ type: "text", text }] },
      ],
      maxOutputTokens,
      abortSignal: signal,
    });
    const block = result.content.find((b) => b.type === "text");
    return {
      text: block?.type === "text" ? block.text : "",
      usage: tokenUsageFromV4(result.usage),
    };
  };
}
