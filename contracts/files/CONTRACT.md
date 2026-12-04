# The files contract, `ai.nimblebrain.files` 1.0

An implementation of this contract keeps a deployment's files: their bytes, the record of each
file (its name, type, folder, tags and provenance), the catalog people and agents browse and
search, the text extracted from each body, and the screen. **The implementation owns its bytes
and its storage entirely; how and where it stores them is private to it.** The **host** (the
NimbleBrain runtime) takes every upload in at its doors and serves every body out, and decides
nothing about who may see a file: it asks the implementation. Bytes move between the two by
short-lived URLs the implementation issues (§7), never over MCP.

The contract is two things: this file, and one JSON document,
[`schemas/contracts/files/v1/contract.json`](../../schemas/contracts/files/v1/contract.json),
published at its `$id`. The document holds the identity, version, cardinality, every tool with
its visibility, unattended marking, annotations and its input and output schema, and the closed
list of errors. It is language-neutral. The TypeBox sources it is emitted from (`source/`) are
where it is authored, not part of it.

The key words MUST, MUST NOT, SHOULD and MAY are as in RFC 2119.

## 1. Identity, location, cardinality, tools

```json
{ "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://schemas.nimblebrain.ai/contracts/files/v1/contract.json",
  "contract": "ai.nimblebrain.files", "version": "1.0", "cardinality": "singleton",
  "tools": { "read": { "visibility": "public", "unattended": "allowed",
                       "annotations": { "readOnlyHint": true },
                       "input": { "$ref": "#/$defs/read_input" },
                       "output": { "$ref": "#/$defs/read_output" } }, "…": {} },
  "errors": { "public": ["…"], "private": ["…"] },
  "$defs": { "read_input": {}, "read_output": {}, "…": {} } }
```

- **`contract`** is the identity: a permanent reverse-DNS name, the name a plugin's
  `implements[].contract` uses. **`$id`** is where the document lives, stated in it and never
  derived from `contract`.
- **`version`** is `major.minor` (§14). **`cardinality`** is `singleton`: an instance has at
  most one enabled implementation, and a host that finds two refuses to start.
- **An implementation is one MCP server.** It serves every tool the document names, each with
  the input and output schema its `$ref` names in `$defs`, listing the definition itself as the
  tool's `inputSchema` and `outputSchema`, and each public tool with the `annotations` its entry
  states. It MAY serve more; a client ignores what it does not know. No schema refers to
  another, so every tool's schema reads whole.
- **Each tool is `public` or `private`** (§3), **and each public tool `allowed` or `refused`
  unattended** (§9). A private tool carries no `unattended` marking: no run ever reaches one.

| Tool | Visibility | Unattended | Annotations | Operation |
|---|---|---|---|---|
| `list` | public | allowed | `readOnlyHint: true` | One page of the caller's files, in a folder or across all, filtered, sorted, counted |
| `search` | public | allowed | `readOnlyHint: true` | The caller's newest files whose name, description or tags hold a text |
| `info` | public | allowed | `readOnlyHint: true` | One file's record, without its body |
| `read` | public | allowed | `readOnlyHint: true` | One file's extracted text, whole or by page, up to a byte bound |
| `create` | public | allowed | `destructiveHint: false`, `idempotentHint: false` | Store a file whose content the caller sends |
| `tag` | public | allowed | `destructiveHint: true` | Add and remove a file's tags |
| `move` | public | allowed | `destructiveHint: true` | Move files into a folder, all or none |
| `delete` | public | allowed | `destructiveHint: true` | Delete a file and its bytes |
| `create_folder` | public | allowed | `destructiveHint: false` | Create a folder |
| `update_folder` | public | allowed | `destructiveHint: true` | Rename or move a folder |
| `delete_folder` | public | allowed | `destructiveHint: true` | Delete an empty folder |
| `begin_upload` | private | — | — | Open an upload: answers its id and a short-lived upload URL |
| `complete_upload` | private | — | — | Make the file from an upload's body: answers its record |
| `resolve` | private | — | — | Up to 100 URIs in the caller's scope: each found, with its record and a short-lived download URL, or absent |
| `delete_workspace` | private | — | — | Purge every owner's files, folders and bytes in a workspace |

Every public tool that is not read-only is annotated `readOnlyHint: false` beside what the
table shows. A tool that removes or relocates anything (a tag, a file, a folder, a name) is
`destructiveHint: true`; one that only adds is `false`. A private tool carries no annotations: no agent sees it.

## 2. Scope and principal

**Every call carries the host context** ([`contracts/host-context/CONTEXT.md`](../host-context/CONTEXT.md)).
No schema in this contract has a workspace, owner, principal, clock or version input. This
contract reads `principal`, `workspaceId`, `ownerId`, `conversationId`, `runId`, `now`,
`unattended` and `contractVersion`.

- **A call sees the files visible to its owner; in 1.0, the files it owns.** Every public
  tool, `begin_upload`, `complete_upload` and `resolve` are walled to one workspace and one
  owner: a file belongs to the owner and workspace of the call that made it, and in 1.0 only
  that owner's calls in that workspace see it (§13). An upload belongs to the owner and
  workspace of the `begin_upload` that opened it, and only a `complete_upload` in that scope
  completes it.
- **`delete_workspace` is walled to one workspace** and carries no owner: it removes every
  owner's files there.
