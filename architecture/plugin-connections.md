# Connections that plugins share

A server connects once per owner, however many installed plugins name it
([ADR-0077](../adr/0077-everything-installed-from-a-catalog-is-a-plugin-and-its-record-says-what-it-owns.md),
*Several catalogs side by side*). Two registry names that make one server name, such as
`com.acme/git-hub` and `com.acme/git_hub`, name one connection.

## A connection names its supplier

Its settings are those of one plugin's server record, its supplier, and the connection says which:
`ConnectorRef.suppliedBy`, read through `supplierOf` (`src/plugins/installed/record.ts`). One stored
without it is supplied by the plugin that created it (`installedBy`), else by the first that names the
server, in install order. Being installed earlier, or coming to name the server later by an update,
never makes a plugin the supplier.

Every reader of a server record follows the supplier too: `serverRecordsOf` puts its record before
another plugin's, so what the connector list answers and what the connection runs on are one record.
While an update runs, its new record stands in for the stored one until it is written, so no start
in between runs on the old one.

## One step puts a connection on a record

`supplyConnection` (`src/tools/connector-tools.ts`) is the only place a connection's settings follow a
record. An update calls it for the connections its plugin supplies. `handOver`
(`src/tools/plugin-install.ts`) calls it when a supplier is uninstalled, or updated to a version that
drops the server, for the next plugin that names it in install order. Nothing later would do that:
the remaining record already matches its catalog, so it offers no update.

It compares everything a connection takes from a record, in two halves:

| What changed | What happens |
|---|---|
| What its sign-in depends on, stored on the ref: endpoint, transport, scopes, authorization params, OAuth client (`signInDiffers`) | The OAuth records go, then the new ref is stored. It signs in again (`reconnectedConnectors`) |
| Only what its source reads from the record when it is built: a minted credential's audience and scope, the rejection text, whether it may send a request without a token (`sourceSettings`) | The source is built again and the sign-in stays. If the record now requires a sign-in and there is none, it asks for one. One in `reauth_required` stays there with its source stopped, until the user's Reconnect |
| Nothing | Only the supplier is stored |

A server name spelled differently also replaces a personal connection's source, which carries the
name its usage is recorded under.

A new setting that reaches a connection from its record belongs in one of those two functions.

- **Credentials go before new settings are stored**, so an interruption never leaves new settings
  beside old credentials. A retried update still reports the sign-in it owes.
- **A start under way on the old settings never registers**: taking the source down cancels it
  (`src/connectors/runtime/AGENTS.md`). Where the sign-in goes first, a start made before the new ref
  is stored still reads the old settings, so the connection is signed out again after the write: the
  source, and the state that start recorded.
- **A connection with no sign-in starts at once** and is not in `reconnectedConnectors`. A start that
  fails reads `dead`, which a recovery clears.
- **The supplier changes before the old record goes**, so a stopped removal that is run again finds
  the connection handed over and only finishes. If replacing the source is what stopped, the
  connection names its old supplier again, so the retry replaces it.
- **A handover never stops a removal.** A record that cannot be applied (no OAuth client set up, a
  broker on one side) leaves the connection as it was, still naming the removed plugin. The result
  carries a `warning`, and it is logged. An update is refused when its OAuth client is missing.
- **A handover asks no install permission.** The workspace's connector allow-list governs what may be
  installed, and both plugins already are.
- **A brokered connection is left alone**: its endpoint is the broker's session.
