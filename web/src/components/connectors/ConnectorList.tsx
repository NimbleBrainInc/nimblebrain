import type { InstalledConnector } from "../../api/client";

/**
 * A connector's status in a list row. Only non-ready states say anything, so
 * a clean row stays clean. Action verbs lead the user to the right next step:
 *
 *   needs_setup + missingOAuthClient → "Set up"
 *   not_connected → "Not signed in" (neutral — at rest, nothing is broken)
 *   needs_auth → "Reconnect" (a working connection broke)
 *   failed → "Failed" (no verb — admin investigates on the detail page)
 *   connecting / starting → "Connecting…" (no verb, no chevron action)
 *
 * Returns `null` for the ready state so the row renders without any status
 * block: "this one's fine, nothing to do." The Plugins page shows a plugin's
 * servers with these words.
 */
export interface ConnectorStatusSummary {
  label: string;
  tone: string;
  dot: boolean;
  dotColor: string;
}

export function connectorStatusSummary(
  status: InstalledConnector["status"],
  missingOAuthClient?: boolean,
): ConnectorStatusSummary | null {
  switch (status) {
    case "ready":
      return null;
    case "needs_setup": {
      const verb = missingOAuthClient ? "Set up" : "Configure";
      return { label: verb, tone: "text-warning", dot: true, dotColor: "bg-warning" };
    }
    case "not_connected":
      return {
        label: "Not signed in",
        tone: "text-muted-foreground",
        dot: true,
        dotColor: "bg-muted-foreground/50",
      };
    case "needs_auth":
      return { label: "Reconnect", tone: "text-warning", dot: true, dotColor: "bg-warning" };
    case "connecting":
    case "starting":
      return {
        label: "Connecting…",
        tone: "text-muted-foreground",
        dot: true,
        dotColor: "bg-primary animate-pulse",
      };
    case "failed":
      return { label: "Failed", tone: "text-destructive", dot: true, dotColor: "bg-destructive" };
  }
}
