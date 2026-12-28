import { connect } from "@nimblebrain/synapse";
import { createRoot } from "react-dom/client";
import "./index.css";
import { createActionNotice } from "./notice.ts";
import { themeChanged } from "./theme.ts";
import { createView, type View, ViewSurfaces } from "./view.tsx";

/**
 * The view renderer's document. It is an MCP App that calls no tool and reads
 * no resource: the host sends it one tool result
 * (`ui/notifications/tool-result`), and it draws the view that result names.
 * The frame's height follows the content (`autoResize`), and the host's theme
 * arrives as CSS variables the bridge writes on the document root.
 */

const container = document.getElementById("root");
if (!container) throw new Error("The renderer document has no #root.");
const root = createRoot(container);
const notice = createActionNotice(document);

let current: View | undefined;
let openLink: (url: string) => void = () => {};

function show(result: unknown): void {
  current?.dispose();
  current = createView(result, {
    openLink: (url) => openLink(url),
    actionRefused: () => notice.show(),
  });
  for (const reason of current.report.skipped) console.warn(`[view] skipped ${reason}`);
  root.render(<ViewSurfaces view={current} />);
}

const app = await connect({
  name: "views",
  version: "1.0.0",
  autoResize: true,
  on: {
    "tool-result": (data: { raw: unknown }) => show(data.raw),
    "theme-changed": () => themeChanged(),
  },
});
openLink = (url) => app.openLink(url);
// The handshake applied the host's theme; a chart drawn before it redraws in it.
themeChanged();
