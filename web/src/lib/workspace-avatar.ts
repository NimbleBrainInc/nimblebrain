// ---------------------------------------------------------------------------
// workspace-avatar — deterministic letter+color avatar for a workspace
//
// Stub. Workspaces don't carry a user-customizable avatar yet; for now we
// derive a stable visual identity from the workspace id (color) and name
// (letter). When the schema gains an optional `avatar` override, callers
// should prefer it and fall back to this computation when absent.
//
// Determinism is the point: the same workspace id always picks the same
// color across reloads / devices / sessions, so the sidebar's visual
// hierarchy is consistent without per-user state.
// ---------------------------------------------------------------------------
import type { WorkspaceInfo } from "../context/WorkspaceContext";

export interface WorkspaceAvatar {
  /** Single uppercase letter — first letter of the workspace name. */
  letter: string;
  /** Hex color string (#RRGGBB). One of a curated palette. */
  color: string;
}

/**
 * Curated avatar backgrounds, shared by workspaces and user chips.
 * Every swatch clears WCAG AA (≥ 4.5:1) against pure white (`#ffffff`) text,
 * verified programmatically in `contrast.test.ts`.
 */
export const AVATAR_SWATCHES: readonly string[] = [
  "#1f2937", // charcoal
  "#b91c1c", // crimson
  "#c2410c", // burnt orange
  "#a16207", // ochre
  "#15803d", // forest
  "#0f766e", // teal
  "#0e7490", // deep cyan
  "#1d4ed8", // cobalt
  "#6d28d9", // violet
  "#a21caf", // magenta
  "#be185d", // berry
];

export function getWorkspaceAvatar(workspace: WorkspaceInfo): WorkspaceAvatar {
  const letter = (workspace.name?.trim()?.[0] ?? "?").toUpperCase();
  const color = pickColor(workspace.id);
  return { letter, color };
}

function pickColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    // djb2-style hash; intentionally simple — collisions are visual, not
    // load-bearing.
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % AVATAR_SWATCHES.length;
  return AVATAR_SWATCHES[idx]!;
}
