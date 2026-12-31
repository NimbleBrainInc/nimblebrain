import { ArrowUpRight, ChevronRight, Search, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  type DeliveryOutcome,
  type DeliveryRecord,
  listNotifications,
  type NotificationLevel,
  type NotificationsListInput,
  type NotificationsMarkReadMatching,
  type NotificationView,
} from "../api/notifications";
import { ConnectorIcon } from "../components/connectors/ConnectorIcon";
import { Button } from "../components/ui/button";
import { ConfirmDialog } from "../components/ui/confirm-dialog";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { useNotifications } from "../context/NotificationsContext";
import { useShellContext } from "../context/ShellContext";
import { useWorkspaceAppIcons } from "../context/WorkspaceAppIconsContext";
import { useWorkspaceContext } from "../context/WorkspaceContext";
import { useNotificationSource } from "../hooks/useNotificationSource";
import { formatInstant, formatInstantFull } from "../lib/format";
import {
  appendOlderPage,
  EMPTY_PAGES,
  type InboxPages,
  mergeFirstPage,
  oldestSeq,
} from "../lib/inbox-pages";
import { INBOX_PAGE_SIZE, INBOX_READ_MAX } from "../lib/notification-levels";
import { type NotificationTarget, resolveNotificationLink } from "../lib/notification-link";
import { cn } from "../lib/utils";
import type { PlacementEntry } from "../types";
import { EmptyState, InlineError } from "./settings/components";

/**
 * The inbox — what this workspace's connectors recorded without being asked.
 *
 * One scrolling column, each item expanding in place, because this renders in
 * the main-area slot beside the docked chat and that column is narrow (see
 * `web/DESIGN.md`). No master/detail.
 *
 * **Everything a connector wrote is text.** `title`, `subject` and `body` are
 * plain strings from a third-party server, rendered as plain strings: no
 * markdown, no HTML, and no clickable affordance built out of a URI the host
 * cannot resolve. That is not styling restraint, it is the boundary — an inbox
 * that rendered connector markup would be a third-party server drawing in the
 * operator's own chrome.
 *
 * `data` is the connector's structured payload. The runtime forwards it unread,
 * and this page shows it only behind a labelled disclosure, as raw JSON, so
 * nobody mistakes it for something the platform interpreted.
 *
 * **Filters run on the server.** The page holds one capped page of the inbox,
 * so a filter applied to it in the browser would quietly miss everything older
 * than the page. The filters live in the URL, so a filtered view is a link and
 * Back returns to it.
 */

/**
 * A level is how hard an item asks for attention, not whether its news is good
 * or bad: `attention` covers "your domain is live" and "a send failed" alike.
 * So the row never borrows the warning palette to show it. Info and attention
 * rows look the same, led by the connector that recorded them, and unread is
 * what says "look at this". Only `urgent` is marked, in the destructive colour,
 * because it alone means act now. The level still decides routing and order.
 */
const LEVEL_LABEL: Record<NotificationLevel, string> = {
  info: "Info",
  attention: "Attention",
  urgent: "Urgent",
};

/** The urgent row's edge. Every row carries the same width, so titles line up. */
function levelEdge(level: NotificationLevel): string {
  return level === "urgent" ? "border-l-2 border-l-destructive" : "border-l-2 border-l-transparent";
}

/** The time filter's windows, by their URL value. */
const WITHIN: Record<string, { label: string; ms: number }> = {
  "24h": { label: "Last 24 hours", ms: 24 * 60 * 60 * 1000 },
  "7d": { label: "Last 7 days", ms: 7 * 24 * 60 * 60 * 1000 },
  "30d": { label: "Last 30 days", ms: 30 * 24 * 60 * 60 * 1000 },
};

/** The filters, as the URL holds them. Absent means "any". */
interface InboxFilters {
  unreadOnly: boolean;
  level?: NotificationLevel;
  app?: string;
  within?: string;
  q?: string;
}

function readFilters(params: URLSearchParams): InboxFilters {
  const level = params.get("level");
  const within = params.get("within");
  return {
    unreadOnly: params.get("status") === "unread",
    level: level === "attention" || level === "urgent" ? level : undefined,
    app: params.get("app") || undefined,
    within: within && within in WITHIN ? within : undefined,
    q: params.get("q")?.trim() || undefined,
  };
}

function hasFilters(f: InboxFilters): boolean {
  return f.unreadOnly || !!f.level || !!f.app || !!f.within || !!f.q;
}

/** Whether a filter other than Unread is on, so the matches are not the whole unread inbox. */
function narrowsUnread(f: InboxFilters): boolean {
  return hasFilters({ ...f, unreadOnly: false });
}

/** The filters a key names. A key is only ever `JSON.stringify` of an `InboxFilters`. */
function filtersOf(key: string): InboxFilters {
  return JSON.parse(key) as InboxFilters;
}

