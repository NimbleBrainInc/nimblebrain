import { describe, expect, it } from "bun:test";
import { watchGatewayProviders } from "../../../src/runtime/model-gateway-providers.ts";
import { createFakeClock } from "../../../src/scheduling/fake-clock.ts";
import { createScheduler } from "../../../src/scheduling/scheduler.ts";

const GATEWAY = "http://model-gateway.test/";
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** A gateway fetch that answers each call from `answers` in turn (the last repeats). */
function gatewayAnswering(answers: (() => Response)[]) {
  const urls: string[] = [];
  const credentials: (string | null)[] = [];
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    urls.push(String(input instanceof Request ? input.url : input));
    credentials.push(new Headers(init?.headers).get("authorization"));
    const answer = answers[Math.min(urls.length - 1, answers.length - 1)];
    return answer ? answer() : new Response(null, { status: 500 });
  }) as typeof globalThis.fetch;
  return { fetch, urls, credentials };
}

/** A started scheduler on a fake clock, and the times (from its start) of each ask. */
function watching(answers: (() => Response)[]) {
  const clock = createFakeClock();
  const t0 = clock.now();
  const scheduler = createScheduler({ clock });
  scheduler.start();
  const gw = gatewayAnswering(answers);
  const asked: number[] = [];
  const fetch = ((...args: Parameters<typeof globalThis.fetch>) => {
    asked.push(clock.now() - t0);
    return gw.fetch(...args);
  }) as typeof globalThis.fetch;
  let minted = 0;
  const credential = () => `ask-${++minted}`;
  const watch = watchGatewayProviders({ url: GATEWAY, credential }, scheduler, { clock, fetch });
  return { clock, scheduler, watch, urls: gw.urls, credentials: gw.credentials, asked };
}

describe("watchGatewayProviders", () => {
  it("asks the gateway at once, with a credential of its own, and keeps the providers the runtime knows", async () => {
    const { clock, watch, urls, credentials, scheduler } = watching([
      () => Response.json({ providers: ["anthropic", "google", "mistral"] }),
    ]);
    await clock.flush();
    expect(watch.served()).toEqual(["anthropic", "google"]);
    expect(urls).toEqual(["http://model-gateway.test/providers"]);
    expect(credentials).toEqual(["Bearer ask-1"]);
    expect(scheduler.status()[0]).toMatchObject({ name: "gateway.providers", exclusive: false });
    await scheduler.stop(0);
  });

  it("knows nothing until the gateway answers, retrying after 2 s, then twice the last wait", async () => {
    const { clock, watch, asked, scheduler } = watching([
      () => new Response(null, { status: 503 }),
      () => Response.json({ unexpected: true }),
      () => new Response(null, { status: 502 }),
      () => Response.json({ providers: ["openai"] }),
    ]);
    await clock.flush();
    expect(watch.served()).toBeUndefined();
    await clock.advance(14 * SECOND);
    expect(asked).toEqual([0, 2 * SECOND, 6 * SECOND, 14 * SECOND]);
    expect(watch.served()).toEqual(["openai"]);
    await scheduler.stop(0);
  });

  it("caps the retry wait at five minutes", async () => {
    const { clock, asked, scheduler } = watching([() => new Response(null, { status: 503 })]);
    await clock.advance(20 * MINUTE);
    const gaps = asked.slice(1).map((at, i) => at - (asked[i] ?? 0));
    expect(gaps.slice(0, 8)).toEqual([2, 4, 8, 16, 32, 64, 128, 256].map((s) => s * SECOND));
    expect(gaps.slice(8).every((gap) => gap === 5 * MINUTE)).toBe(true);
    await scheduler.stop(0);
  });

  it("stops asking once stopped", async () => {
    const { clock, watch, urls, scheduler } = watching([() => new Response(null, { status: 503 })]);
    await clock.flush();
    await watch.stop();
    await clock.advance(10 * MINUTE);
    expect(urls).toHaveLength(1);
    expect(watch.served()).toBeUndefined();
    await scheduler.stop(0);
  });

  it("learns that the gateway enforces grants only when it says so", async () => {
    const answers = [
      () => Response.json({ providers: ["anthropic"], grants: true }),
      () => Response.json({ providers: ["anthropic"] }),
      () => Response.json({ providers: ["anthropic"], grants: "yes" }),
    ];
    const watches = answers.map((answer) => watching([answer]));
    expect(watches.map((w) => w.watch.enforcesGrants())).toEqual([false, false, false]);
    for (const w of watches) await w.clock.flush();
    expect(watches.map((w) => w.watch.enforcesGrants())).toEqual([true, false, false]);
    for (const w of watches) await w.scheduler.stop(0);
  });

  it("asks again every minute, and learns a change the gateway made after the runtime started", async () => {
    const { clock, watch, asked, scheduler } = watching([
      () => Response.json({ providers: ["anthropic"] }),
      () => Response.json({ providers: ["anthropic", "openai"], grants: true }),
    ]);
    await clock.flush();
    expect(watch.enforcesGrants()).toBe(false);
    await clock.advance(MINUTE);
    expect(asked).toEqual([0, MINUTE]);
    expect(watch.enforcesGrants()).toBe(true);
    expect(watch.served()).toEqual(["anthropic", "openai"]);
    await scheduler.stop(0);
  });

  it("keeps the last answer while the gateway cannot be reached", async () => {
    const { clock, watch, asked, scheduler } = watching([
      () => Response.json({ providers: ["anthropic"], grants: true }),
      () => new Response(null, { status: 503 }),
    ]);
    await clock.advance(MINUTE + 6 * SECOND);
    expect(asked).toEqual([0, MINUTE, MINUTE + 2 * SECOND, MINUTE + 6 * SECOND]);
    expect(watch.served()).toEqual(["anthropic"]);
    expect(watch.enforcesGrants()).toBe(true);
    await scheduler.stop(0);
  });
});
