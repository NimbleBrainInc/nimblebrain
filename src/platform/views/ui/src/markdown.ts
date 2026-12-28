import { renderMarkdown } from "@a2ui/markdown-it";
import type { MarkdownRenderer } from "@a2ui/web_core/v1_0";

/** Elements that fetch, embed or style from a URL. None is part of the catalog's Markdown. */
const DROPPED = "img, picture, source, video, audio, iframe, object, embed, link, style, svg, form";

/** Attributes that can name a URL or carry CSS that names one. */
const URL_ATTRIBUTES = ["href", "src", "srcset", "poster", "background", "style", "action"];

/**
 * The Markdown renderer of the basic catalog's `Text`: the reference renderer's
 * sanitized HTML, less everything that would load from the network or leave
 * the view. The catalog's Markdown has no images and no links, so an image
 * becomes its alternative text and a link its own text.
 *
 * The HTML is parsed into a `<template>`, whose content is inert: nothing in it
 * loads while it is edited.
 */
export const renderViewMarkdown: MarkdownRenderer = async (markdown, options) => {
  const template = document.createElement("template");
  template.innerHTML = await renderMarkdown(markdown, options);
  for (const element of template.content.querySelectorAll(DROPPED)) {
    element.replaceWith(element.getAttribute("alt") ?? "");
  }
  for (const link of template.content.querySelectorAll("a")) {
    link.replaceWith(...link.childNodes);
  }
  for (const element of template.content.querySelectorAll("*")) {
    for (const name of URL_ATTRIBUTES) element.removeAttribute(name);
  }
  return template.innerHTML;
};