/** The filters as `notifications__list` arguments, leaving out what is "any". */
function listArgsFrom(filters: InboxFilters): NotificationsListInput {
  const args: NotificationsListInput = { limit: INBOX_PAGE_SIZE };
  if (filters.unreadOnly) args.unreadOnly = true;
  if (filters.level) args.level = filters.level;
  if (filters.app) args.source = filters.app;
  if (filters.within) args.since = new Date(Date.now() - WITHIN[filters.within].ms).toISOString();
  if (filters.q) args.query = filters.q;
  return args;
}

/**
 * What marking everything in this view read covers, as its last first-page
 * read counted it: the filters that read sent, held at the newest item it
 * returned. The count and the request come from one read, so what the button
 * and the dialog promise is what the server marks, and an item that arrives
 * while someone reads the dialog is not cleared unseen.
 */
interface UnreadMatches {
  count: number;
  /**
   * How many of `count` fell past the first page. Taken from the same read,
   * because the rows of older pages are not re-read: one a colleague has since
   * read still looks unread here, so counting rows would overstate what is seen.
   */
  beyondFirstPage: number;
  request: NotificationsMarkReadMatching;
}

function unreadMatchesFrom(
  args: NotificationsListInput,
  page: NotificationView[],
  count: number,
): UnreadMatches | null {
  if (count === 0 || page.length === 0) return null;
  const request: NotificationsMarkReadMatching = {
    through: Math.max(...page.map((item) => item.seq)),
  };
  if (args.level) request.level = args.level;
  if (args.source) request.source = args.source;
  if (args.since) request.since = args.since;
  if (args.query) request.query = args.query;
  const beyondFirstPage = count - page.filter((item) => !item.readAt).length;
  return { count, beyondFirstPage, request };
}

/**
 * The page's own read of the inbox, filtered, a page at a time.
 *
 * The list is the newest page plus any older pages "Load older" added below
 * it, as one unbroken run newest first (`lib/inbox-pages.ts` holds the rules).
 * The first page is re-read when the filters change, which starts over, and
 * when the shell's inbox `revision` moves, which folds the fresh first page in
 * and keeps the older pages. That re-read is how a live item lands here
 * without the page opening a stream of its own.
 *
 * Addressed to `workspaceId` explicitly, and a response that lands after a
 * newer read was issued, or after the view changed, is dropped.
 *
 * **A row read here stays here until the view changes.** Marking a row read
 * moves `revision`, and under a filter that excludes read items (Unread) the
 * re-read no longer returns it — so the row someone just opened would vanish
 * under them. Rows marked through `markLocally` are held across re-reads of
 * the same filters and workspace, and let go when either changes.
 */
