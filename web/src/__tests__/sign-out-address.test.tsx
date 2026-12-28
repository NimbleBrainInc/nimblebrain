// ---------------------------------------------------------------------------
// The address after a session ends.
//
// Sign-in returns to the page in the address bar. A session that ran out must
// therefore leave it alone, so the person comes back to where they were, and a
// sign-out they asked for must not, so the next person starts at `/`. This
// mounts the real App over a stubbed server.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, expect, test } from "bun:test";
import { defineHappyDomErrorClasses } from "../../test/happy-dom";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

defineHappyDomErrorClasses();

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { act } = await import("react");
const { App } = await import("../App");
const { callToolWithoutWorkspace } = await import("../api/client");

const PAGE = "/profile/general?item=1";
const originalFetch = globalThis.fetch;
let signedIn = true;
let root: ReturnType<typeof ReactDOMClient.createRoot>;
let container: HTMLDivElement;

const BOOTSTRAP = {
  user: {
    id: "usr_1",
    email: "user@example.com",
    displayName: "User",
    orgRole: "member",
    preferences: {},
  },
  workspaces: [],
  config: { chat: false, configuredProviders: [], newConversationModel: "" },
  version: "0.0.0",
};

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

beforeEach(async () => {
  signedIn = true;
  sessionStorage.clear();
  // A redirect just came back: Login settles on its button instead of leaving the page.
  sessionStorage.setItem("nb-sign-in-redirected-at", String(Date.now()));
  window.history.replaceState({}, "", PAGE);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/v1/auth/logout")) signedIn = false;
    if (!signedIn) return new Response("{}", { status: 401 });
    if (url.endsWith("/v1/bootstrap")) return Response.json(BOOTSTRAP);
    if (url.includes("/shell")) return Response.json({ placements: [] });
    return Response.json({ content: [], isError: false });
  }) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = ReactDOMClient.createRoot(container);
  await act(async () => root.render(React.createElement(App)));
  await settle();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  globalThis.fetch = originalFetch;
  window.history.replaceState({}, "", "/");
});

const address = () => `${window.location.pathname}${window.location.search}`;

test("a session that ran out keeps the page", async () => {
  expect(container.textContent).not.toContain("Sign In");
  signedIn = false;
  await act(async () => {
    await callToolWithoutWorkspace("nb", "status", {}).catch(() => {});
  });
  await settle();
  expect(container.textContent).toContain("Sign In");
  expect(address()).toBe(PAGE);
});

test("signing out starts the next sign-in at /", async () => {
  const account = container.querySelector<HTMLButtonElement>('[aria-label^="Account"]');
  await act(async () => account?.click());
  await settle();
  const signOut = [...document.querySelectorAll<HTMLButtonElement>("button, [role=menuitem]")].find(
    (el) => el.textContent?.trim() === "Sign out",
  );
  if (!signOut) throw new Error("no Sign out in the account menu");
  await act(async () => signOut.click());
  await settle();
  expect(container.textContent).toContain("Sign In");
  expect(address()).toBe("/");
});
