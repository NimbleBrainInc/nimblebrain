import { Badge } from "./badge";

/**
 * One source of truth for role chips. Lifted from three duplicated copies
 * (`UsersTab`, `WorkspaceMembersTab`, `WorkspaceDetailPage`).
 *
 * Covers org roles and workspace roles alike: both are `admin` or `member`.
 */
const ROLE_STYLES: Record<string, string> = {
  admin: "bg-processing-light text-processing border-processing/20",
  member: "bg-muted text-muted-foreground border-border",
};

export function RoleBadge({ role }: { role: string }) {
  return (
    <Badge variant="outline" className={ROLE_STYLES[role] ?? ROLE_STYLES.member}>
      {role}
    </Badge>
  );
}
