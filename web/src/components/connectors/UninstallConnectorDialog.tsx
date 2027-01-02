import { useCallback, useEffect, useMemo, useState } from "react";
import {
  getInstalledConnector,
  type InstalledConnector,
  type KeptConnectionChanges,
  listWorkspaceSecretKeys,
  type RemovedSecrets,
  uninstallConnector,
  uninstallPlugin,
} from "../../api/client";
import type { KeptConnections } from "../../lib/plugins";
import { workspaceKeysDeclaredBy } from "../../lib/secret-headers";
import { ConfirmDialog } from "../ui/confirm-dialog";

/**
 * Confirm a Remove (the `uninstall` action), and say what it takes with it.
 *
 * The connector's `secretHeaders` declaration names the workspace secrets it
 * owns, and removing the connector removes them: leaving them behind strands a
 * live outbound capability with nothing referencing it and — because the
 * rotation section renders only for an installed connector — no surface left
 * that admits it exists.
 *
 * There is no keep-them option, because there is nothing for one to preserve.
 * A connector declaring `secretHeaders` cannot be installed without supplying
 * every value first (`ConnectorDirectory`'s `onInstall` routes it through the
 * collection dialog, which default-denies a blank field), so a reinstall
 * re-collects and overwrites whatever was held back. The opt-out would keep a
 * value the next install replaces — buying nothing, and leaving the orphan this
 * dialog exists to prevent.
 *
 * Keys and timestamps only. There is no value here, no masked preview of one,
 * and no read that could produce either — the key and when it was written are
 * the whole of what a confirmation needs.
 */
/**
 * What to say once the connector is gone, or nothing when there is nothing to
 * say. This notice replaces the Configure page, which goes with the connector —
 * it is the last surface on which a key that outlived it can be named at all.
 *
 * Two survivals, and they are not the same news. A STRANDED key is a delete
 * that failed: the credential is still live with nothing referencing it, which
 * is the state this whole dialog exists to prevent, and the user has to act on
 * it. A RETAINED key is the reference check doing its job — an installed
 * sibling still resolves it, so it stays. The dialog has already said that key
 * would be deleted, so saying nothing would leave that standing as the last
 * word; saying it in the destructive tone would make the safe outcome read as
 * the failure.
 */
function uninstallNotice(
  displayName: string,
  res: RemovedSecrets,
): { text: string; tone: "error" | "info" } | undefined {
  if (res.secretDeleteError) {
    const stranded = res.failedSecretKeys ?? [];
    const what =
      stranded.length > 0
        ? `${stranded.join(", ")} ${stranded.length === 1 ? "is" : "are"} still stored`
        : "its stored credentials could not be removed";
    return {
      tone: "error",
      text: `${displayName} was removed, but ${what}: ${res.secretDeleteError}`,
    };
  }
  const retained = res.retainedSecretKeys ?? [];
  if (retained.length === 0) return undefined;
  const why =
    retained.length === 1
      ? "was kept — another installed connector uses it"
      : "were kept — other installed connectors use them";
  return { tone: "info", text: `${displayName} was removed. ${retained.join(", ")} ${why}.` };
}

/** The plugin a Remove takes out, and what happens to each of its connections. */
export interface PluginRemoval {
  address: string;
  displayName: string;
  wsId: string;
  /** Its connections that go. */
  leaving: readonly string[];
  /** Its connections that stay, because another plugin uses them. */
  kept: KeptConnections | null;
  /** It is gone: say what the connections it left in place need. */
  onRemoved: (changes: KeptConnectionChanges) => void;
  /** The removal was refused or failed: read again what it would take. */
  onFailed: () => void;
}

/**
 * What the removal takes. It is the whole plugin, whichever of its connections
 * the dialog opened from, so each connection that goes is named when it has several.
 */
function consequence(plugin: PluginRemoval | undefined): string {
  if (plugin?.kept?.all) {
    return `Removes ${plugin.address} for everyone in this workspace. ${plugin.kept.note}`;
  }
  if (!plugin || (plugin.leaving.length === 1 && !plugin.kept)) {
    return "Removes it for everyone in this workspace, along with its tool permissions.";
  }
  const noun = plugin.leaving.length === 1 ? "connection" : "connections";
  const goes = `Removes ${plugin.address} for everyone in this workspace, along with its tool permissions and its ${noun} ${plugin.leaving.join(", ")}.`;
  return plugin.kept ? `${goes} ${plugin.kept.note}` : goes;
}