function useInboxList(workspaceId: string | undefined, filters: InboxFilters, revision: number) {
  const [pages, setPages] = useState<InboxPages>(EMPTY_PAGES);
  const [matches, setMatches] = useState<UnreadMatches | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const view = useRef(0);
  const kept = useRef(new Set<string>());
  // Set when the next first page to land must replace what is loaded, not fold into it.
  const startOver = useRef(false);
  // The time cutoff the last first page was read with. Older pages reuse it: a
  // later one would hide matches the mark still covers, and end paging early.
  const since = useRef<string | undefined>(undefined);
  const scope = useRef<{ workspaceId?: string; key?: string }>({});
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  // The filters by content: a new object with the same filters is not a new
  // view. The reads below take the filters from it.
  const key = JSON.stringify(filters);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` moves when the inbox changes, which is when the first page is re-read
  useEffect(() => {
    if (!workspaceId) return;
    if (scope.current.workspaceId !== workspaceId || scope.current.key !== key) {
      kept.current.clear();
      view.current++;
      startOver.current = true;
      since.current = undefined;
      // The old view's matches must not be marked from under the new filters.
      setMatches(null);
      // Another workspace's rows must not sit under this one's name while
      // its read is in flight. A filter change keeps the rows until it lands.
      if (scope.current.workspaceId !== workspaceId) setPages(EMPTY_PAGES);
      scope.current = { workspaceId, key };
    }
    const mine = ++seq.current;
    const args = listArgsFrom(filtersOf(key));
    listNotifications(args, workspaceId)
      .then((out) => {
        if (mine !== seq.current) return;
        setMatches(unreadMatchesFrom(args, out.notifications, out.unreadMatching));
        since.current = args.since;
        const restart = startOver.current;
        startOver.current = false;
        setPages((current) =>
          mergeFirstPage(
            restart ? EMPTY_PAGES : current,
            out.notifications,
            out.hasMore,
            kept.current,
          ),
        );
        setError(null);
      })
      .catch((err: unknown) => {
        if (mine !== seq.current) return;
        setError(err instanceof Error ? err.message : "Could not read this workspace's inbox");
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false);
      });
  }, [workspaceId, key, revision]);

  /**
   * Read the page below the oldest row held and append it. `limit` is larger
   * only when walking down to a linked item. Resolves to the new oldest `seq`,
   * or `undefined` when nothing was appended.
   */
  const loadOlder = useCallback(
    async (limit: number = INBOX_PAGE_SIZE): Promise<number | undefined> => {
      const anchor = oldestSeq(pagesRef.current);
      if (!workspaceId || anchor === undefined || !pagesRef.current.hasMore) return undefined;
      const mine = view.current;
      setLoadingOlder(true);
      const args = { ...listArgsFrom(filtersOf(key)), limit, before: anchor };
      if (since.current) args.since = since.current;
      const out = await listNotifications(args, workspaceId).catch((err: unknown) =>
        err instanceof Error ? err : new Error(String(err)),
      );
      setLoadingOlder(false);
      if (mine !== view.current) return undefined;
      if (out instanceof Error) {
        setError(out.message);
        return undefined;
      }
      const next = appendOlderPage(pagesRef.current, anchor, out.notifications, out.hasMore);
      pagesRef.current = next;
      setPages(next);
      return advancedBelow(next, anchor);
    },
    [workspaceId, key],
  );

  /** Paint these unread rows read, and hold them through re-reads of this view. */
  const markLocally = useCallback((ids: string[]) => {
    const readAt = new Date().toISOString();
    for (const id of ids) kept.current.add(id);
    setMatches((m) => (m && m.count > ids.length ? { ...m, count: m.count - ids.length } : null));
    setPages((current) => ({
      ...current,
      items: current.items.map((item) =>
        ids.includes(item.id) && !item.readAt ? { ...item, readAt } : item,
      ),
    }));
  }, []);

  /**
   * Paint what a mark by filter covered, and hold none of it: clearing the
   * view is what was asked for, so under Unread the re-read empties the list.
   * Every loaded row matches the view's filters, so the cutoff decides.
   */
  const clearLocally = useCallback((through: number) => {
    const readAt = new Date().toISOString();
    kept.current.clear();
    setMatches(null);
    setPages((current) => ({
      ...current,
      items: current.items.map((item) =>
        item.seq <= through && !item.readAt ? { ...item, readAt } : item,
      ),
    }));
  }, []);

  /**
   * Let the older pages go when the next first page lands, and drop any older
   * read in flight. For a mark by filter that failed: it may have marked some
   * of their rows, and older pages are not re-read.
   */
  const restartPages = useCallback(() => {
    view.current++;
    startOver.current = true;
  }, []);

  return {
    items: pages.items,
    matches,
    clearLocally,
    restartPages,
    hasMore: pages.hasMore,
    loadOlder,
    loadingOlder,
    markLocally,
    loading,
    error,
  };
}

/** The new oldest `seq` when `pages` now reaches below `anchor`, else `undefined`. */
function advancedBelow(pages: InboxPages, anchor: number): number | undefined {
  const oldest = oldestSeq(pages);
  return oldest !== undefined && oldest < anchor ? oldest : undefined;
}

/**
 * How many unread items are at attention or above, across the whole inbox.
 *
 * The list is newest first and paged, so an urgent item from last week can sit
 * pages down. This count is what says it is there, whatever its age, and links
 * to the filter that lists them. Capped at one read: `more` means "at least".
 */
function useNeedsAttention(workspaceId: string | undefined, revision: number) {
  const [state, setState] = useState<{ count: number; more: boolean } | null>(null);
  const seq = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` moves when the inbox changes, which is when the count is re-read
  useEffect(() => {
    if (!workspaceId) return;
    const mine = ++seq.current;
    listNotifications({ unreadOnly: true, level: "attention", limit: INBOX_READ_MAX }, workspaceId)
      .then((out) => {
        if (mine === seq.current) {
          setState({ count: out.notifications.length, more: out.hasMore });
        }
      })
      .catch(() => {
        if (mine === seq.current) setState(null);
      });
  }, [workspaceId, revision]);
  return state;
}

/**
 * Page down to the item `?item=` names when it is older than what is loaded.
 *
 * Finds the item by id first, which says how far down it sits, then loads
 * older pages until the list reaches it. An id that names nothing (pruned, or
 * another workspace's) stops at the first read. Once per id, and abandoned if
 * `?item=` moves on while it walks.
 */
