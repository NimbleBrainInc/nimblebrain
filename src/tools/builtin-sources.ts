/**
 * The tool sources the kernel ships: `nb`, the identity sources, and the
 * platform apps the runtime adds at start. A call to any other source is a call
 * to a connector someone installed.
 *
 * One set, held by the runtime and handed to every sink that tells a connector
 * call from the kernel's own (telemetry, the usage ledger), so the two can
 * never disagree about which calls are a connector's.
 */
import { splitInnerToolName } from "../util/tool-name.ts";
import { IDENTITY_SOURCES } from "./identity-sources.ts";

export interface BuiltinSources {
  /** Add sources the runtime registers itself (the platform apps, at start). */
  add(names: Iterable<string>): void;
  /** Whether `source` is one the kernel ships. */
  has(source: string): boolean;
  /** Whether a call named `<source>__<tool>` goes to a connector. */
  isConnectorCall(name: string): boolean;
}

/** A set holding `nb` and the identity sources; the runtime adds the platform apps. */
export function createBuiltinSources(): BuiltinSources {
  const names = new Set<string>(["nb", ...IDENTITY_SOURCES]);
  return {
    add(more) {
      for (const name of more) names.add(name);
    },
    has(source) {
      return names.has(source);
    },
    isConnectorCall(name) {
      const { sourcePrefix: source, hasSeparator } = splitInnerToolName(name);
      return hasSeparator && source.length > 0 && !names.has(source);
    },
  };
}
