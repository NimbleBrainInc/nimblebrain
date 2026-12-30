// ---------------------------------------------------------------------------
// WorkspaceOverviewPage — workspace landing at `/w/<slug>/`
//
// A launcher: one centered column holding the composer and, under it, one list
// of next steps.
//   1. Ask: the overview's own launcher composer (`MessageInput`), owning an
//      isolated workspace-scoped draft that survives route remounts and always
//      starts a fresh conversation. Sending opens chat fullscreen over the main
//      area, and the shell suppresses the docked sidebar here so only one
//      composer is ever interactive (`web/DESIGN.md`).
//   2. Next steps: rows ranked by `overviewActions`: what needs a member
//      (alerts), then the workspace's next setup step, then the last
//      conversation, then conversation starters from the installed plugins.
// Apps, conversations, and settings are one click away in the sidebar and the
// workspace menu, so the page does not repeat them.
//
// The column is the full-screen chat's (`max-w-4xl` with `px-8`, as in
// ChatPanel), centered, so a send reads as the page turning into the
// conversation rather than a jump to another box. When the main area is wide,
// the column anchors near the top (`@3xl:pt-[14vh]`) so the composer and next
// steps stay visible together above the fold; the rows arrive below it without
// shifting the composer. Widths come from container queries on the main area
// (web/DESIGN.md), never the viewport.
// ---------------------------------------------------------------------------