function useReachLinkedItem({
  focusId,
  reachable,
  workspaceId,
  loadOlder,
}: {
  focusId: string | null;
  reachable: boolean;
  workspaceId: string | undefined;
  loadOlder: (limit?: number) => Promise<number | undefined>;
}) {
  const reaching = useRef<string | null>(null);
  useEffect(() => {
    if (!focusId || !workspaceId || !reachable || reaching.current === focusId) return;
    reaching.current = focusId;
    const stillWanted = () => reaching.current === focusId;
    void (async () => {
      const out = await listNotifications({ ids: [focusId], limit: 1 }, workspaceId).catch(
        () => null,
      );
      const target = out?.notifications[0];
      if (!target) return;
      let oldest = await loadOlder(INBOX_READ_MAX);
      while (stillWanted() && oldest !== undefined && oldest > target.seq) {
        oldest = await loadOlder(INBOX_READ_MAX);
      }
    })();
  }, [focusId, reachable, workspaceId, loadOlder]);
}

/**
 * "Mark all read" for the view on screen: straight away when every match is
 * known to be loaded, and behind a confirm when it may reach items nobody here
 * has seen, because read state is the whole workspace's and nothing puts it
 * back.
 */
function useMarkAll({
  viewKey,
  matches,
  hasMore,
  clearLocally,
  restartPages,
}: {
  /** The workspace and filters. A mark that lands after either moved on paints nothing. */
  viewKey: string;
  matches: UnreadMatches | null;
  /** Whether the view has pages below what is loaded. */
  hasMore: boolean;
  clearLocally: (through: number) => void;
  /** Called when a mark fails, which can leave some of the matches marked. */
  restartPages: () => void;
}) {
  const { markMatchingRead } = useNotifications();
  const [confirming, setConfirming] = useState<UnreadMatches | null>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const view = useRef(viewKey);
  view.current = viewKey;

  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed view is what drops the previous view's question and error
  useEffect(() => {
    setOpen(false);
    setError(null);
  }, [viewKey]);

  const mark = async ({ request }: UnreadMatches) => {
    const startedIn = view.current;
    try {
      await markMatchingRead(request);
    } catch (err) {
      if (view.current === startedIn) restartPages();
      throw err;
    }
    if (view.current === startedIn) clearLocally(request.through);
  };

  const mayReachUnseen = hasMore && (matches?.beyondFirstPage ?? 0) > 0;
  const start = async () => {
    if (!matches || pending) return;
    setError(null);
    if (mayReachUnseen) {
      setConfirming(matches);
      setOpen(true);
      return;
    }
    const startedIn = view.current;
    setPending(true);
    try {
      await mark(matches);
    } catch (err) {
      if (view.current === startedIn) {
        setError(err instanceof Error ? err.message : "Could not mark these read");
      }
    } finally {
      setPending(false);
    }
  };

  const confirm = async () => {
    if (!confirming) return;
    await mark(confirming);
    setOpen(false);
  };

  return { start, pending, error, open, setOpen, confirming, confirm };
}