- **Out of scope is indistinguishable from absent.** Another owner's or another workspace's
  file, folder or upload answers exactly as one that does not exist (`file_not_found`,
  `folder_not_found`, `upload_not_found`, left out of lists, `found: false` from `resolve`).
- **A call missing what its tool is walled to, or missing `now`, reads and writes nothing**:
  `scope_missing` (§7, **The clock**).
- **Provenance comes from the context, never from arguments.** `create` and `begin_upload`
  record the context's `conversationId` and `runId` on the file they make (absent: `null`). The
  host stamps them on a `begin_upload` for a chat turn or a run as on any call it makes for
  one, after verifying the conversation is the caller's (§10).
- **Workspaces are the host's.** The implementation never decides whether a workspace exists;
  it creates whatever storage it needs on first use, and a workspace it holds nothing for reads
  as one with no files. Keeping files out of a deleted workspace is the host's invariant.
- **The principal** is `host` (the runtime) or `person` (a user, directly or through an agent or
  an app). A call that names no principal is not `host`. The host MAY call a public tool as
  `host`, walled to an owner, and it is answered as that owner's own call (§10 uses `read`,
  `list` and `delete` this way). A `host` call never carries `unattended`, and MAY carry `runId`
  and `conversationId` (host-context spec §7).

## 3. Public and private tools

**Public tools accept either principal. Private tools accept only `host`. A private tool called
by any other principal fails `forbidden`, checked before the input and the scope, and nothing
is read or written.** A host never offers private tools to agents and never lists them where
agents or MCP clients connect; the server's refusal is what makes them unreachable. A host MAY
expose the public tools under its own names (`files__<tool>`); the tools, schemas and behaviour
are unchanged.

## 4. Files, ids and the URI

- **A file is a record and a body**, both the implementation's. How it stores either, and how
  one names the other, is its own and never crosses the contract.
- **A file's id is minted by the implementation**, matches `^[a-z0-9][a-z0-9_-]{0,63}$`, is
  unique in the deployment, and is stable for the record's life. An id is never reused, so a
  link to a deleted file never reaches another one. A folder's id has the same grammar.
- **The top level is `null`.** It is no folder record and has no id: wherever an input or an
  output names a folder (`list`'s and `move`'s `folderId`, a folder's `parentId`, a record's
  `folderId`), `null` names the top level.
- **A file's URI is `files://<id>`**: bare, with no workspace and no owner in it. The workspace
  comes from the context of the call that reads it, and the owner from the identity in it, so
  the same URI resolves for its owner in its workspace and nowhere else. Public tools take the
  `id`; `create` and `complete_upload` answer the record, whose URI is `files://<file.id>`, and
  `resolve` takes URIs.
- **A file's body never changes.** There is no tool that rewrites content: a new body is a new
  file. A file made by `complete_upload` has the body measured at completion (§6, §7).
- **Every record field is present.** The file record states each of its fields on every
  answer; a field with nothing to say (no conversation, no run, no description, the top level)
  is `null`, never absent.
- **Folders are metadata.** Moving a file or a folder rewrites the record's place and touches no
  body. Sibling folder names are unique, compared case-insensitively. A record whose folder no
  longer exists reads as at the top level.
- **A folder name** is trimmed of surrounding space, and is then not empty, not `.` or `..`,
  at most 255 characters, and holds no `/`, `\` or control character. A name that breaks this
  fails `invalid_input`.
- **A folder path** (`create`'s `manifest.folder`, `begin_upload`'s `folder`) is folder names
  joined by `/`, top first; `""` or an absent path is the top level. A path that begins or ends
  with `/`, or holds an empty segment (`a//b`, a segment of only spaces), fails
  `invalid_input`: no `/` is trimmed and no segment skipped, so one path names one place.
- **A folder is at most 32 deep.** A top-level folder is at depth 1 and each folder inside one
  a level deeper. A folder path of more than 32 names, and a `create_folder` or `update_folder`
  that would put any folder (the one it names, or one inside it) deeper than 32, fail
  `invalid_input`.

**Bounds.** The schemas state each, and an input past one fails `invalid_input`:

| Field | Bound |
|---|---|
| a filename (`create`'s `manifest.filename`, `begin_upload`'s `filename`) | 1 to 255 characters (Unicode code points), none a control character (U+0000 to U+001F, U+007F) |
| a description | at most 2000 characters |
| tags | at most 50 in one list, each at most 64 characters; a file carries at most 50, so a `tag` whose `add` would pass 50 fails `invalid_input` |
| a folder name | the folder name rule above |
| a folder path | at most 32 names (above) |

## 5. Behaviour and outputs

The public tools' behaviour, where a schema cannot state it.

