import { describe, expect, it } from "bun:test";
import { render } from "@testing-library/react";
import { MessageList } from "../src/components/MessageList.tsx";
import type { ChatMessage } from "../src/hooks/chat-store.ts";

/**
 * The "Try again" control must track whether a retry can actually replay, not
 * merely whether a message carries an error. A turn settled from disk has no
 * captured send params, so the store reports `canRetry: false` and the panel
 * passes no `onRetry` — a button rendered there would silently do nothing.
 *
 * This locks the component half of that contract (`ChatSnapshot.canRetry` is
 * covered in chat-store.test.ts). Note it does not exercise the ternaries in
 * Chat.tsx / ChatChrome.tsx that connect the two.
 */

const erroredMsg: ChatMessage = {
  role: "assistant",
  content: "",
  error: "This response was interrupted and never finished.",
};

function button(container: HTMLElement, label: string): HTMLButtonElement | null {
  for (const b of Array.from(container.getElementsByTagName("button"))) {
    if (b.textContent?.includes(label)) return b as HTMLButtonElement;
  }
  return null;
}
const retryButton = (container: HTMLElement) => button(container, "Try again");

describe("MessageList retry affordance", () => {
  it("omits the retry button when no onRetry is supplied", () => {
    const { container } = render(
      <MessageList
        messages={[erroredMsg]}
        isStreaming={false}
        streamingState={null}
        displayDetail="balanced"
      />,
    );
    // The written explanation is the headline, not a collapsed detail, and the
    // generic "you can try again" copy is gone along with the button.
    expect(container.textContent).toContain("This response was interrupted and never finished.");
    expect(container.textContent).not.toContain("You can try again");
    expect(container.getElementsByTagName("details")).toHaveLength(0);
    expect(retryButton(container)).toBeNull();
  });

  it("renders the retry button when onRetry is supplied", () => {
    const { container } = render(
      <MessageList
        messages={[erroredMsg]}
        isStreaming={false}
        streamingState={null}
        displayDetail="balanced"
        onRetry={() => {}}
      />,
    );
    expect(retryButton(container)).not.toBeNull();
  });

  it("offers no retry for a missing or rejected model key and shows the fix as the headline", () => {
    const authMsg: ChatMessage = {
      role: "assistant",
      content: "",
      error:
        "The model provider has no valid API key. Set one for anthropic and restart NimbleBrain.",
      errorCode: "model_auth_failed",
    };
    const { container } = render(
      <MessageList
        messages={[authMsg]}
        isStreaming={false}
        streamingState={null}
        displayDetail="balanced"
        onRetry={() => {}}
      />,
    );
    expect(container.textContent).toContain("Set one for anthropic and restart");
    expect(container.textContent).not.toContain("You can try again");
    expect(container.getElementsByTagName("details")).toHaveLength(0);
    expect(retryButton(container)).toBeNull();
  });

  it("offers no retry when the agent does not offer the conversation's model", () => {
    const { container } = render(
      <MessageList
        messages={[
          {
            role: "assistant",
            content: "",
            error:
              'Claude Code does not offer model "openai:gpt-5". Start a new conversation to pick a model it offers.',
            errorCode: "agent_model_unavailable",
          },
        ]}
        isStreaming={false}
        streamingState={null}
        displayDetail="balanced"
        onRetry={() => {}}
      />,
    );
    expect(container.textContent).toContain("Start a new conversation");
    expect(retryButton(container)).toBeNull();
  });

  it("offers no retry for a budget the installation has no gateway to hold", () => {
    const { container } = render(
      <MessageList
        messages={[
          {
            role: "assistant",
            content: "",
            error:
              "This run has a spend budget (spend accounts), and this installation has no model gateway to hold it. Configure execution.modelGateway, or remove the budget.",
            errorCode: "budget_needs_gateway",
          },
        ]}
        isStreaming={false}
        streamingState={null}
        displayDetail="balanced"
        onRetry={() => {}}
      />,
    );
    expect(container.textContent).toContain("Configure execution.modelGateway");
    expect(retryButton(container)).toBeNull();
  });

  it("offers no retry for a request too large for the model and shows the fix as the headline", () => {
    const { container } = render(
      <MessageList
        messages={[
          {
            role: "assistant",
            content: "",
            error:
              "This request is too large for the model provider, often because of large attachments or a long conversation. Remove attachments or start a new conversation.",
            errorCode: "model_request_too_large",
          },
        ]}
        isStreaming={false}
        streamingState={null}
        displayDetail="balanced"
        onRetry={() => {}}
      />,
    );
    expect(container.textContent).toContain("Remove attachments or start a new conversation");
    expect(retryButton(container)).toBeNull();
  });

  it.each([
    ["model_unavailable", 'The provider does not serve the model "openai:gpt-5"'],
    ["agent_model_unavailable", 'Claude Code does not offer model "openai:gpt-5".'],
  ])("offers a new chat, and no retry, for %s", (errorCode, error) => {
    let opened = 0;
    const { container } = render(
      <MessageList
        messages={[{ role: "assistant", content: "", error, errorCode }]}
        isStreaming={false}
        streamingState={null}
        displayDetail="balanced"
        onRetry={() => {}}
        onNewChat={() => {
          opened++;
        }}
      />,
    );
    expect(container.textContent).toContain(error);
    expect(container.getElementsByTagName("details")).toHaveLength(0);
    expect(retryButton(container)).toBeNull();
    button(container, "New chat")?.click();
    expect(opened).toBe(1);
  });

  it("offers no new chat for a failure another conversation would meet as well", () => {
    const { container } = render(
      <MessageList
        messages={[
          {
            role: "assistant",
            content: "",
            error: "The model provider has no valid API key.",
            errorCode: "model_auth_failed",
          },
        ]}
        isStreaming={false}
        streamingState={null}
        displayDetail="balanced"
        onNewChat={() => {}}
      />,
    );
    expect(button(container, "New chat")).toBeNull();
  });

  it("keeps a captured error in Details when no retry is on offer", () => {
    const raw = '{"error":{"type":"internal","trace":"at Object.<anonymous>"}}';
    const { container } = render(
      <MessageList
        messages={[{ role: "assistant", content: "", error: raw, errorCode: "engine_error" }]}
        isStreaming={false}
        streamingState={null}
        displayDetail="balanced"
      />,
    );
    const details = container.getElementsByTagName("details");
    expect(details).toHaveLength(1);
    expect(details[0]?.textContent).toContain(raw);
    const outside = (container.textContent ?? "").replace(details[0]?.textContent ?? "", "");
    expect(outside).toContain("Something went wrong with this response.");
    expect(outside).not.toContain("trace");
    expect(outside).not.toContain("try again");
  });

  it("offers a retry for a rate-limited model call", () => {
    const { container } = render(
      <MessageList
        messages={[
          {
            role: "assistant",
            content: "",
            error: "The model provider is rate-limiting requests. Try again in a moment.",
            errorCode: "model_rate_limited",
          },
        ]}
        isStreaming={false}
        streamingState={null}
        displayDetail="balanced"
        onRetry={() => {}}
      />,
    );
    expect(retryButton(container)).not.toBeNull();
  });
});
