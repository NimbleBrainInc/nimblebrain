import { useEffect, useState } from "react";
import { readResource } from "../api/client";
import type { ToolResultForUI } from "../hooks/chat-store";
import {
  LAYOUT_RENDERER_APP,
  LAYOUT_RENDERER_URI,
  layoutMessages,
  layoutUris,
  resultForRenderer,
} from "../lib/layout-view";
import { InlineAppView } from "./InlineAppView";

export interface InlineLayoutViewProps {
  /** The server whose tool named the layout. A layout is read from it and no other. */
  server: string;
  resourceUri: string;
  toolResult: { tool: string; result?: ToolResultForUI };
}

/**
 * A call's layout view: the layouts read from the tool's server, drawn by the host's
 * renderer in a frame that loads no remote image. When a layout does not read, this
 * draws nothing and the call shows its text.
 */
export function InlineLayoutView({ server, resourceUri, toolResult }: InlineLayoutViewProps) {
  const [result, setResult] = useState<ToolResultForUI | null>(null);
  const { tool, result: callResult } = toolResult;

  useEffect(() => {
    let cancelled = false;
    setResult(null);
    (async () => {
      try {
        const messages = [];
        for (const uri of layoutUris(resourceUri, callResult)) {
          const text = (await readResource(server, uri)).contents[0]?.text;
          if (typeof text !== "string") return;
          messages.push(...layoutMessages(text));
        }
        if (!cancelled) setResult(resultForRenderer(callResult, messages));
      } catch {
        // The server is gone or the layout no longer reads: the call's text stands.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [server, resourceUri, callResult]);

  if (!result) return null;
  return (
    <InlineAppView
      appName={LAYOUT_RENDERER_APP}
      resourceUri={LAYOUT_RENDERER_URI}
      toolResult={{ tool, result }}
      remoteImages={false}
    />
  );
}