import { useCallback, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { MessageInput } from "../components/MessageInput";
import { ActionRows } from "../components/overview/ActionRows";
import { type OverviewAction, overviewActions } from "../components/overview/actions";
import { useChatConfigContext, useChatContext } from "../context/ChatContext";
import { useChatPanelContext } from "../context/ChatPanelContext";
import { useSession } from "../context/SessionContext";
import { useWorkspaceAppIcons } from "../context/WorkspaceAppIconsContext";
import { useWorkspaceContext } from "../context/WorkspaceContext";
import { freshDraftKey } from "../hooks/chat-store";
import { useComposerModel } from "../hooks/useComposerModel";
import { useConversationStarters } from "../hooks/useConversationStarters";
import { type RecentConversation, useRecentConversations } from "../hooks/useRecentConversations";
import { useRunsNeedingReview } from "../hooks/useRunsNeedingReview";
import { canManageWorkspaceMembers, canWriteWorkspace } from "../hooks/useScopedRole";
import { useWorkspaceBriefing } from "../hooks/useWorkspaceBriefing";
import { toSlug } from "../lib/workspace-slug";

export function WorkspaceOverviewPage() {
  const { slug } = useParams<{ slug: string }>();
  const wsCtx = useWorkspaceContext();
  const { connectors, iconFor } = useWorkspaceAppIcons();
  const navigate = useNavigate();
  const session = useSession();
  const chat = useChatContext();
  const { panelState, openFullscreen } = useChatPanelContext();
  const coveredByChat = panelState === "fullscreen";

  const workspace = slug ? wsCtx.workspaces.find((w) => toSlug(w.id) === slug) : undefined;

  // Every read is keyed on THIS page's route workspace, so the reads and what
  // they render follow the URL in lockstep: no one-frame mismatch on a switch.
  const {
    briefing,
    loading: briefingLoading,
    error: briefingError,
    refresh: refreshBriefing,
  } = useWorkspaceBriefing(workspace?.id);
  const { chatEnabled, recent, firstQuestion, conversationStarters } = useOverviewChat(
    workspace?.id,
  );
  const reviewCount = useRunsNeedingReview(workspace?.id);

  // Connector status comes from the list the app icons already fetch. Until it
  // names this workspace (a switch in flight), the cards wait for it, so a
  // connector needing attention never appears after the rest have settled.
  const connectorsReady = workspace != null && connectors?.workspaceId === workspace.id;

  /** Start a fresh conversation and open the chat over the main area. */
  const ask = useCallback(
    (text: string, files?: File[], model?: string, draftKey?: string) => {
      openFullscreen();
      void chat.startNewConversation(text, undefined, files, model, draftKey);
    },
    [openFullscreen, chat],
  );

  const choose = useCallback(
    (action: OverviewAction) => {
      const { target } = action;
      if (target.type === "navigate") navigate(target.to);
      else if (target.type === "conversation") openFullscreen(target.id);
      else if (target.type === "ask") ask(target.prompt);
    },
    [navigate, openFullscreen, ask],
  );

  if (!workspace) {
    return (
      <div
        className="px-(--page-gutter) py-8 text-sm text-muted-foreground"
        data-testid="workspace-overview-not-found"
      >
        Workspace not found.
      </div>
    );
  }

  // The rows render once every source has answered for this workspace, so
  // they appear once, in their final order, instead of reshuffling as each
  // read lands.
  const settled = connectorsReady && !briefingLoading && recent !== null && reviewCount !== null;
  const installed = connectorsReady ? connectors.installed : [];
  const actions = settled
    ? overviewActions({
        slug: toSlug(workspace.id),
        briefing,
        connectors: installed,
        reviewCount,
        setup: {
          connectPlugin: installed.length === 0 && canWriteWorkspace(workspace.userRole),
          firstQuestion,
          invite:
            workspace.memberCount === 1 &&
            canManageWorkspaceMembers(session?.user?.orgRole, workspace.userRole),
        },
        lastConversation: recent[0] ?? null,
        conversationStarters,
        // The workspace and today's local date: the plugins whose starters
        // show change once a day, and stay put within it.
        starterRotation: `${workspace.id}:${localDay()}`,
      })
    : null;

  return (
    <div
      className="@container h-full overflow-y-auto"
      data-testid="workspace-overview-page"
      inert={coveredByChat}
      aria-hidden={coveredByChat}
    >
      <div className="mx-auto w-full max-w-4xl px-8 pt-8 pb-12 @3xl:pt-[14vh]">
        <h1 className="mb-3 ml-1 truncate text-sm text-muted-foreground">
          Working in <span className="font-semibold text-foreground">{workspace.name}</span>
        </h1>

        {chatEnabled && (
          <OverviewComposer workspaceId={workspace.id} workspaceName={workspace.name} onAsk={ask} />
        )}

        {actions && (
          <ActionRows
            iconFor={iconFor}
            workspaceId={workspace.id}
            actions={actions}
            error={briefingError}
            onRetry={refreshBriefing}
            onChoose={choose}
          />
        )}
      </div>
    </div>
  );
}

const NO_CONVERSATIONS: RecentConversation[] = [];

/**
 * What the overview offers from chat: the last conversation, the first
 * question, and the plugins' conversation starters. With chat off (no plugin
 * implements the conversations contract) it offers none and reads nothing for
 * them, so no row resumes a conversation or asks a question.
 */
function useOverviewChat(workspaceId: string | undefined) {
  const { chat: chatEnabled } = useChatConfigContext();
  const read = useRecentConversations(chatEnabled ? workspaceId : undefined, 1);
  // Not part of the page's `settled`: starters come last in the list, so they
  // can arrive after the rest without moving any row above them.
  const starters = useConversationStarters(workspaceId);
  const recent = chatEnabled ? read : NO_CONVERSATIONS;
  return {
    chatEnabled,
    recent,
    firstQuestion: chatEnabled && recent?.length === 0,
    conversationStarters: chatEnabled ? (starters ?? []) : [],
  };
}

/**
 * Workspace-scoped launcher draft keys, held above component mounts so typing
 * in Overview survives navigating away and back while staying isolated per
 * workspace and separate from the panel's own unsent draft. Rotated after a
 * send from Overview so the launcher starts fresh on return.
 */
const overviewDraftKeys = new Map<string, string>();

function getOverviewDraftKey(workspaceId: string): string {
  let key = overviewDraftKeys.get(workspaceId);
  if (!key) {
    key = freshDraftKey();
    overviewDraftKeys.set(workspaceId, key);
  }
  return key;
}

function rotateOverviewDraftKey(workspaceId: string): string {
  const next = freshDraftKey();
  overviewDraftKeys.set(workspaceId, next);
  return next;
}

/**
 * The workspace overview launcher composer. It owns an isolated workspace-scoped
 * draft key (never shared with the chat panel's active conversation) and always
 * begins a brand-new conversation on send, so typing here can never mirror into
 * or silently append to an existing thread.
 */
function OverviewComposer({
  workspaceId,
  workspaceName,
  onAsk,
}: {
  workspaceId: string;
  workspaceName: string;
  onAsk: (text: string, files?: File[], model?: string, draftKey?: string) => void;
}) {
  const { fileLimits } = useChatConfigContext();
  const { models, runsOn, defaultModel, pendingModel, setPendingModel } = useComposerModel({
    fresh: true,
  });
  const [, bumpDraft] = useState(0);
  const draftKey = getOverviewDraftKey(workspaceId);

  const handleSend = useCallback(
    (text: string, files?: File[], model?: string) => {
      onAsk(text, files, model, draftKey);
      rotateOverviewDraftKey(workspaceId);
      bumpDraft((n) => n + 1);
    },
    [onAsk, draftKey, workspaceId],
  );

  return (
    <div data-testid="workspace-overview-ask" data-tour="ask">
      <MessageInput
        conversationKey={draftKey}
        onSend={handleSend}
        busy={false}
        models={models}
        runsOn={runsOn}
        defaultModel={defaultModel}
        pendingModel={pendingModel}
        onPendingModelChange={setPendingModel}
        fileLimits={fileLimits}
        placeholder="Ask anything, or pick something below…"
        label={`Ask anything in ${workspaceName}`}
      />
    </div>
  );
}

/** Today's date in the viewer's own time zone, as `YYYY-MM-DD`. */
function localDay(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
