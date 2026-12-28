import { A2uiSurface, MarkdownContext, type ReactCatalogComponent } from "@a2ui/react";
import { MessageProcessor, type SurfaceModel } from "@a2ui/web_core/v1_0";
import { Component, type ReactNode } from "react";
import { buildCatalogs, type CatalogHost } from "./catalogs.ts";
import { A2UI_VERSION, type HydrationReport, hydrate, type MessageSink } from "./hydrate.ts";
import { renderViewMarkdown } from "./markdown.ts";

/** What a view needs from the frame it is drawn in. */
export interface ViewHost extends CatalogHost {
  /** A control raised an action that would be sent to the server. Nothing is sent. */
  actionRefused(): void;
}

/** One tool result's view: the surfaces its messages made, ready to draw. */
export interface View {
  /** The catalogs this view's processor registered, by id. */
  catalogIds: string[];
  surfaces: SurfaceModel<ReactCatalogComponent>[];
  report: HydrationReport;
  dispose(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Build the view of one tool result. Each result gets a processor of its own,
 * so a surface belongs to the call that made it and no result can change
 * another's.
 *
 * Messages are applied one at a time. The processor validates each against
 * its catalog and applies it or reports why not, so a message that fails is
 * skipped and the ones after it still apply.
 *
 * The processor's action handler is where an `event` action would leave for
 * the server. A view sends nothing back, so the handler only tells the host to
 * say so. A `functionCall` action never reaches it: it runs here, in the
 * catalog's own function.
 */
export function createView(result: unknown, host: ViewHost): View {
  const processor = new MessageProcessor<ReactCatalogComponent>(
    buildCatalogs(host),
    () => host.actionRefused(),
    { version: A2UI_VERSION },
  );
  const sink: MessageSink = {
    apply(message) {
      if (!isRecord(message)) return "not a message";
      if (message.version !== A2UI_VERSION) return `not an A2UI ${A2UI_VERSION} message`;
      const [error] = processor.processMessagesWithErrors([message]);
      return error ? (error.error.message ?? "refused") : undefined;
    },
    surfaceIds: () => [...processor.getSurfaces().keys()],
  };
  const report = hydrate(result, sink);
  return {
    catalogIds: processor.catalogs.map((catalog) => catalog.id),
    surfaces: [...processor.getSurfaces().values()],
    report,
    dispose: () => processor.dispose(),
  };
}

/** A surface that throws while drawing shows a note; the other surfaces still draw. */
class SurfaceBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render(): ReactNode {
    if (this.state.failed) return <p className="nb-view-note">This view could not be drawn.</p>;
    return this.props.children;
  }
}

/** The id A2UI gives the component a surface is drawn from. */
const ROOT_COMPONENT_ID = "root";

/**
 * Draws a view's surfaces, in the order their messages created them. A surface
 * draws from its `root` component, and a view is whole once its result is
 * applied, so a surface without one has nothing to draw. When no surface can
 * draw, the person is told, in place of an empty frame.
 */
export function ViewSurfaces({ view }: { view: View }): ReactNode {
  const drawable = view.surfaces.filter(
    (surface) => surface.componentsModel.get(ROOT_COMPONENT_ID) !== undefined,
  );
  if (drawable.length === 0) {
    return <p className="nb-view-note">This view could not be drawn.</p>;
  }
  return (
    <MarkdownContext.Provider value={renderViewMarkdown}>
      {drawable.map((surface) => (
        <section key={surface.id} className="nb-view-surface" data-surface={surface.id}>
          <SurfaceBoundary>
            <A2uiSurface surface={surface} />
          </SurfaceBoundary>
        </section>
      ))}
    </MarkdownContext.Provider>
  );
}
