/**
 * Views — the document the web shell draws a declarative (A2UI) view with.
 *
 * A platform app with a UI and no tools. Its one resource is the renderer
 * document (`ui/`), which the shell mounts in a sandboxed frame of its own for
 * each call that names a view, and hands the layout and the result. The
 * document calls no tool and reads no resource, so this source has nothing
 * else to serve.
 *
 * It declares no placement and is a host document source
 * (`src/tools/host-document-sources.ts`), so it appears in no list of apps or
 * resources a model or a person sees.
 */

import type { EventSink } from "../../engine/types.ts";
import { MCP_APP_MIME_TYPE } from "../../tools/apps-extension.ts";
import { VIEWS_SOURCE_NAME } from "../../tools/host-document-sources.ts";
import { defineInProcessApp, type InProcessResource } from "../../tools/in-process-app.ts";
import type { McpSource } from "../../tools/mcp-source.ts";
import { loadViewsUi } from "./ui-resource.ts";

/** The renderer document's URI. The shell reads it as path `views/layout` of app `views`. */
export const VIEWS_RESOURCE_URI = `ui://${VIEWS_SOURCE_NAME}/layout`;

export function createViewsSource(eventSink: EventSink): McpSource {
  const resources = new Map<string, InProcessResource>([
    [VIEWS_RESOURCE_URI, { text: loadViewsUi, mimeType: MCP_APP_MIME_TYPE }],
  ]);
  return defineInProcessApp(
    { name: VIEWS_SOURCE_NAME, version: "1.0.0", tools: [], resources },
    eventSink,
  );
}
