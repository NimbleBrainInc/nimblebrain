import { useHostContext } from "@nimblebrain/synapse/react";
import { useMemo } from "react";
import { readOffers } from "./lib/deliveries.ts";
import type { DeliveryOffer } from "./types.ts";

/**
 * The deliveries the host says the workspace's connectors offer (the
 * `deliveries` host-context key), kept current by `host-context-changed`.
 * Undefined when the host sends no list.
 */
export function useOffers(): DeliveryOffer[] | undefined {
  const raw = useHostContext<{ deliveries?: unknown }>().deliveries;
  return useMemo(() => readOffers(raw), [raw]);
}