- **`list`** filters on the server, so the page, `total` and `facets` describe one set. With
  `folderId` (a folder's id, or `null` for the top level) it answers that folder's files (and
  its subtree's with `recursive`), the folders in it and the breadcrumb; without it, files
  across every folder and the folders whose name matches `query`. `folders` is empty when a
  kind, source, provenance, date, tag or MIME filter is set. `kinds` keeps the files whose
  record's `kind` is one named.
- **`total` and `facets` are optional.** An implementation that cannot count the whole set
  omits either. When present, `total` counts every match and each facet counts the matches for
  each value with every filter but its own. `total`, `facets`, `folders` and `breadcrumb`
  describe the whole set and are the same on every page.
- **`list` pages by an opaque cursor.** A page holds at most `limit` files (default 20), in the
  order `sort` and `order` name with the id breaking a tie, newest first by default.
  `nextCursor` is `null` on the last page. A client passes it back as `cursor` with the same
  filters and sort, unchanged, and never builds or parses one; a cursor passed with other
  filters fails `invalid_input`. Following the cursor never repeats or skips a file that
  existed when the first page was read; one added later MAY appear or be absent.
- **`search`** matches `query` case-insensitively as a substring of the filename, description
  and tags, and answers the newest up to `limit` (1 to 200, default 20), with `total` counting
  every match.
- **`create`** decodes `body` under `encoding` (base64 by default, verbatim UTF-8 with `text`),
  refuses base64 that is not the standard padded alphabet (`invalid_input`), and makes the file
  with `source: "agent"`, creating the folders `manifest.folder` names that do not exist (§4).
  It records the type **Types** (below) gives from `mimeType` and `filename`, and fails
  `type_not_allowed` for a type the implementation does not accept. It answers `{ file }`, the
  new record, the same shape as `complete_upload`'s answer.
- **`tag`** answers the tags after the change, removing after adding; **`move`** moves every
  id or none into a folder or, with `folderId: null`, to the top level; **`delete`**
  removes the file, after which it is absent everywhere and its bytes are the
  implementation's to remove (§7); **`delete_folder`** refuses a folder that holds files or
  folders (`conflict`).
- **`read`** is §8.

**Types.** A type is compared with its parameters (`;charset=…`) stripped, surrounding space
trimmed and case-folded; call that its bare type.

- **The recorded type.** `create` and `begin_upload` record the `mimeType` they are given,
  trimmed, with its case and parameters, when its bare type names a type: neither empty nor
  `application/octet-stream`. For an empty or `application/octet-stream` type the
  implementation MAY record a type it infers from `filename`, and otherwise records
  `application/octet-stream`. How it infers one is its own.
- **Which types are accepted is configuration.** An implementation MAY refuse a type, judged on
  the type it would record: `create` and `begin_upload` then fail `type_not_allowed` and write
  nothing. Which types it accepts is its configuration, not this contract's. The host's intake
  and serving allowlist is the host's (§10).
- **A file's kind.** Every record carries `kind`, the coarse class of its type: `image`, `font`,
  `data` (structured records: CSV, JSON, YAML, XML, a spreadsheet), `document` (text to read:
  plain text, Markdown, HTML, PDF, a word-processing document), or `other`. Which kind a type
  has is the implementation's; a record's kind is fixed for its life, since its type never
  changes. `list`'s `kinds` filters on it and `facets.kinds` counts it. `kind` is an open
  string: a later minor may add a value, and a client matches one it does not know to nothing.
- **A per-owner quota.** An implementation MAY bound what one owner's files hold in a workspace
  (their bytes, their count): a `create`, `begin_upload` or `complete_upload` that would pass
  the bound fails `quota_exceeded` and writes nothing (§11). The bound is its configuration.

**Outputs.** A success carries its payload in `structuredContent`, valid against the tool's
output schema, and a readable rendering in `content`.

- **A public answer about one file names it.** `create`, `info` and `read` each carry, in
  `content`, one `resource_link` block for the file: `uri` `files://<id>`, `name` its
  filename, `mimeType` its recorded type and `size` its size; never the body. A host
  presents it to the person (in a chat, as the file with a way to download it) and reads the
  body through its own `resources/read` of the URI (§10). Content blocks are presentation:
  `structuredContent` is unchanged by them, and a client that reads only it loses nothing.

- **Public inputs and outputs are open.** A client ignores an output field it does not know.
- **A value of a public output that names one of a set** (a record's `source` and `kind`) is typed as a
  string whose description lists the values 1.0 defines, because a later minor may add one. A
  client shows a value it does not know verbatim and matches it to nothing.
- **Every private input and every private output envelope is closed**
  (`additionalProperties: false`; for an input, the host context's one input rule,
  host-context spec §9). The file record inside a private output is the public one,
  open.

**The screen** is the resource `ui://files/browser`, MIME type `text/html;profile=mcp-app`. It
reads bodies through the host's `resources/read` of `files://` (§10), like any app. Its
internals and placement are the implementation's. **A `files://` URI is the host's**: the
server advertises no `files://` resource template and never answers `resources/read` of a
`files://` URI; the host advertises the template `files://{id}` and answers the read at its own
doors (§10.4).

## 6. Private tools

- **`begin_upload({ filename, mimeType, size, source, folder?, tags?, description?
  })`** opens an upload for a body of exactly `size` bytes, owned by the context's owner in its
  workspace, and answers `{ uploadId, url, method: "PUT", headers, expiresAt }`. `source` is
  the door the body comes through: `chat` (an attachment), `app` (an upload through an app or
  the REST door), `manual` (an upload a person made in the shell); `agent` is `create`'s alone.
  The file records the context's `conversationId` and `runId` (§2) and the type §5 **Types**
  gives. `folder` is a folder path (§4), checked here: a path that breaks §4's rules fails
  `invalid_input`. It fails `type_not_allowed` for a type the implementation does not accept,
  `too_large` for a `size` past its per-file limit, and `quota_exceeded` for a `size` its quota
  has no room for (§5). It makes no file: a file exists only once `complete_upload` answers.
- **`complete_upload({ uploadId })`** makes the file from the body last stored at the
  upload's URL and answers `{ file }`, the new record, whose URI is `files://<file.id>`: the
  same shape as `create`'s answer. The implementation measures the stored body itself: absent,
  or of a length other than the declared `size`, it fails `upload_incomplete` and the upload
  stays open until it expires. The body measured is the file's body: no PUT after completion
  changes it (§7). Its **completion window** runs until 300 seconds after `expiresAt`: within
  it, a body whose PUT began before `expiresAt` completes. An unknown or out-of-scope
  `uploadId`, or one past that window, fails `upload_not_found`. The record's `size` is the
  measured length and its `createdAt` the call's `now`. A quota with no room for the body fails
  `quota_exceeded`, and the upload stays open until it expires. A repeat for a completed upload
  is §12.
- **An implementation MAY end an open upload** before its window passes (one that keeps open
  uploads in memory ends them all when it restarts). `complete_upload` then fails
  `upload_not_found`, and the host begins the upload once more (§10.2).
- **`resolve({ uris })`** answers, for each URI in the order asked, `{ uri, found:
  true, file, download: { url, expiresAt } }` when the URI names a file the context's owner may
  see in the workspace, and `{ uri, found: false }` otherwise. It is the one place visibility is
  decided: the host serves a body only after `resolve` found it, under the caller's own context,
  and fetches it from the URL it answered. A URI repeated in one call is answered at each place
  it appears.
- **`delete_workspace({})`**, the workspace purge of the host-context spec (§10), removes every owner's files, folders and open uploads in
  the workspace, their bytes, and any storage the implementation holds for it, and answers
  `removed`: the count of files and of folders it removed, across every owner. Open uploads
  are removed with their bytes and not counted. Idempotent: a repeat answers zero counts.

**Why completion is a tool call.** The upload URL may point at a store that runs none of the
implementation's code (a presigned object-store URL), so the PUT's answer cannot make the
record. `complete_upload` is the one commit point every medium has: the implementation
measures what arrived, makes the record and answers it to the host in one call, and a host that
stops between the PUT and the call leaves only an upload that expires.

## 7. Bytes

**The implementation holds every body and moves it by URL.** It decides where bodies live
(a directory, a bucket, a database) and what each URL points at (a listener of its own, a
presigned object-store URL). The host never reads or writes its storage and holds no
configuration for it.

**A transfer URL** is the `url` of `begin_upload`'s answer (an **upload URL**) or of a
`download` in `resolve`'s answer (a **download URL**). Every transfer URL:

- **is a bearer capability** for one operation on one body: an upload URL accepts only `PUT`
  of that upload's body, and a download URL answers only `GET` of that file's body. Holding it
  is the authority; it carries no other credential and needs none from the host.
- **is unguessable**: it holds at least 128 bits from a cryptographically secure source, or a
  signature under a key only the implementation holds.
- **expires soon, and says when**: `expiresAt` is at most 300 seconds after issue for a
  download URL and at most 900 seconds for an upload URL. A request begun before `expiresAt`
  runs to its end; one begun after is refused. The host does not refuse a URL before trying it
  because of `expiresAt`; the URL's answer decides.
- **expires on the implementation's own clock** (**The clock**, below).
- **is absolute `http:` or `https:`**, at most 4096 characters, with no userinfo, on an
  origin the host is allowed to fetch from for the implementation's binding (§10). Which scheme
  a deployment uses is the deployment's choice.
- **MUST NOT appear** in a public output, an error, a log line, a span, the screen or any
  notification. It crosses only the private outputs above.

**What a URL serves.** A download URL answers `GET` with status 200, the file's exact body
streamed, unencoded, and its `Content-Length`. It MUST answer a `Range: bytes=a-b` with
`a ≤ b < size` with 206, `Content-Range: bytes a-b/size` and that range's `Content-Length`.
Every other `Range` (open-ended `bytes=a-`, a suffix `bytes=-n`, one past the end, several
ranges, one it cannot parse) it MAY answer as RFC 9110 says or ignore, answering 200 with the
whole body; the host never sends one (§10.4). An upload URL accepts a `PUT` of the body with
the `headers` `begin_upload` named, and answers a 2xx once the body is stored. Before the
upload completes, a PUT may be repeated; each replaces any earlier body, and
`complete_upload` measures the last one stored. **A completed file's body is the one measured
at completion; no later PUT changes it**: the URL MAY refuse a PUT after completion, or store
it where no file reads it. A PUT longer than the declared `size` is refused with a 4xx (413
where the implementation answers the PUT itself, an object store's own refusal otherwise) and
stores nothing: an earlier body stays as it was. After `delete` answers, no URL
issued since serves the file; one issued before serves it at most until it expires. That
window is unreachable from outside: only the host ever holds a download URL, and it fetches
from it at once after the `resolve` that answered it, under the caller's context.

**A local implementation** (one the host starts over stdio) serves its URLs from an HTTP
listener bound to a loopback address, on a port it chooses, started with the server. The
listener answers only `GET` of a live download token and `PUT` of a live upload token, each
exactly as issued (a different spelling that decodes to the same secret is not the token), and
answers every other request alike, with 404. It binds `127.0.0.1` or `::1` explicitly, never
`0.0.0.0` or `::`; compares tokens in constant time; keeps tokens out of its access logs; and
sends no CORS headers. An implementation the host reaches by URL serves its URLs from its own
origin, or from an origin its operator lists for its binding (an object store's, for presigned
URLs). It documents which origins it issues so the operator can list them.

**The host's side of a transfer:**

- It accepts only a URL valid against the rules above.
- **It fetches only from a destination the binding authorises**: the origin of the binding's
  own server URL, an origin the operator lists for the binding (exact scheme, host and port),
  or, for a binding the host starts over stdio, a loopback address on any port. Any other URL
  is a failed transfer, and the host sends it no request.
- **It checks the address it connects to.** It resolves the host once, refuses a name that
  resolves to a loopback, link-local, unspecified or multicast address, and connects to the
  address it checked. Loopback is reached only as a literal address, and only for a stdio
  binding.
- It follows no redirect: a 3xx answer is a failed transfer.
- It sends no credential, cookie or header of its own beyond `Content-Length`,
  `Accept-Encoding: identity`, on a `GET` an optional single `Range`, and on a `PUT` the
  `headers` `begin_upload` named. It refuses an upload whose `headers` name `Host`,
  `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, `Expect`, `TE`, `Trailer`,
  `Keep-Alive`, `Cookie`, `Authorization` or any `Proxy-*` field, compared case-insensitively.
- On a `GET` it sends a `Range` only as `bytes=a-b` with `a ≤ b < size` of the record.
- A `GET` succeeds only on 200, or on 206 when the host sent a `Range`; a `PUT` only on a 2xx.
  Any other answer (a 416 among them) is a failed transfer, and so is an answer with a
  `Content-Encoding` other than `identity`.
- **Before it writes a byte onward**, the host checks that the answer's `Content-Length` is
  present and equals the record's `size` (for a 206, the range's length, with a
  `Content-Range` naming the range it asked for). It sets its own `Content-Length` from the
  record, counts while streaming, and aborts on an overrun or a short read. A failed transfer
  serves nothing.
- It never hands a transfer URL to an agent, an app, a browser or any client. A direct upload
  or download by a client is a later, explicit capability, not part of 1.0.

**The clock.** This contract follows the host context's clock rule
([`contracts/host-context/CONTEXT.md`](../host-context/CONTEXT.md) §2), and a call without `now`
fails `scope_missing`. Every instant a call records is that call's `now`: a file's and a
folder's `createdAt`, whichever tool made it (`create`, `complete_upload`, `create_folder`, a
folder a path creates). The rule's exception names one thing here, **the transfer clock**:
serving a transfer URL is a decision taken outside any call, so it runs on the
implementation's own clock, and so does everything judged against a URL's expiry, so one
comparison never mixes two clocks:

- a transfer URL's `expiresAt`, issued on that clock by `begin_upload` and `resolve`;
- serving or refusing a request at the URL;
- `complete_upload`'s completion window (§6) and §12's window for a repeat;
- removing an expired upload's bytes.

Nothing else reads that clock.

**Removing bytes is the implementation's alone.** It removes a file's bytes after `delete`, a
workspace's after `delete_workspace`, and an upload's when it expires uncompleted; when is its
own. The host never deletes a body and has no way to.

**No file is removed by age.** An implementation MUST NOT remove a file, its bytes or its
folder by age on its own. They go only when a call of this contract removes them. An upload
not yet completed is no file: it, and every transfer URL, still expire as this section and §6 say.

**What crosses MCP, and its limits:**

| Crosses MCP | Limit |
|---|---|
| `create`'s `body`, inbound | at most 4 MiB (4,194,304 bytes) decoded; `too_large` beyond it |
| `read`'s text, outbound | at most `maxBytes`, and at most 1 MiB (1,048,576 bytes), of UTF-8 across `extractedText` or `pages` |
| records, folders, URIs, transfer URLs | as their schemas bound them |

**A server the host reaches over HTTP accepts an MCP request body of at least 8 MiB**
(8,388,608 bytes), so a `create` whose body is 4 MiB decoded fits as base64 with its envelope
and is answered by the tool (`too_large` past the limit), never refused by the transport.

**What never crosses MCP:** an upload's body, and every body the host serves (a download, a
`resources/read` of `files://`, a body rehydrated into a prompt, a connector's host-resources
read). Those move by transfer URL; `read` never answers a body, in base64 or any other form.

## 8. Extraction and `read`

**Extraction is the implementation's**, run in its own process, never the host's. In 1.0 it
covers at least these, among the types it accepts: every `text/*` type, JSON, XML and YAML,
PDF, DOCX and XLSX. An image, a font, an archive or other binary has no text.

- **Extraction is bounded by the text it keeps, not by the input.** The implementation sets its
  own bound on the text it answers (at most the 1 MiB of §7) and on the work an extraction may
  do (memory, pages, time). It refuses before parsing a body whose extraction it can tell
  would pass them, and stops one that passes them while it runs; no body exhausts the
  implementation. A refused, stopped or failed extraction is a body with no text, never a
  partial parse of one past its bound.
- **`read({ id, maxBytes? })`** answers the record's `id`, `filename`, `mimeType` and `size`,
  and `extractedText`: the text up to the lesser of `maxBytes` and the implementation's bound,
  cut at a character boundary, with `truncated` saying whether it stopped there, or `null` for
  a type with no text or an extraction that failed, with `truncated: false`. A failed
  extraction is not an error.
- **`read({ id, pages, maxBytes? })`** answers the text of those 1-based pages of a paged
  document (a PDF in 1.0), at most 10 a call: `totalPages`, `requestedPages` (sorted, each
  once), `missingPages` (past the end) and `pages[]` (`{ page, text, truncated, empty }` for
  each page that exists, in order), with `extractedText: null` and the top-level `truncated:
  false`, which describes `extractedText` alone. Each page's `truncated` says whether that
  page's text stopped at the bound. The pages' text together holds at most the same bound,
  spent in page order. A file with no pages fails `not_paged`; an extraction that fails
  fails `extraction_failed`.
- **The implementation MAY keep what it extracted** to answer the next `read` without parsing
  again. How is its own.

## 9. Unattended calls

- **Every public tool is `allowed`**: a run may read, write, file and delete its owner's files,
  since none of them sets up work that outlives the run. **A private tool is never reachable
  from a run**, and carries no marking: a run's calls are `person`, which a private tool
  refuses `forbidden` (§3).
- The host stamps `unattended: true` and `runId` on every call a run makes, so a file a run
  creates carries the run. The host's own calls made for a run (`host` principal) carry `runId`
  and never `unattended`.

## 10. The host's obligations

The host owns intake and serving, and asks the implementation everything about records,
visibility and bytes.

1. **Files are off when nothing implements this contract.** With no enabled implementation,
   the host offers no `files__` tools, refuses attachments and uploads, and its file routes
   answer that files are disabled.
2. **One intake for every door.** A chat attachment, an upload through the REST door or the app
   bridge, and any later door take the same path:
   - The host checks what it can before opening any upload: the count, each body's size, the
     total, and the host's own type allowlist, which is host configuration (§5 **Types**).
   - Before it stamps a `conversationId` on `begin_upload`, the host verifies that the
     conversation is the caller's in this workspace. For a chat turn the conversation id is
     minted before intake, so every file's record names the conversation it was attached in.
   - For each body it calls `begin_upload` as `host`, walled to the workspace and the uploader,
     with the turn's `conversationId` or the run's `runId` in the context, streams exactly
     `size` bytes to the upload URL (§7), and calls `complete_upload`. It never holds a whole
     body in memory to measure it.
   - **One retry after `upload_not_found`.** When `complete_upload` fails `upload_not_found`
     (the implementation ended the upload, §6), the host begins that body once more:
     `begin_upload`, the PUT, `complete_upload`. A second failure fails the body.
   - **The REST door is per file**: each file is taken in, or refused, on its own.
   - **A chat turn is all or none.** The host opens no upload until every file of the turn
     passes its checks, and completes none until every PUT has succeeded. If any PUT or
     `complete_upload` fails (after the retry above), it deletes, with `delete` as `host`
     walled to the uploader, every
     file of the turn already completed, and the turn is refused. The uploads it never
     completed expire.
3. **The model's view of an attachment.** For a file whose type has text, the host calls `read`
   as `host`, walled to the uploader, with a `maxBytes` of its choosing, and puts the text in
   the message; an image or a PDF travels as a `resource_link` to its `files://` URI. The host
   runs no parser.
4. **Serving bytes, at every door, through `resolve`.** The browser download door,
   `resources/read` of a `files://` URI at the MCP door and the app bridge, an image or a PDF
   rehydrated into a model's prompt, and a connector's host-resources read: each calls
   `resolve` as `host` with the caller's own workspace and owner, and, when the file is found,
   streams the body from its download URL. Absent is not found, at every door alike. Every
   door names the workspace it serves from; none locates a file without one.
   - The host serves the body with its own headers and passes none of the URL's answer through
     but its length and, for a range, its `Content-Range`. **The browser download door supports
     a single `Range`**: from the record's `size` the host rewrites `bytes=a-b`, `bytes=a-` and
     `bytes=-n` to the `bytes=a-b` the URL must answer (§7), answers 416 itself for one that is
     unsatisfiable, and serves any other `Range` whole. On that door: `Content-Type` the
     record's type when it is on the host's serving allowlist and `application/octet-stream`
     otherwise, `X-Content-Type-Options: nosniff`, a
     sandboxing `Content-Security-Policy`, `Content-Length` from the answer, and a
     `Content-Disposition` whose filename the host sanitised (no control characters, quotes or
     path separators; RFC 6266 `filename*`). It never writes the record's filename or type into
     a header unchecked.
   - A model that cannot take a PDF's bytes gets its text from `read` instead. The listings
     these doors offer (`resources/list` of files, a connector's host-resources list) come from
     `list`. Each door that answers `resources/read` of `files://` advertises the template
     `files://{id}` in its `resources/templates/list`.
5. **`filesWritten` for tasks.** The host records the files a run wrote from its own record of
   the `create` calls the run made to this contract: for each that succeeded, the URI
   `files://<file.id>` and the `file.filename` from that call's output. It never parses any
   other tool's output for files.
6. **Purging a workspace.** Before it calls `delete_workspace`, the host refuses every files
   call for that workspace at every door, so nothing is written there while the purge runs. It
   then calls `delete_workspace`, and the implementation removes the workspace's files and
   bytes. The implementation only ever purges when the host says so.
7. **The context.** The host stamps `now` on every call, `conversationId` during a chat turn
   and `runId` during a run on every call it makes for them, and overwrites any a caller
   supplied. A `host` call never carries `unattended`.
8. **Transfer URLs stay inside the host** (§7): it never logs one, shows one or passes one on.
9. **Transfer destinations are the operator's.** A binding authorises its own server's
   origin, the origins its operator lists for it, and, when the host starts it over stdio,
   loopback. Nothing else. The host enforces this on the resolved address (§7). The list, and
   whether a destination needs TLS, are host configuration, not fields of this contract.

## 11. Errors

The document's `errors` is the closed list. A failed call writes nothing.

- **Public tools, and a tool name the server does not have**: `isError: true`, text JSON
  `{ code, error }`. `code` is one of `file_not_found`, `folder_not_found`, `conflict`,
  `not_paged`, `extraction_failed`, `too_large`, `type_not_allowed`, `scope_missing`,
  `invalid_input`, `quota_exceeded`, `unknown_tool`.
- **`code` is the API; `error` is free text** for people and models. An implementation words
  it as it likes and MAY change it in any release (`contracts/VERSIONING.md` §4); a caller
  decides on `code`, never on the text.
- **Private tools**: `isError: true`, text JSON `{ code, error }`. `code` is one of
  `forbidden`, `invalid_input`, `scope_missing`, `too_large`, `type_not_allowed`,
  `upload_not_found`, `upload_incomplete`, `quota_exceeded`, `internal_error`. `error` is diagnostic only. A URI
  `resolve` cannot find is an answer (`found: false`), not an error.
- **`quota_exceeded`**, public and private, is a refusal for a limit of the implementation's
  own configuration (a count, a size or a rate it allows, such as §5's per-owner quota), not
  one this contract states; nothing was written. A limit the contract states keeps its own
  code.
- No error carries a transfer URL or names where a body is stored.
- A refusal before any tool runs (a missing credential, `context_mismatch`) is the transport's.

## 12. Idempotency

- **`complete_upload` is idempotent per upload.** A repeat for an upload already completed
  answers the first call's `{ file }` unchanged (a tag or a move since does not change it) and
  makes nothing, while both hold: the file exists, and the upload's completion window (§6)
  lasts. Once the file is deleted, or the window has passed, a repeat fails
  `upload_not_found`. The host MAY retry `complete_upload` within the window, and a host that
  lost an answer retries it safely. An implementation that ended the upload (§6) answers a
  repeat `upload_not_found` too, and the host begins it once more.
- **`begin_upload` is not idempotent**: each call opens a new upload. One never completed
  expires and its bytes are removed (§7).
- **`create` is not idempotent**: each call makes a new file.
- `delete` and `delete_folder` fail `file_not_found` and `folder_not_found` for what is absent.
  `delete_workspace` is idempotent.

## 13. Never in the contract

- **The storage.** No path, file handle, query, table, bucket, object key or layout crosses the
  contract, and the host holds no configuration for it. A transfer URL is opaque to the host.
- **Bodies on MCP** beyond §7's table.
- **The host's serving machinery**: routes and their paths, caches, timeouts.
- **Sharing.** A call sees the files visible to its owner, and in 1.0 those are the files it
  owns. Visibility beyond the owner is a later minor, decided by the implementation (in
  `resolve` and the public reads), never by widening the host's reads.
- **Type policy.** Which types an implementation accepts, how it infers a type from a filename
  and which kind a type has are its own; which types the host takes in and serves as
  themselves are the host's.
- **Direct transfers by a client.** A transfer URL reaches no agent, app or browser in 1.0.
- **Archive and restore, and when a workspace is purged.** A workspace's files are purged when the host says so and
  not before; any window before that is the host's.
- **Credentials and the carriage of the context**, which the host-context spec owns.

## 14. Versioning

The version is `major.minor`, and the rule for what a minor may add and what needs a new major
is [`contracts/VERSIONING.md`](../VERSIONING.md), shared by every contract. For this contract:

- **1.0 is fixed.** It is the version v0.88.0, the first release to serve it, publishes, and the
  version hosts and implementations are built against. It changes only by a minor that adds
  (`contracts/VERSIONING.md` §2); a removal, a rename, a narrowing or a changed meaning is a new
  major at `v2/`, and `v1/` stays served.
- **A minor may also add** a paged type for `read`, or a value of a public output's string set
  (a record's `source` or `kind`, §5).
- **Versioning holds both ways.** Every call carries the version of this contract the host
  binds the implementation under, as the host context's `contractVersion` (host-context spec,
  §8), and an implementation MUST NOT answer a field that version does not define.

## 15. Differences from the files tools these replace

The public tools keep the names, inputs and outputs agents and the screen use. Every
difference:

- **`read_pdf_pages` is folded into `read`.** `read` takes an optional `pages` (the same 1-based
  list, at most 10) and, with it, answers `totalPages`, `requestedPages`, `missingPages` and
  `pages` beside the record's fields, with `extractedText: null`. Its errors are `not_paged` and
  `extraction_failed`.
- **`read` takes an optional `maxBytes`** (1 to 1 MiB) that bounds the text it answers.
- **`list` pages by an opaque cursor.** `offset` is gone; `cursor` is an input and `nextCursor`
  an output. `total` and `facets` are optional (§5).
- **The top level is `null`**, not the id `root`, in `list`'s and `move`'s `folderId` and a
  folder's `parentId` (§4).
- **`search`'s `limit` is an integer from 1 to 200.**
- **`create`'s body is bounded** at 4 MiB decoded (`too_large`), it answers `{ file }`, the
  whole record, and a type the implementation does not accept is `type_not_allowed`.
- **Inputs are bounded** (§4 **Bounds**): filenames, descriptions, tags and folder depth.
- **Errors are `{ code, error }`** with the closed codes of §11, not a bare `{ error }`. A
  caller decides on `code`; the text is free (§11).
- **Annotations are stated for every tool**: `destructiveHint: true` on `tag`, `move`,
  `update_folder`, `delete` and `delete_folder`, `destructiveHint: false` on `create` and
  `create_folder`, and `idempotentHint: false` on
  `create`.
- **Ids are the implementation's.** A folder id is matched by the grammar of §4 instead of one
  implementation's `fd_` and 24 hex characters.
- **A record's `source` is an open string** in outputs (its four values unchanged). The record
  carries `kind`, every field on every answer (`null` when it has nothing to say), and no
  `ownerId`, `workspaceId`, `deleted` or `deletedAt`: the owner and workspace are the call's,
  and a live record is never deleted.
- **`createdAt` is the call's `now`** (§7, **The clock**).
- **`runId` comes from the host context** (`runId`, host-context spec §5).
- **Sizes are integers**: a record's `size`, `read`'s and `create`'s are `integer`, at least 0.
- **The host's doors change with it** (not tools of this contract): every door that serves a
  file names its workspace, because `resolve` is walled to the workspace in the caller's
  context; an attachment's text reaches the prompt through `read`.

## 16. Conformance

The conformance runner speaks only MCP (and HTTP to the transfer URLs it is answered) to an
implementation and reads only this document. An implementation is conformant when it holds
every rule this file states; the runner checks at least:

- every tool's schemas and annotations, the walls (owner and workspace), and the principal rule
  (each private tool answers a `person` with `forbidden`);
- the clock: `scope_missing` for a call without `now`, and `createdAt` the `now` of the call
  that made the file or folder;
- the record: every field present, `kind` a string on every record, `null` for the top level
  in inputs and outputs, `create` and `complete_upload` answering `{ file }` alike;
- the bounds: a filename of 256 characters or with a control character, a description past
  2000 characters, more than 50 tags (and a `tag` that would pass 50), a tag past 64
  characters, a folder path of 33 names and a folder moved 33 deep, each `invalid_input`;
  `quota_exceeded` from `create` and `begin_upload` when the runner is told the
  implementation's quota;
- that `resolve` called as `host` with a `runId` in the context succeeds;
- an upload end to end: `begin_upload`, a PUT of the body, `complete_upload`, then `resolve`
  and a GET of the download URL answer the same bytes; `upload_incomplete` for a missing or
  short body; a repeated PUT replacing the earlier body; a PUT past the declared size refused
  and storing nothing; a PUT after completion changing nothing a GET answers; a
  `Range: bytes=a-b` answered 206 with `Content-Range` (no other form is required);
  `upload_not_found` for another owner's upload; `complete_upload` idempotent,
  `upload_not_found` once its file is deleted, and succeeding up to 300 seconds past
  `expiresAt` for a PUT begun before it; `too_large` from `begin_upload`, a specific type
  recorded as given, and `invalid_input` for a folder path §4 refuses;
- that every transfer URL meets §7 (scheme, expiry bound, one operation: a download URL refuses
  `PUT`, an upload URL refuses `GET`), and that none answers a redirect;
- that `create`'s body round-trips unchanged through `resolve` and its download URL,
  a body of exactly 4 MiB stored, `too_large` past it (with a request of nearly 8 MiB answered
  by the tool), `type_not_allowed` for a type the runner is told the implementation refuses,
  `invalid_input` for unpadded or base64url bodies and for a folder path §4 refuses;
- that a file and its folder are still listed, and the file's bytes served, at a `now` years
  after the file was made;
- `resolve` found for the owner and absent for another owner, another workspace and a deleted
  file, and that no download URL issued after `delete` serves the body;
- that `create`, `info` and `read` each answer one `resource_link` to the file, with its
  recorded type and size;
- `list`'s cursor (every file once across pages, `invalid_input` for a cursor with other
  filters), `read`'s bound and `maxBytes`, pages (the top-level `truncated` false, each page's
  its own), `not_paged`;
- that no public output, error or screen carries a transfer URL or a body;
- that the server answers no `resources/read` of a `files://` URI and advertises no
  `files://` resource template;
- that every private answer is valid against its closed schema at the stated
  `contractVersion`.

**Timing cases.** The cases that wait for a transfer URL to expire run only when the
implementation issues URLs that expire within 15 seconds of issue; otherwise the runner skips
each, saying why. An implementation MAY offer URL lifetimes shorter than §7's bounds, as an
option for testing or any other reason: any lifetime within those bounds conforms. The case
that an upload past its completion window is `upload_not_found` waits 300 seconds past
`expiresAt`, so it runs only when the runner is asked to wait, and is skipped, saying so,
otherwise.

The document is also held by unit tests: it compiles whole as JSON Schema 2020-12, every
`$ref` resolves, every tool carries its markings and every public one its annotations, every
public tool is allowed unattended and no private one carries an unattended marking, every
private input is closed, transfer URLs appear only in private outputs, and nothing names a blob key or a
storage location.

TypeScript types are emitted from the document's `$defs` beside it, at
[`schemas/contracts/files/v1/types.d.ts`](../../schemas/contracts/files/v1/types.d.ts). Generate types
for another language from the same `$defs` (draft 2020-12); never write them by hand.