export function NotificationsPage() {
  const { slug } = useParams<{ slug: string }>();
  const shell = useShellContext();
  const { activeWorkspace } = useWorkspaceContext();
  const { unread, revision, markRead } = useNotifications();
  // `?item=` is how a delivered notification links back here from outside the
  // shell — the `{{inbox.url}}` a route template rendered into Slack or mail.
  // The reader followed a link to one item, so it opens expanded and scrolled
  // to rather than leaving them to find it, and paged down to when it is older
  // than the first page.
  const [searchParams, setSearchParams] = useSearchParams();
  const focusId = searchParams.get("item");
  const [open, setOpen] = useState<Set<string>>(() => new Set(focusId ? [focusId] : []));
  const filters = readFilters(searchParams);
  const filtered = hasFilters(filters);
  const {
    items,
    matches,
    hasMore,
    loadOlder,
    loadingOlder,
    markLocally,
    clearLocally,
    restartPages,
    loading,
    error,
  } = useInboxList(activeWorkspace?.id, filters, revision);
  const attention = useNeedsAttention(activeWorkspace?.id, revision);

  // Keyed on `forSlot`, which is stable: the context value is new on every shell render, and
  // each open row's link is resolved again when these change.
  const forSlot = shell?.forSlot;
  const placements = useMemo(
    () => (forSlot ? [...forSlot("sidebar"), ...forSlot("main")] : []),
    [forSlot],
  );

  const setFilter = useCallback(
    (name: string, value: string | undefined) => {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (value) next.set(name, value);
          else next.delete(name);
          next.delete("item");
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const clearFilters = useCallback(() => setSearchParams({}, { replace: true }), [setSearchParams]);
  const showNeedsAttention = useCallback(
    () => setSearchParams({ status: "unread", level: "attention" }, { replace: true }),
    [setSearchParams],
  );

  // Marked here and in the shell's count at once: this list paints the rows
  // read, and the shell drops the bell. The shell's re-read after the call
  // moves `revision`, which re-reads this list from the store.
  const markIds = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return;
      markLocally(ids);
      void markRead(ids).catch(() => {});
    },
    [markRead, markLocally],
  );

  const toggle = useCallback(
    (item: NotificationView) => {
      setOpen((current) => {
        const next = new Set(current);
        if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
        return next;
      });
      // Opening an item is reading it. Closing one is not un-reading it.
      if (!open.has(item.id) && !item.readAt) markIds([item.id]);
    },
    [open, markIds],
  );

  // Following a link to an item is reading it, on the same rule `toggle` uses.
  // Guarded on the item existing: a link to something pruned, or to another
  // workspace's item, marks nothing and simply lands on the list. Keyed by the
  // id, not latched once, because `?item=` changes under a mounted page when
  // the bell's preview opens another item while the inbox is already showing.
  const focusPresent = focusId !== null && items.some((i) => i.id === focusId);
  useReachLinkedItem({
    focusId,
    reachable: !loading && !focusPresent && !filtered && hasMore,
    workspaceId: activeWorkspace?.id,
    loadOlder,
  });
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (!focusPresent || !focusId || followed.current === focusId) return;
    followed.current = focusId;
    setOpen((current) => (current.has(focusId) ? current : new Set(current).add(focusId)));
    const item = items.find((i) => i.id === focusId);
    if (item && !item.readAt) markIds([item.id]);
  }, [focusPresent, focusId, items, markIds]);

  const sources = useMemo(() => [...new Set(items.map((item) => item.source))], [items]);
  const markAll = useMarkAll({
    viewKey: JSON.stringify([activeWorkspace?.id, filters]),
    matches,
    hasMore,
    clearLocally,
    restartPages,
  });

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-5xl mx-auto px-(--page-gutter) py-6 space-y-4">
        <InboxFilterBar filters={filters} onChange={setFilter} sources={sources} />

        <InboxSummary
          unread={unread}
          attention={filtered ? null : attention}
          onShowAttention={showNeedsAttention}
          matching={matches?.count ?? 0}
          narrowed={narrowsUnread(filters)}
          marking={markAll.pending}
          onMarkAll={() => void markAll.start()}
        />

        <ConfirmDialog
          open={markAll.open}
          onOpenChange={markAll.setOpen}
          title={`Mark ${count(markAll.confirming?.count ?? 0)} ${
            markAll.confirming?.count === 1 ? "notification" : "notifications"
          } read?`}
          description={`This covers every unread item${
            narrowsUnread(filters) ? " matching your filters" : ""
          }, including any not loaded here. They'll be read for everyone in this workspace.`}
          confirmLabel={`Mark ${count(markAll.confirming?.count ?? 0)} read`}
          pendingLabel="Marking…"
          onConfirm={markAll.confirm}
        />

        {error ? <InlineError message={error} /> : null}
        {markAll.error ? <InlineError message={markAll.error} /> : null}

        {items.length === 0 && !error ? (
          <InboxEmpty
            loading={loading}
            filtered={filtered}
            onClearFilters={clearFilters}
            slug={slug}
          />
        ) : null}

        <ul className="divide-y divide-border/60 overflow-hidden rounded-sm border border-border/60 bg-card empty:hidden">
          {items.map((item) => (
            <NotificationRow
              key={item.id}
              item={item}
              expanded={open.has(item.id)}
              focused={item.id === focusId}
              onToggle={() => toggle(item)}
              placements={placements}
              slug={slug}
              workspaceId={activeWorkspace?.id}
            />
          ))}
        </ul>

        {hasMore ? (
          <div className="flex justify-center">
            <Button
              variant="outline"
              size="sm"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
              data-testid="inbox-load-older"
            >
              {loadingOlder ? "Loading…" : "Load older"}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** What the list area says when it holds no rows: loading, or why it is empty. */
function InboxEmpty({
  loading,
  filtered,
  onClearFilters,
  slug,
}: {
  loading: boolean;
  filtered: boolean;
  onClearFilters: () => void;
  slug: string | undefined;
}) {
  if (loading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (filtered) {
    return (
      <EmptyState
        message={
          <>
            Nothing matches these filters.{" "}
            <button type="button" className="underline" onClick={onClearFilters}>
              Clear filters
            </button>
          </>
        }
      />
    );
  }
  return (
    <EmptyState
      message={
        <>
          Nothing yet. This fills when a connector that declares an outbox has something to report —
          the runtime polls it and files what it finds here.{" "}
          {slug ? (
            <Link className="underline" to={`/w/${slug}/settings/notifications`}>
              Notification settings
            </Link>
          ) : (
            "Notification settings"
          )}{" "}
          lists the connectors in this workspace that do.
        </>
      }
    />
  );
}

const count = (n: number) => n.toLocaleString();

/**
 * The line above the list: the unread count, how many of those need
 * attention (a link to the filter that lists them), and the mark button.
 * Under filters it leads with how many unread items match, which is the
 * number the button acts on.
 */
function InboxSummary({
  unread,
  attention,
  onShowAttention,
  matching,
  narrowed,
  marking,
  onMarkAll,
}: {
  unread: number;
  attention: { count: number; more: boolean } | null;
  onShowAttention: () => void;
  /** Unread items the filters match, on every page. */
  matching: number;
  /** Whether a filter other than Unread is on. */
  narrowed: boolean;
  marking: boolean;
  onMarkAll: () => void;
}) {
  const total = unread > 0 ? `${count(unread)} unread` : "All read";
  return (
    <div className="flex min-h-8 items-center justify-between gap-4 text-sm">
      <span className="flex items-center gap-2 text-muted-foreground">
        <span data-testid="inbox-unread-count">
          {narrowed && matching > 0
            ? `${count(matching)} unread matching · ${count(unread)} in total`
            : total}
        </span>
        {attention && attention.count > 0 ? (
          <>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              data-testid="inbox-needs-attention"
              onClick={onShowAttention}
              // A filter link, not a warning: attention items include good news.
              className="text-foreground underline-offset-2 hover:underline"
            >
              {`${attention.count}${attention.more ? "+" : ""} need attention`}
            </button>
          </>
        ) : null}
      </span>
      {matching > 0 && (
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          disabled={marking}
          onClick={onMarkAll}
        >
          {matching === 1 ? "Mark 1 read" : `Mark all ${count(matching)} read`}
        </Button>
      )}
    </div>
  );
}

/**
 * Status, level, app, time, and text. Each control writes its own URL param;
 * the text box waits for a pause in typing so each keystroke is not a read.
 */
function InboxFilterBar({
  filters,
  onChange,
  sources,
}: {
  filters: InboxFilters;
  onChange: (name: string, value: string | undefined) => void;
  /** The sources of the items on screen, which need not all be installed. */
  sources: string[];
}) {
  const { connectors } = useWorkspaceAppIcons();
  const sourceOf = useNotificationSource();
  const apps = useMemo(() => {
    const installed = connectors?.installed ?? [];
    // Installed apps, plus any source already in the inbox: an item can outlive
    // its connector's install, and a link naming that source still selects it.
    const values = new Set([
      ...installed.map((c) => c.serverName),
      ...sources,
      ...(filters.app ? [filters.app] : []),
    ]);
    return [...values]
      .map((value) => ({ value, label: sourceOf(value).name }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [connectors, sourceOf, sources, filters.app]);

  const [text, setText] = useState(filters.q ?? "");
  useEffect(() => setText(filters.q ?? ""), [filters.q]);
  useEffect(() => {
    const value = text.trim() || undefined;
    if (value === filters.q) return;
    const id = setTimeout(() => onChange("q", value), 250);
    return () => clearTimeout(id);
  }, [text, filters.q, onChange]);

  const selectClass = "h-8 w-auto";
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="inbox-filters">
      <fieldset className="flex gap-0.5 rounded-sm border border-input bg-secondary p-0.5">
        <legend className="sr-only">Status</legend>
        {[
          { value: undefined, label: "All" },
          { value: "unread", label: "Unread" },
        ].map((option) => {
          const active = (option.value === "unread") === filters.unreadOnly;
          return (
            <button
              key={option.label}
              type="button"
              aria-pressed={active}
              onClick={() => onChange("status", option.value)}
              className={cn(
                "rounded-xs px-2.5 py-0.5 text-sm transition-colors",
                active
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {option.label}
            </button>
          );
        })}
      </fieldset>
      <Select
        aria-label="Level"
        className={selectClass}
        value={filters.level ?? ""}
        onChange={(e) => onChange("level", e.target.value || undefined)}
      >
        <option value="">Any level</option>
        <option value="attention">Attention and up</option>
        <option value="urgent">Urgent</option>
      </Select>
      <Select
        aria-label="App"
        className={selectClass}
        value={filters.app ?? ""}
        onChange={(e) => onChange("app", e.target.value || undefined)}
      >
        <option value="">Any app</option>
        {apps.map((app) => (
          <option key={app.value} value={app.value}>
            {app.label}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Time"
        className={selectClass}
        value={filters.within ?? ""}
        onChange={(e) => onChange("within", e.target.value || undefined)}
      >
        <option value="">Any time</option>
        {Object.entries(WITHIN).map(([value, { label }]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </Select>
      <div className="relative min-w-40 flex-1">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          aria-label="Search title or event"
          placeholder="Search title or event"
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="h-8 pl-8"
        />
      </div>
    </div>
  );
}

/**
 * A ref that scrolls its element into view when `active` becomes true.
 *
 * Extracted from the row rather than inlined: exactly one row in the list is
 * ever `active` (the one `?item=` names), so this is a single call on a single
 * mount rather than a scroll war, and saying that once here is cheaper than
 * re-reading it out of the row's render.
 */
function useScrollIntoViewWhen<T extends HTMLElement>(active: boolean) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [active]);
  return ref;
}

/**
 * The rows share one bordered list and are split by its dividers, so a row
 * draws a border only to mark "this is the one you followed a link to". Inset,
 * so the ring sits inside the list's border instead of over a neighbour's.
 */
function rowChrome(focused: boolean): string {
  return cn(focused && "ring-1 ring-inset ring-primary");
}

function NotificationRow({
  item,
  expanded,
  focused,
  onToggle,
  placements,
  slug,
  workspaceId,
}: {
  item: NotificationView;
  expanded: boolean;
  /** Named by `?item=` — the row a link from outside the shell points at. */
  focused: boolean;
  onToggle: () => void;
  placements: PlacementEntry[];
  slug: string | undefined;
  workspaceId: string | undefined;
}) {
  const ref = useScrollIntoViewWhen<HTMLLIElement>(focused);
  const app = useNotificationSource()(item.source);

  return (
    <li ref={ref} className={cn(rowChrome(focused), levelEdge(item.level))}>
      <NotificationRowHead
        item={item}
        expanded={expanded}
        onToggle={onToggle}
        appName={app.name}
        appIconUrl={app.iconUrl}
      />

      {expanded ? (
        // On a muted surface, so where the open item ends and the next row
        // begins is plain, and indented to the title's column (the row's
        // padding, the connector icon, and the gap after it).
        <div className="space-y-3 border-t border-border/60 bg-muted/50 py-3 pr-3 pl-9.5">
          {item.body ? (
            // `whitespace-pre-wrap` on a plain string. The server's newlines
            // survive; nothing else it wrote is interpreted.
            <p className="text-sm whitespace-pre-wrap break-words">{item.body}</p>
          ) : null}

          {item.link && workspaceId ? (
            <NotificationLink
              uri={item.link.resource}
              placements={placements}
              slug={slug}
              workspaceId={workspaceId}
            />
          ) : null}

          <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-xs text-muted-foreground">
            <dt>Event</dt>
            <dd className="font-mono text-foreground/80">{item.name}</dd>
            <dt>Received</dt>
            <dd>{formatInstantFull(item.receivedAt)}</dd>
            {/* Only when a ceiling actually held the item down. Shown here and
                not on the row because it explains the ledger below it: a route
                asking for a level above this one did not fire, and this is the
                only place that says why. */}
            {item.effectiveLevel ? (
              <>
                <dt>Routed at</dt>
                <dd data-testid="effective-level">
                  {item.effectiveLevel} — this workspace holds {item.source} to that ceiling
                </dd>
              </>
            ) : null}
          </dl>

          {item.deliveries && item.deliveries.length > 0 ? (
            <DeliveryLedger rows={item.deliveries} />
          ) : null}

          <RawDetails data={item.data} />
        </div>
      ) : null}
    </li>
  );
}

/** The row's always-visible line: level, title, app, time, subject, unread dot. */
function NotificationRowHead({
  item,
  expanded,
  onToggle,
  appName,
  appIconUrl,
}: {
  item: NotificationView;
  expanded: boolean;
  onToggle: () => void;
  appName: string;
  appIconUrl?: string;
}) {
  const urgent = item.level === "urgent";
  const unread = !item.readAt;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      data-testid="notification-row"
      data-level={item.level}
      data-unread={unread ? "true" : "false"}
      className="w-full flex items-start gap-2.5 px-3 py-3 text-left hover:bg-foreground/5 transition-colors"
    >
      <ConnectorIcon
        name={appName}
        iconUrl={appIconUrl}
        className="size-4 shrink-0 mt-0.5 rounded-xs text-3xs"
      />
      <span className="min-w-0 flex-1">
        <span
          data-testid="notification-title"
          className={cn(
            "block text-sm truncate",
            unread ? "font-medium text-foreground" : "text-muted-foreground",
          )}
        >
          {item.title}
        </span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          {urgent ? (
            <>
              <span className="flex items-center gap-1 font-medium text-destructive">
                <Zap aria-hidden="true" className="size-3.5" />
                {LEVEL_LABEL.urgent}
              </span>
              <span aria-hidden="true">·</span>
            </>
          ) : null}
          <span>{appName}</span>
          <span aria-hidden="true">·</span>
          <time dateTime={item.timestamp} title={formatInstantFull(item.timestamp)}>
            {formatInstant(item.timestamp)}
          </time>
          {/* Only when it adds something. A connector sets `subject` for routes
              and grouping as well as for this line, so it often repeats what
              the title already says ("acme.com is active" about acme.com). */}
          {item.subject && !item.title.toLowerCase().includes(item.subject.toLowerCase()) ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="truncate">{item.subject}</span>
            </>
          ) : null}
          {/* Urgent is named on screen above; the other levels look alike, so a
              screen reader is told which one this is. */}
          <span className="sr-only">
            {[urgent ? null : LEVEL_LABEL[item.level], unread ? "unread" : null]
              .filter(Boolean)
              .join(", ")}
          </span>
        </span>
      </span>
      {/* The bell's dot, on the row it stands for. On the trailing side, so a
          read row reserves no space for it and every title starts in one
          column. */}
      {unread ? (
        <span
          aria-hidden="true"
          data-testid="notification-unread-dot"
          className="size-2 shrink-0 self-center rounded-full bg-primary"
        />
      ) : null}
      <ChevronRight
        aria-hidden="true"
        className={cn("size-4 shrink-0 self-center transition-transform", expanded && "rotate-90")}
      />
    </button>
  );
}

/**
 * The link, as a link only where the shell can open it.
 *
 * See `resolveNotificationLink` for the rule. A URI the shell cannot resolve is
 * still shown — an operator can read it, and it is often the only way to tell
 * which record upstream the item is about — but it is text, and a URI that
 * looks like a link and does nothing is worse than one that never claimed to be.
 * Resolved when the row is opened, and drawn as neither until the answer is in.
 */
function NotificationLink({
  uri,
  placements,
  slug,
  workspaceId,
}: {
  uri: string;
  placements: PlacementEntry[];
  slug: string | undefined;
  workspaceId: string;
}) {
  const [target, setTarget] = useState<NotificationTarget | null | undefined>(undefined);
  useEffect(() => {
    let stale = false;
    resolveNotificationLink(uri, placements, slug, workspaceId)
      .catch(() => null)
      .then((found) => {
        if (!stale) setTarget(found);
      });
    return () => {
      stale = true;
    };
  }, [uri, placements, slug, workspaceId]);

  if (target === undefined) return null;
  if (target) {
    return (
      <Link
        to={target.to}
        state={target.state}
        className="inline-flex items-center gap-1.5 text-sm text-primary underline"
      >
        <ArrowUpRight aria-hidden="true" className="size-3.5" />
        Open in {target.name}
      </Link>
    );
  }
  return (
    <p className="text-xs text-muted-foreground">
      Linked resource: <code className="font-mono break-all">{uri}</code>
    </p>
  );
}

/**
 * How each ledger outcome reads, and what it is coloured.
 *
 * `pending` and `deferred` are neither good nor bad — one is a tool call
 * mid-flight and the other is a task's debounce window still open — so
 * neither takes a colour. Everything the runtime gave up on is destructive,
 * whatever the reason: an operator scanning for "did this get through" wants
 * one signal and the classification beside it for the detail.
 */
const OUTCOME_LABEL: Record<DeliveryOutcome, string> = {
  pending: "sending",
  delivered: "delivered",
  deferred: "batching for the task",
  denied: "refused",
  skipped: "skipped",
  failed: "failed",
};

const OUTCOME_CLASS: Record<DeliveryOutcome, string> = {
  pending: "",
  delivered: "text-success",
  deferred: "",
  denied: "text-destructive",
  skipped: "text-destructive",
  failed: "text-destructive",
};

/** One row per route target that matched. */
function DeliveryLedger({ rows }: { rows: DeliveryRecord[] }) {
  return (
    <div className="space-y-1.5" data-testid="delivery-ledger">
      <p className="text-xs font-semibold">Delivery</p>
      <ul className="space-y-1">
        {rows.map((row) => (
          <li
            key={`${row.routeId}:${row.index}:${row.target}`}
            className="text-xs text-muted-foreground"
          >
            <span className="font-mono text-foreground/80">{row.target}</span>{" "}
            <span className={cn(OUTCOME_CLASS[row.outcome])}>{OUTCOME_LABEL[row.outcome]}</span>
            {row.attempts > 1 ? ` after ${row.attempts} attempts` : null}
            {row.lastError ? <span className="block break-words">{row.lastError}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The connector's own payload, collapsed and labelled as raw.
 *
 * The runtime never reads a field of it, so neither does this page: it is
 * printed as JSON. Labelling it is the point — an operator opening this should
 * know they are looking at what a third-party server sent, not at anything the
 * platform verified or acted on.
 */
function RawDetails({ data }: { data: Record<string, unknown> }) {
  const [open, setOpen] = useState(false);
  if (!data || Object.keys(data).length === 0) return null;
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="text-xs text-muted-foreground hover:text-foreground transition-colors"
      >
        {open ? "Hide" : "Show"} details — raw data from the connector
      </button>
      {open ? (
        <pre className="mt-1.5 max-h-64 overflow-auto rounded-sm bg-muted/50 p-2 text-2xs font-mono whitespace-pre-wrap break-words">
          {JSON.stringify(data, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}
