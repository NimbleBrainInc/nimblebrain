/**
 * Upload URLs (CONTRACT.md §5, as the files contract's §7): each a bearer capability that accepts
 * only a PUT of one load's body.
 *
 * A URL is `<origin>/t/<loadId>.<secret>`: the load's id (128 random bits) finds the grant, and
 * `secret` (256 random bits, base64url) is compared with the text issued, in constant time. The
 * text is compared, not its decoded bytes, since a decoder reads other spellings to the same
 * bytes. Grants live in this process only. Every request that is not a live grant's PUT is
 * answered alike: 404, empty, no CORS headers. Nothing here logs a request, so a token never
 * reaches a log.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import type { Held, OpenLoad } from "./held.ts";

const PREFIX = "/t/";
/** The address the listener binds, explicitly (files contract §7, a local implementation). */
const HOST = "127.0.0.1";

const NOT_FOUND = () => new Response(null, { status: 404 });

export class Transfers {
  readonly #secrets = new Map<string, { secret: Buffer; load: OpenLoad }>();
  readonly #held: Held;
  readonly #now: () => number;
  readonly #listener: ReturnType<typeof Bun.serve>;

  /** Listens on a loopback port the OS picks, for bodies of at most `maxFileBytes`. */
  constructor(held: Held, now: () => number, maxFileBytes: number) {
    this.#held = held;
    this.#now = now;
    this.#listener = Bun.serve({
      hostname: HOST,
      port: 0,
      idleTimeout: 0,
      // One byte over, so a body too long is read far enough to be refused here as 413.
      maxRequestBodySize: maxFileBytes + 1,
      fetch: (req) => this.#handle(req),
      error: NOT_FOUND,
    });
  }

  issue(load: OpenLoad): string {
    const secret = randomBytes(32).toString("base64url");
    this.#secrets.set(load.loadId, { secret: Buffer.from(secret), load });
    return `http://${HOST}:${this.#listener.port}${PREFIX}${load.loadId}.${secret}`;
  }

  /** Forget the grants of loads that are over. */
  sweep(): void {
    for (const [id, { load }] of this.#secrets) if (!this.#isLive(load)) this.#secrets.delete(id);
  }

  stop(): void {
    this.#listener.stop(true);
  }

  #isLive(load: OpenLoad): boolean {
    const open = this.#held.load(load, load.loadId);
    return open !== undefined && !open.completed && load.expiresAt > this.#now();
  }

  #loadFor(pathname: string): OpenLoad | null {
    const [id, given, ...rest] = pathname.slice(PREFIX.length).split(".");
    const grant = pathname.startsWith(PREFIX) && id ? this.#secrets.get(id) : undefined;
    if (!grant || given === undefined || rest.length > 0) return null;
    const bytes = Buffer.from(given);
    if (bytes.length !== grant.secret.length || !timingSafeEqual(bytes, grant.secret)) return null;
    return this.#isLive(grant.load) ? grant.load : null;
  }

  async #handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const load = url.search === "" && req.method === "PUT" ? this.#loadFor(url.pathname) : null;
    return load ? this.#store(load, req) : NOT_FOUND();
  }

  /**
   * Stream the body beside its final name, at most the declared size, then rename it there: a
   * body is stored whole or not at all, and the last one stored wins. A load forgotten while its
   * body arrives takes what arrived with it at once, however long the sender holds the request.
   */
  async #store(load: OpenLoad, req: Request): Promise<Response> {
    const partial = `${load.path}.${randomBytes(8).toString("hex")}`;
    const fd = openSync(partial, "w");
    const body = req.body?.getReader();
    let arriving = true;
    const end = () => {
      if (!arriving) return;
      arriving = false;
      closeSync(fd);
      rmSync(partial, { force: true });
      body?.cancel().catch(() => {});
    };
    load.forgotten.signal.addEventListener("abort", end, { once: true });
    let written = 0;
    try {
      for (;;) {
        const chunk = await body?.read();
        if (!arriving) return NOT_FOUND();
        if (!chunk || chunk.done) break;
        written += chunk.value.byteLength;
        if (written > load.size) return new Response(null, { status: 413 });
        writeSync(fd, chunk.value);
      }
      // The load may have been completed while its body arrived.
      const open = this.#held.load(load, load.loadId);
      if (!open || open.completed) return NOT_FOUND();
      renameSync(partial, load.path);
      return new Response(null, { status: 204 });
    } finally {
      load.forgotten.signal.removeEventListener("abort", end);
      end();
    }
  }
}
