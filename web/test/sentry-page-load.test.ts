// ---------------------------------------------------------------------------
// The page-load transaction Sentry sends, end to end: the real browser SDK and
// its tracing integration under `initSentry`, with only the transport replaced.
//
// The SDK reads the page's address when the page load starts, before the shell
// removes `?ask=` from it, so the prompt has to be scrubbed from what is sent.
// ---------------------------------------------------------------------------

import { afterEach, expect, spyOn, test } from "bun:test";
import * as Sentry from "@sentry/react";
import { initSentry } from "../src/sentry";
import { happyDomWindow } from "./setup";

const PAGE = "https://app.example/w/abc/";
const ADDRESS = `${PAGE}?ask=private+brief#private-part`;

afterEach(async () => {
  await Sentry.close();
  window.__NB_CONFIG__ = undefined;
  happyDomWindow.happyDOM.setURL("http://localhost");
});

test("a page load on an ?ask= link sends no part of its query or fragment", async () => {
  const sent: string[] = [];
  happyDomWindow.happyDOM.setURL(ADDRESS);
  // The browser names a navigation's timing entry with the page's full address.
  const navigation = {
    name: ADDRESS,
    entryType: "navigation",
    startTime: 0,
    duration: 30,
    requestStart: 10,
    responseStart: 20,
    responseEnd: 30,
    toJSON: () => ({}),
  };
  const entries = spyOn(performance, "getEntries").mockReturnValue([navigation]);
  window.__NB_CONFIG__ = {
    sentry: { dsn: "https://key@sentry.example/1", tracesSampleRate: 1 },
  };

  initSentry({
    ...Sentry,
    init: (options) =>
      Sentry.init({
        ...options,
        transport: (transportOptions) =>
          Sentry.createTransport(transportOptions, async ({ body }) => {
            sent.push(typeof body === "string" ? body : new TextDecoder().decode(body));
            return { statusCode: 200 };
          }),
      }),
  });
  const pageLoad = Sentry.getActiveSpan();
  Sentry.startInactiveSpan({
    name: "GET /v1/search",
    attributes: { url: "/v1/search?q=private", "http.query": "?q=private" },
  }).end();
  pageLoad?.end();
  await Sentry.flush();
  entries.mockRestore();

  const transaction = sent.find((body) => body.includes('"type":"transaction"')) ?? "";
  // What the SDK recorded is there, so the absence below is the scrub's doing.
  expect(transaction).toContain(`"url.full":"${PAGE}"`);
  expect(transaction).toContain(`"description":"${PAGE}"`);
  expect(transaction).toContain('"url":"/v1/search"');
  expect(transaction).not.toContain("private");
});
