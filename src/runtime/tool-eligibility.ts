import { isToolEnabled, isToolVisibleToRole, type ResolvedFeatures } from "../config/features.ts";
import { isModelVisible, type ToolSchema } from "../run/types.ts";

/** Whether a caller of `orgRole` may reach `tool` under `features`, as an agent sees it. */
export function isToolEligible(
  tool: ToolSchema,
  orgRole: string | null | undefined,
  features: ResolvedFeatures,
): boolean {
  return (
    isToolVisibleToRole(tool.name, orgRole) &&
    isToolEnabled(tool.name, features) &&
    isModelVisible(tool)
  );
}
