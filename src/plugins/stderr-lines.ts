/**
 * A bound server's stderr, line by line, through the runtime's logger.
 *
 * A plugin's stderr is its log. Inherited raw it bypasses `log.*` (no JSON, no
 * service, no level), so the kernel reads it as a stream and logs each line with the
 * source name the kernel gives the server. A line is cut at {@link STDERR_LINE_MAX}
 * characters and the rest of it dropped, so at most one partial line is ever held: a
 * server that writes without a newline cannot grow the kernel's memory.
 */

import { StringDecoder } from "node:string_decoder";
import { log } from "../observability/log.ts";
import { runDetached } from "../runtime/request-context.ts";

/** The longest stderr line logged whole; the rest of a longer line is dropped. */
export const STDERR_LINE_MAX = 4_096;

/** What a line cut at {@link STDERR_LINE_MAX} ends with. */
export const STDERR_TRUNCATED = " [truncated]";

/** Something that emits byte or text chunks and ends: a child's stderr. */
export interface ChunkStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
}

/**
 * Call `onLine` with each line `stream` emits, without its line ending, each at most
 * `max` characters (a longer one cut, with {@link STDERR_TRUNCATED}, and the rest of
 * it dropped). Empty lines are skipped. A last line with no newline is emitted at the end.
 */
export function forEachLine(
  stream: ChunkStream,
  onLine: (line: string) => void,
  max = STDERR_LINE_MAX,
): void {
  const decoder = new StringDecoder("utf8");
  let partial = "";
  let dropping = false;
  const emit = (line: string) => {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (text.length > 0) onLine(text);
  };
  /** Add to the line being read, cutting it once it passes `max`. */
  const append = (part: string) => {
    if (dropping) return;
    partial += part;
    if (partial.length <= max) return;
    emit(`${partial.slice(0, max)}${STDERR_TRUNCATED}`);
    partial = "";
    dropping = true;
  };
  /** A newline ends the line, cut or not. */
  const endLine = () => {
    if (!dropping) emit(partial);
    partial = "";
    dropping = false;
  };
  const take = (text: string) => {
    const parts = text.split("\n");
    parts.forEach((part, i) => {
      append(part);
      if (i < parts.length - 1) endLine();
    });
  };
  stream.on("data", (chunk) => take(typeof chunk === "string" ? chunk : decoder.write(chunk)));
  stream.on("end", () => {
    take(decoder.end());
    if (!dropping) emit(partial);
    partial = "";
  });
}

/**
 * Log each line of a bound server's stderr as `info`, with `source` (the kernel's name
 * for the server, never the plugin's). Each line is logged outside any request and
 * trace, since a process restarted inside one request writes for every request after it.
 */
export function logStderr(stream: ChunkStream, source: string): void {
  forEachLine(stream, (line) => runDetached(() => log.info(line, { source })));
}
