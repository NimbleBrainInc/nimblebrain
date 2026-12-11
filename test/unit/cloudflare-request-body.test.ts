import { describe, expect, it } from "bun:test";
import { cloudflareRequestBody } from "../../src/model/cloudflare-request-body.ts";

describe("cloudflareRequestBody", () => {
  it("joins an all-text user message's parts into one string", () => {
    const body = cloudflareRequestBody({
      model: "@cf/openai/gpt-oss-120b",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "<runtime-context>…</runtime-context>" },
            { type: "text", text: "Check the workspace." },
          ],
        },
      ],
    });
    expect(body.messages).toEqual([
      { role: "user", content: "<runtime-context>…</runtime-context>\n\nCheck the workspace." },
    ]);
    expect(body.model).toBe("@cf/openai/gpt-oss-120b");
  });

  it("keeps a user message with an image as parts", () => {
    const message = {
      role: "user",
      content: [
        { type: "text", text: "What is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
      ],
    };
    expect(cloudflareRequestBody({ messages: [message] }).messages).toEqual([message]);
  });

  it("sends a tool-calling assistant message without text as an empty string", () => {
    const toolCalls = [
      { id: "c1", type: "function", function: { name: "nb__status", arguments: "{}" } },
    ];
    const body = cloudflareRequestBody({
      messages: [
        { role: "assistant", content: null, tool_calls: toolCalls },
        { role: "assistant", content: "done" },
      ],
    });
    expect(body.messages).toEqual([
      { role: "assistant", content: "", tool_calls: toolCalls },
      { role: "assistant", content: "done" },
    ]);
  });

  it("leaves system, tool and string messages as they are", () => {
    const messages = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "hi" },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ];
    expect(cloudflareRequestBody({ messages }).messages).toEqual(messages);
  });
});
