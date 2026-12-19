/** What the person is told when a view's control would have sent something. */
export const ACTION_NOTICE_TEXT = "Nothing was sent. This view only shows results.";

const NOTICE_CLASS = "nb-view-notice";
const NOTICE_MS = 4000;
const GAP_PX = 6;

export interface ActionNotice {
  /** Show the notice beside the control the person last used. */
  show(): void;
  dispose(): void;
}

/**
 * A view draws and sends nothing back, so a control whose action is an event
 * has nowhere to send it. The person still acted, so they are told, where they
 * acted: a short status line under the control (above it when there is no room
 * below), gone after a few seconds.
 *
 * The control is whatever the person last clicked, changed or pressed a key in.
 * The listeners capture at the document, so the target is known before the
 * component's own handler raises the action.
 */
export function createActionNotice(doc: Document): ActionNotice {
  let anchor: Element | null = null;
  let notice: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const remember = (event: Event): void => {
    const target = event.composedPath()[0] ?? event.target;
    anchor = target instanceof Element ? target : null;
  };
  const events = ["click", "change", "keydown"];
  for (const type of events) doc.addEventListener(type, remember, true);

  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    notice?.remove();
    notice = null;
  };

  return {
    show() {
      clear();
      const view = doc.defaultView;
      const el = doc.createElement("div");
      el.className = NOTICE_CLASS;
      el.setAttribute("role", "status");
      el.textContent = ACTION_NOTICE_TEXT;
      doc.body.appendChild(el);
      notice = el;

      const rect = anchor?.isConnected ? anchor.getBoundingClientRect() : undefined;
      const scrollX = view?.scrollX ?? 0;
      const scrollY = view?.scrollY ?? 0;
      const pageHeight = doc.documentElement.scrollHeight;
      const pageWidth = doc.documentElement.clientWidth;
      const below = (rect?.bottom ?? 0) + scrollY + GAP_PX;
      const above = (rect?.top ?? 0) + scrollY - GAP_PX - el.offsetHeight;
      const top = below + el.offsetHeight > pageHeight && above >= 0 ? above : below;
      const left = Math.max(0, Math.min((rect?.left ?? 0) + scrollX, pageWidth - el.offsetWidth));
      el.style.top = `${top}px`;
      el.style.left = `${left}px`;

      timer = setTimeout(clear, NOTICE_MS);
    },
    dispose() {
      clear();
      for (const type of events) doc.removeEventListener(type, remember, true);
    },
  };
}
