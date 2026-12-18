# Versioning a contract

Every contract in this directory (`<name>/CONTRACT.md` and its document,
`schemas/contracts/<name>/v<major>/contract.json`) is versioned by this one rule. Each
`CONTRACT.md` points here and lists what a minor of that contract may add beyond the list
below; nothing else a contract says about its version overrides this file.

The key words MUST, MUST NOT, SHOULD and MAY are as in RFC 2119.

## 1. Numbers and compatibility

- **The version is `major.minor`**, in the document and in each implementation's declaration
  of what it implements. The document's URL names the major only (`…/<name>/v1/contract.json`).
- **The same major is compatible.** An implementation at `M.m` meets a need for `N.n` when
  `M = N` and `m >= n`. A host states the minor it needs and refuses an implementation below
  it; it ignores what a higher minor adds.
- **A minor is served in place**, at the same URL, replacing the document there.
- **A new major is a new document at its own URL** (`…/<name>/v2/contract.json`), beside the
  old one, which stays served.
- **1.0 is the first published version of each contract** (v0.88.0). From it, `v1/` changes
  only by a minor (§2); anything in §3 is `v2/`.

## 2. What a minor may add

A minor only adds what a host, implementation or client written against the earlier minor
either never receives or may ignore:

- a tool, with its schemas, markings and annotations;
- an optional input field;
- an output field (public outputs are open, so a client ignores a field it does not know);
- an error code, public or private, with the code of an earlier minor a server answers in its
  place to a call made at that minor (`host-context/CONTEXT.md` §8);
- a resource;
- a value of a public output that names one of a set, where the contract types it as a string
  whose description lists the known values (a client treats a value it does not know as
  unknown);
- what the contract's own versioning section adds to this list.

## 3. What needs a new major

Anything an earlier reader would misread:

- **a removal or a rename**: a tool, a field, an error code, a resource, a value;
- **a narrowing**: an input bound tightened, an input value refused that was accepted, a new
  `pattern` or `enum` on an input;
- **a new requirement**: an input field made required, or an output field a reader may rely on
  made optional;
- **a changed meaning**: what a tool does, what a field, value or error code means, or what a
  marking decides;
- **a change to an existing tool's `visibility`, `unattended`, `consent`, `annotations` or
  `loads`.**
  Each decides something a host or client acts on without asking again: who may call the tool,
  whether an unattended run may, whether a call's success records run consent and what it
  records, how a client treats
  the call (whether it asks a person before it, whether it may repeat it), and which files the
  host brings in before it. A host or client
  that read the earlier document would act on the old answer, so none of them changes in a
  minor.

## 4. What is never a contract change

- **An error's `error` text.** `code` is the API; `error` is free text for people and models,
  and an implementation MAY word it as it likes and change it in any release.
- **A tool's description**, which is the implementation's own words, not the document's.
- **Anything the contract says is the implementation's own** (its storage, its screen's
  internals, its configuration).

## 5. Deciding

A change to an emitted document is a contract change: decide which of §2 or §3 it is before
landing it. `bun run check:contracts` fails on a document that differs from its source, never on
a wrong decision; that is the reviewer's.
