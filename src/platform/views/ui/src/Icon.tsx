import type { ReactA2uiComponentProps } from "@a2ui/react";
import type { ReactNode } from "react";
import icons from "./icons.json";

/**
 * The basic catalog's `Icon`, drawn as an inline SVG path. The reference
 * component draws a named icon as a ligature of an icon font, and the view's
 * frame loads no font, so each name's path comes from `icons.json`
 * (`bun run gen:icons`). A layout's own `svgPath` is drawn as given: a path's
 * data cannot load or run anything.
 */

const PATHS: Record<string, string> = icons;

interface IconProps {
  name?: string | { svgPath?: string };
  accessibility?: { label?: string; description?: string };
}

/** The path data of an `Icon`'s `name`, or `undefined` for a name with no glyph. */
export function iconPathFor(name: IconProps["name"]): string | undefined {
  if (typeof name === "string") return Object.hasOwn(PATHS, name) ? PATHS[name] : undefined;
  return typeof name?.svgPath === "string" ? name.svgPath : undefined;
}

export function IconView({
  props,
  accessibilityRef,
}: ReactA2uiComponentProps<IconProps>): ReactNode {
  // `accessibilityRef` puts the layout's label on the element. An icon with
  // none is decoration, and is hidden from assistive technology.
  const labelled = Boolean(props.accessibility?.label || props.accessibility?.description);
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: `accessibilityRef` sets the layout's label on this element, and an icon without one is hidden.
    <svg
      ref={accessibilityRef}
      className="nb-icon"
      viewBox="0 0 24 24"
      role={labelled ? "img" : undefined}
      aria-hidden={labelled ? undefined : true}
      data-icon={typeof props.name === "string" ? props.name : "path"}
    >
      <path d={iconPathFor(props.name) ?? ""} />
    </svg>
  );
}
