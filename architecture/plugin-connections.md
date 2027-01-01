# Connections that plugins share

A server connects once per owner, however many installed plugins name it
([ADR-0077](../adr/0077-everything-installed-from-a-catalog-is-a-plugin-and-its-record-says-what-it-owns.md),
*Several catalogs side by side*). Two registry names that make one server name, such as
`com.acme/git-hub` and `com.acme/git_hub`, name one connection. Its settings are those of one plugin, its supplier: the first record
naming the server, in install order. The code is `src/tools/plugin-install.ts` (who supplies, and when
a connection moves) and `src/tools/connector-tools.ts` (how it moves).

## An update moves what its plugin supplies

When the new record changes the endpoint, transport, scopes, authorization params or OAuth client, the
connection's OAuth records go, then the ref is rewritten in place, and it signs in again
(`reconnectedConnectors`). Credentials go first so an interruption never stores new settings beside old
credentials. The move is judged against the plugin's current record as well as the stored ref, so a
retry of a stopped update repeats it until the new record lands. A connection another plugin supplies
is not changed, and a brokered one is left alone, since its endpoint is the broker's session.

## A supplier that leaves hands the connection over

`handOver` runs when a plugin is uninstalled, or updated to a version that drops the server, while
another record names it. The connection moves to the next plugin's settings. When they differ it signs
in again, or starts again if it needs no sign-in. Nothing later would move it: the remaining record
already matches its catalog, so it offers no update.

- **The plugin that created the connection (`installedBy`) also hands it over**, wherever its record
  sits. A plugin installed earlier can come to name the server by an update, which leaves the
  connection alone.
- **The move comes before the record changes**, so a stopped run does it again. It is judged against
  the stored ref only: a retry finds the new settings there and keeps any sign-in made since.
- **A start comes after the record changes.** A connection with no sign-in starts at once, and its
  credential settings are read from the connector list, which answers with the old record until then.
  The start is owed whenever the two records differ, not only when the ref changes: a minted
  connection's audience and scope are never on the ref, and a retry finds the ref moved and the source
  gone. It is not in `reconnectedConnectors`; a start that fails reads `dead`, which a recovery clears.
- **It never stops a removal.** Settings that cannot be applied (no OAuth client set up, a broker on
  one side) leave the connection as it was. The result carries a `warning`, and it is logged.
- **It asks no install permission.** The workspace's connector allow-list governs what may be
  installed, and both plugins already are.
