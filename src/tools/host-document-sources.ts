/**
 * Sources that exist only to hold a document the host mounts itself.
 *
 * Such a source has no tools and no placement: the web shell reads its `ui://`
 * document by name and draws with it, and nothing else uses it. It is in every
 * workspace registry, because that is where the shell's resource read resolves
 * a source, but it is not an app. So everything that lists a workspace's apps
 * or its resources, for a model (`nb__status`) or for an MCP client (an
 * unscoped `resources/list`), leaves it out. A read that names its URI still
 * answers: that is how the shell gets the document.
 */

/** The source that serves the A2UI view renderer (`src/platform/views/`). */
export const VIEWS_SOURCE_NAME = "views";

export const HOST_DOCUMENT_SOURCES: ReadonlySet<string> = new Set([VIEWS_SOURCE_NAME]);

/** Whether a source (by name) only holds a document the host mounts. */
export function isHostDocumentSource(name: string): boolean {
  return HOST_DOCUMENT_SOURCES.has(name);
}
