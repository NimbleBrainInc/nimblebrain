import { Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { Outlet, useMatch, useNavigate, useOutletContext, useParams } from "react-router-dom";
import {
  HEADER_ACTION,
  HEADER_ACTION_LABEL,
  KindTabs,
  ListPageHeader,
} from "../components/plugins/list-parts";
import { Button } from "../components/ui/button";
import type { Segment } from "../lib/plugin-lists";
import { browsePluginsPath, newSkillPath, skillsPath } from "../lib/plugins";
import { toWsId } from "../lib/workspace-slug";

/** What the two tabs of Plugins share. */
export interface PluginsListContext {
  /**
   * The Workspace | Personal choice the viewer made on either tab, or null
   * until they make one, when each tab opens on its own default.
   */
  chosenSegment: Segment | null;
  setChosenSegment: (next: Segment) => void;
}

/** The shared state of the tab on screen (`PluginsPage`, `SkillsPage`). */
export function usePluginsList(): PluginsListContext {
  return useOutletContext<PluginsListContext>();
}

/**
 * Plugins — what is installed for this workspace's agent, at `/w/:slug/plugins`.
 * A plugin is what gets installed; what a person manages is what it holds, so
 * the page splits by kind: **Connectors** (`PluginsPage`) and **Skills**
 * (`SkillsPage`, at `plugins/skills`). Each tab is its own address.
 *
 * The layout holds what the tabs share: the title, the one action (Browse
 * plugins on Connectors, New skill on Skills), the tabs, and the viewer's
 * Workspace | Personal choice, which carries from one tab to the other.
 *
 * One column, because this renders in the main area beside the docked chat
 * (`web/DESIGN.md`).
 */
export function PluginsLayout() {
  const { slug = "" } = useParams<{ slug: string }>();
  // Keyed, so a workspace switch drops the last workspace's choice.
  return <PluginsLayoutBody key={toWsId(slug)} slug={slug} />;
}

function PluginsLayoutBody({ slug }: { slug: string }) {
  const navigate = useNavigate();
  const onSkills = useMatch(skillsPath(slug)) !== null;
  const [chosenSegment, setChosenSegment] = useState<Segment | null>(null);
  const context = useMemo<PluginsListContext>(
    () => ({ chosenSegment, setChosenSegment }),
    [chosenSegment],
  );
  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-4xl mx-auto px-(--page-gutter) py-6 space-y-5">
        <ListPageHeader
          title="Plugins"
          action={
            onSkills ? (
              <Button
                type="button"
                size="sm"
                className={HEADER_ACTION}
                aria-label="New skill"
                onClick={() => navigate(newSkillPath(slug))}
                data-testid="skills-new"
                data-tour="skills"
              >
                <Plus aria-hidden />
                <span className={HEADER_ACTION_LABEL}>New skill</span>
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={HEADER_ACTION}
                aria-label="Browse plugins"
                onClick={() => navigate(browsePluginsPath(slug))}
                data-testid="plugins-browse"
              >
                <Plus aria-hidden />
                <span className={HEADER_ACTION_LABEL}>Browse plugins</span>
              </Button>
            )
          }
        />
        <KindTabs slug={slug} current={onSkills ? "skills" : "connectors"} />
        <Outlet context={context} />
      </div>
    </div>
  );
}