export function UninstallConnectorDialog({
  installed,
  plugin,
  open,
  onOpenChange,
  onUninstalled,
}: {
  installed: InstalledConnector;
  /**
   * The plugin that owns the connector, removed by its address in `wsId`.
   * Without one (a connector no plugin installed) the connector is removed by
   * its name.
   */
  plugin?: PluginRemoval;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Called after the connector is gone. Receives a notice when a key outlived
   * it — either stranded (the delete failed, and it is still live) or retained
   * on purpose (a sibling still resolves it). `tone` separates the two: one is
   * a state the user has to act on, the other is the answer to a question the
   * dialog already asked, and rendering a deliberate retention in red would
   * make the safe outcome read as the failure.
   */
  onUninstalled: (notice?: { text: string; tone: "error" | "info" }) => void;
}) {
  const cat = installed.catalog;
  const displayName = plugin?.displayName ?? installed.displayName;
  // Every key the entry names, from BOTH declaration sites — `secretHeaders`
  // and, for the built-in `credential` provider, `providerAuth.config.key`.
  // The rotation section reads only the first, which is right for a form that
  // collects values; here it would omit the one credential of a connector using
  // the second shape, and the server would delete it with nothing on screen
  // having said so.
  //
  // A `static` entry names its operator OAuth app's client secret, which goes
  // with the app's last installed connector; when another still uses it, the
  // retained notice says so afterwards. No other auth kind names a key, and
  // naming one uninstall does not delete would make the dialog a worse lie than
  // the silence it replaces.
  //
  // A plugin's removal takes every connection in `leaving`, so the keys of each
  // are named. A connection that stays keeps its credentials, so none is.
  const goes = plugin?.leaving.includes(installed.serverName) ?? true;
  const otherNames = (plugin?.leaving ?? []).filter((n) => n !== installed.serverName).join(", ");
  const [others, setOthers] = useState<InstalledConnector[] | null>(null);
  const keys = useMemo(() => {
    const catalogs = [goes ? cat : null, ...(others ?? []).map((c) => c.catalog)];
    return [...new Set(catalogs.flatMap((c) => (c ? workspaceKeysDeclaredBy(c) : [])))];
  }, [cat, goes, others]);

  // `others` stays null until they are read, and when they can't be. The dialog
  // then says their credentials go without naming them.
  useEffect(() => {
    setOthers(null);
    if (!open || !otherNames) return;
    let cancelled = false;
    Promise.all(otherNames.split(", ").map((name) => getInstalledConnector(name))).then(
      (found) => {
        if (!cancelled) setOthers(found.flatMap((f) => f.installed ?? []));
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [open, otherNames]);

  const [stored, setStored] = useState<Map<string, string> | null>(null);
  const [listFailed, setListFailed] = useState(false);

  // Read on open, not on mount. Which keys are set is a fact about this moment,
  // and this is a rare action on a page that otherwise never needs it.
  const refresh = useCallback(async () => {
    if (keys.length === 0) return;
    try {
      const res = await listWorkspaceSecretKeys();
      setStored(new Map(res.keys.map((k) => [k.key, k.updatedAt])));
      setListFailed(false);
    } catch {
      // Leaving `stored` null is what keeps this from reading as an answer: an
      // empty map would claim every key is unset. The reason is not shown —
      // the dialog is about the uninstall, and deleting an absent key is a
      // no-op either way.
      setStored(null);
      setListFailed(true);
    }
  }, [keys.length]);

  useEffect(() => {
    if (!open) return;
    setStored(null);
    setListFailed(false);
    void refresh();
  }, [open, refresh]);

  // Only claimed off a list actually read. Unknown means every declared key is
  // named, unqualified, which is the honest shape of "we could not check".
  const named = stored === null ? keys : keys.filter((key) => stored.has(key));

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Remove ${displayName}?`}
      description={consequence(plugin)}
      confirmLabel="Remove"
      pendingLabel="Removing…"
      destructive
      onConfirm={async () => {
        if (!plugin) {
          const removed = await uninstallConnector(installed.serverName, "workspace");
          onUninstalled(uninstallNotice(displayName, removed));
          return;
        }
        const { address, wsId, leaving } = plugin;
        const removed = await uninstallPlugin(address, "workspace", wsId, leaving).catch((err) => {
          plugin.onFailed();
          throw err;
        });
        plugin.onRemoved(removed);
        onUninstalled(uninstallNotice(displayName, removed));
      }}
    >
      {named.length > 0 && (
        <div className="space-y-2">
          <p className="text-muted-foreground">
            {named.length === 1 ? "This stored credential" : "These stored credentials"} will be
            deleted:
          </p>
          <ul className="space-y-0.5">
            {named.map((key) => {
              const at = stored?.get(key);
              return (
                <li key={key} className="font-mono text-2xs">
                  {key}
                  {at && (
                    <span className="text-muted-foreground"> — set {formatWrittenAt(at)}</span>
                  )}
                </li>
              );
            })}
          </ul>
          {listFailed && (
            <p className="text-muted-foreground">
              Couldn't check which of these are stored. Removing one that isn't set does nothing.
            </p>
          )}
        </div>
      )}
      {otherNames && !others && (
        <p className="text-muted-foreground">
          Any credentials stored for {otherNames} will be deleted too.
        </p>
      )}
    </ConfirmDialog>
  );
}

/**
 * An ISO timestamp as a date. Deliberately coarser than the rotation section's
 * relative time: the question here is "is this the credential I think it is",
 * not "how stale is it". Unparseable falls back to nothing recognisable rather
 * than a wrong claim.
 */
function formatWrittenAt(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "at an unknown time";
  return new Date(ts).toLocaleDateString();
}
