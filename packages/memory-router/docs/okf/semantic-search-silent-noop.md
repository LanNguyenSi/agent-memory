---
type: invariant
title: Semantic search's silent-no-op contract, and its loud counterpart
description: The conditions known at the time of writing under which semanticSearch() returns an empty array instead of throwing, with the stderr visibility of each, the errors that can propagate out of it instead, and how each of its callers, and each other openIndex() caller, handles those errors.
tags: [semantic-search, silent-no-op, embedding-index, provenance, native-deps]
timestamp: 2026-12-24T06:40:34Z
sources:
  - packages/memory-router/src/embed/indexer.ts
  - packages/memory-router/src/embed/index-store.ts
  - packages/memory-router/src/embed/fts-warning.ts
  - packages/memory-router/src/error-summary.ts
  - packages/memory-router/src/embed/keyword.ts
  - packages/memory-router/src/embed/provider.ts
  - packages/memory-router/src/router.ts
  - packages/memory-router/src/cli.ts
  - packages/memory-router/src/index.ts
  - packages/memory-router/src/mcp/server.ts
  - packages/memory-router/src/lint/conflicts.ts
  - packages/memory-router/src/consolidate/near-dupes.ts
  - packages/memory-router/tests/blend.test.ts
  - packages/memory-router/tests/fts-warning-hygiene.test.ts
  - packages/memory-router/tests/router-error-hygiene.test.ts
  - packages/memory-router/docs/scoring.md
---

# Semantic search's silent-no-op contract, and its loud counterpart

`semanticSearch()` (`packages/memory-router/src/embed/indexer.ts:673-684`)
is designed to return `[]`, not throw, when a corpus is not set up for
semantic search; since schema v4 it is a thin wrapper over the shared
engine `runBlendedSearch()`
(`packages/memory-router/src/embed/indexer.ts:465-604`) with the keyword
path disabled, and the contract below covers the wrapper and its
`blendedSearch()` sibling alike. Since schema v3 it scores each memory as
the better of its document vector and its best body chunk, so it runs two
KNN queries (`store.search` and `store.searchChunks`,
`packages/memory-router/src/embed/indexer.ts:536-537`) and merges them by
id; both paths are covered by the same contract. Separately, a set of
integrity and provenance checks in the same subsystem throw instead, and
what an operator sees for such a throw depends on which caller invoked
the search. Confusing "no results" with "a real error some caller turned
into no results" is the trap this doc closes.

The call sites below are the ones among the hits of
`rg -n 'semanticSearch\b' packages/memory-router/src` at the time of
writing (comments, imports, and the definition set aside):

- `resolveBlended()` (`packages/memory-router/src/router.ts:256`), used by
  the `UserPromptSubmit` hook, MCP `memory_resolve`, and
  `memory-router eval`. Since schema v4 its default search entry point is
  `blendedSearch()` (`packages/memory-router/src/embed/indexer.ts:691-699`),
  which returns `{ semantic, keyword, answered }` and shares one store open and one
  query embedding with the keyword pass.
- `resolveConfidence()` (`packages/memory-router/src/router.ts:81`), used
  by `memory-router test --semantic`.
- MCP `memory_search` (`packages/memory-router/src/mcp/server.ts:85-90`),
  which calls it directly.
- The package entry point re-exports it
  (`packages/memory-router/src/index.ts:35`), so a library consumer can
  call it as well; `blendedSearch` is exported next to it
  (`packages/memory-router/src/index.ts:36`).

## Silent-`[]` paths

The paths known at the time of writing, from
`rg -n 'return \[\]|\.filter\(' packages/memory-router/src/embed/indexer.ts packages/memory-router/src/embed/index-store.ts`
plus a reading of `search()`
(`packages/memory-router/src/embed/index-store.ts:1347-1390`) and
`searchChunks()` (`packages/memory-router/src/embed/index-store.ts:1402-1443`)
for a KNN query that itself returns no rows:

| # | Condition | Where checked | stderr |
|---|---|---|---|
| 1 | No embedding provider resolvable | `resolveProviderConfig` returns `null`, `packages/memory-router/src/embed/indexer.ts:473-474` | none |
| 2 | Embedding index file does not exist on disk | `existsSync(idx)` is false, `packages/memory-router/src/embed/indexer.ts:477-484` | one line per process (`missingIndexWarned`, `packages/memory-router/src/embed/indexer.ts:478-479`) |
| 3 | Index exists, nothing has ever been embedded into it, and no width is recorded yet (see the `lint --conflicts --semantic` note below) | `dimensions === null`, `packages/memory-router/src/embed/index-store.ts:1352` | none |
| 4 | Index had entries, but all of them were later removed (the rebuild's removal loop, `packages/memory-router/src/embed/indexer.ts:313-316`, deletes each entry's vector row, `packages/memory-router/src/embed/index-store.ts:1015-1039`) | the vector table keeps its recorded width, so `search()` passes the `dimensions` guard and the KNN query returns no rows | none (`countEntriesWithStaleModel` is 0) |
| 5 | Every row inside the KNN window carries a different model tag (or a pre-v2 `NULL` tag) than the caller's model: the window starts at `k` and widens x4 per retry up to sqlite-vec's 4096-row KNN ceiling (`MAX_KNN_K`), and the search stops early once the index is exhausted, so this needs at least that many stale rows nearer to the query than the nearest current-model row | model filter inside the widening loop, `packages/memory-router/src/embed/index-store.ts:1363-1385` (documents) and `:1415-1424` (chunks) | see below |
| 6 | A returned hit's `id` is not in the caller's loaded-memories map (the memory was removed from disk since it was indexed) | `byId` filter, `packages/memory-router/src/embed/indexer.ts:561-580` | none |

A memory whose chunks are absent or all stale scores on its document
vector alone: `searchChunks()` returns `[]` when the file has no chunk
tables or no chunk rows yet (a v2 index migrated but not yet re-indexed,
`packages/memory-router/src/embed/index-store.ts:1407-1409`), and that
path is silent by design. It can only ever lower the chunk contribution,
never the document one, so it never produces an empty result on its own.

Row 5 is the path that coincides with the stale-model line
(`packages/memory-router/src/embed/indexer.ts:498-503`). That line is
written the first time in a process that a call opens the index and finds
at least one stale-model row in it (`staleModelWarned`,
`packages/memory-router/src/embed/indexer.ts:499-500`), whether or not
that call's results lost anything to the filter, and it reports a
corpus-wide count, not which query was affected. Later calls in the same
process stay silent, and a call that finds no stale rows does not use up
the one warning. Row 5 is no longer a crowding-out case: `search()` filters by model while
it widens the KNN window (`packages/memory-router/src/embed/index-store.ts:1363-1385`),
so stale rows inside the top `k` no longer take slots that current-model
rows just outside it should fill. A query returns fewer than `k` results
only when fewer than `k` current-model rows exist within the reachable
window, that is the whole index, or its 4096 nearest rows when the index
is larger than sqlite-vec's KNN ceiling. A `k` above 4096 with a model
filter returns at most 4096 hits instead of throwing (the no-filter path
still throws). Cost: one KNN pass when the first `k` rows suffice,
otherwise up to one extra full-table KNN scan per x4 widening (bounded by
the ceiling), with no schema change to existing index files.
`searchChunks()` widens the same way but stops on `k` DISTINCT memory ids
rather than `k` rows, keeping one best chunk per id
(`packages/memory-router/src/embed/index-store.ts:1423-1436`), because a
long memory's own chunks would otherwise fill any plain `LIMIT` and crowd
every other memory out of the top k.

Row 1 is easy to misread as "operator never configured embeddings."
`resolveProviderConfig({ autoDetectOllama: true })`
(`packages/memory-router/src/embed/indexer.ts:473`,
`packages/memory-router/src/embed/provider.ts:199-223`) auto-detects a
local Ollama endpoint when no provider is set explicitly and no
`OPENAI_API_KEY` is present
(`packages/memory-router/src/embed/provider.ts:218-221`), so an
unconfigured machine reaches row 2 instead. The `null` return comes from
`MEMORY_ROUTER_EMBED_PROVIDER=openai` set with no `OPENAI_API_KEY`
(`packages/memory-router/src/embed/provider.ts:206-211`), a fail-open for
an explicit misconfiguration.

The schema v4 keyword pass follows the same silent-no-op contract and
adds no new way for the search to fail: `semanticSearch()` never runs it
(the wrapper passes `keywordEnabled: false`,
`packages/memory-router/src/embed/indexer.ts:673-684`), in
`blendedSearch()` any throw from the whole pass degrades to an empty
keyword list with one stderr line per process
(`packages/memory-router/src/embed/indexer.ts:587-597`), the store-level
FTS reads degrade their own errors to empty results and write one visible
stderr line too (`warnFtsFailed` plus the shared once-per-process flag
`warnKeywordPathOnce`,
`packages/memory-router/src/embed/index-store.ts:105-109` and
`packages/memory-router/src/embed/fts-warning.ts:32-37`, so a corrupt or
dropped `chunks_fts` table is never silent: `ftsDocCount`
`packages/memory-router/src/embed/index-store.ts:1155-1169`, `ftsMatch`
`packages/memory-router/src/embed/index-store.ts:1171-1193`), and an
index file that predates v4 simply has no `chunks_fts` table for the
open-time probe (`packages/memory-router/src/embed/index-store.ts:741`)
to find - keyword matches then stay empty until a rebuild back-fills it,
while a read-only open still neither creates nor migrates the table (the
same rule as the v3 chunk tables above). That keyword line is counted
per process and not per path: the pass-level warning and the store-level
one take the same flag, so a run that trips the pass-level throw and a
store-level FTS error as well still writes exactly one of them. Both
forms name only the error class and the SQLite result code (e.g.
`SqliteError (SQLITE_ERROR)`, through `errorSummary`,
`packages/memory-router/src/error-summary.ts:22-28`, re-exported by
`packages/memory-router/src/embed/fts-warning.ts:21` and `:39` so both keyword
paths keep requiring one module) and never the error message: an SQLite FTS
error message can quote back part of the
phrase it was given, and that phrase is built from the user's prompt, so
echoing the message (the `String(err)` this used to print) would copy
prompt text into whatever collects the hook's stderr. Only id tokens are
ever queried
(see `isIdToken` in `packages/memory-router/src/embed/keyword.ts`), so
the FTS reads a prompt costs are two per id token at most, and a prompt
without one reads the FTS index not at all. Since an id PART of a larger
token (a `task:4e7729ab` or `src/a1b2c3.ts` reference) now counts as an
id token for this bound, a token with several id parts costs two reads
per part; the bound is a cost description, not a cap - there is no code
limit on how many id tokens one prompt may carry.

## Errors that can propagate out of `semanticSearch()`

The throws known at the time of writing on the `semanticSearch()` path,
from `rg -n 'throw ' packages/memory-router/src/embed/index-store.ts packages/memory-router/src/embed/indexer.ts`
(this does not enumerate errors raised inside `better-sqlite3` or
`sqlite-vec` themselves):

- Provider mismatch, in `openIndex()`
  (`packages/memory-router/src/embed/index-store.ts:644-655`): the index
  recorded a different `embed_provider` than the active config.
- Legacy provenance, in `openIndex()`
  (`packages/memory-router/src/embed/index-store.ts:668-686`): a
  pre-provenance index whose rows carry a different model tag than the
  active config.
- Other open-time integrity errors in `openIndex()`: an invalid, too-new,
  or unmigratable schema version (`applyMigrations`,
  `packages/memory-router/src/embed/index-store.ts:287`, `:292`, `:301`,
  run on this writable open at
  `packages/memory-router/src/embed/index-store.ts:572`), an unreadable
  vector-table width (`packages/memory-router/src/embed/index-store.ts:534-538`,
  and the same recovery for the v3 chunk table at
  `:553-557`), recorded dimensions that disagree with the vector table
  (`packages/memory-router/src/embed/index-store.ts:590-598`), and a
  `vec`/`chunk_vec` width disagreement
  (`packages/memory-router/src/embed/index-store.ts:603-611`).
- Fresh-query dimension mismatch, thrown by `putCachedQuery`
  (`packages/memory-router/src/embed/index-store.ts:1325-1329`, message
  starting `cached embedding dimension`), which `semanticSearch` calls at
  `packages/memory-router/src/embed/indexer.ts:528`, before `search()` at
  `packages/memory-router/src/embed/indexer.ts:536`.
- `search()`'s own query-dimension check
  (`packages/memory-router/src/embed/index-store.ts:1353-1357`) and
  `searchChunks()`'s identical one
  (`packages/memory-router/src/embed/index-store.ts:1410-1414`), reached
  only when the query vector came from the query cache
  (`packages/memory-router/src/embed/indexer.ts:506`), since a freshly
  embedded vector meets `putCachedQuery`'s check first.
- Embed-call failure: `embedBatch()` rejects, and
  `packages/memory-router/src/embed/indexer.ts:525-527` catches it and
  rethrows it wrapped by `describeEmbedError`.

`upsert`'s throws (`packages/memory-router/src/embed/index-store.ts:976-995`)
and `replaceChunks`' throws
(`packages/memory-router/src/embed/index-store.ts:1064-1088`) are not on
this path: `semanticSearch()` does not write.

### What each caller does with them

- `resolveBlended()` (`packages/memory-router/src/router.ts:255-270`)
  catches any throw from the search and degrades to `resolve()`
  (`packages/memory-router/src/router.ts:370-374`). The returned hits equal
  the unconfigured case: see [docs/scoring.md "Degradation and the Tool
  Gate"](../scoring.md#degradation-and-the-tool-gate), pinned by the
  tests at `packages/memory-router/tests/blend.test.ts:449` (a thrown
  search) and `packages/memory-router/tests/blend.test.ts:473` (no
  index/provider). stderr does not equal it either: the catch prints the
  error class plus its machine-readable code through `errorSummary`
  (`packages/memory-router/src/router.ts:268`), never the message, because this
  is the blend path a prompt runs through and a message here can quote
  prompt-derived text (see `packages/memory-router/src/error-summary.ts`, pinned
  by `packages/memory-router/tests/router-error-hygiene.test.ts`). The
  provenance throws are one dedicated class, `IndexProvenanceMismatchError`
  (`packages/memory-router/src/error-summary.ts`, constructed at
  `packages/memory-router/src/embed/index-store.ts:649`, `:679` and by the
  same-provider dimension-mismatch throws); when the caught error is that
  class the line additionally carries a FIXED rebuild hint (`; if the embedding
  provider or model changed, run \`memory-router index <dir>\` to rebuild`, the
  hint built from the caller's own memory dir, never from the error). What
  those lines still drop is the exact rebuild command the message carries
  (`packages/memory-router/src/embed/index-store.ts:653`, `:679`): it stays on
  the operator paths below, which print the full message, while every other
  error keeps the short class-plus-code line.
- `memory-router test --semantic`
  (`packages/memory-router/src/cli.ts:798-809`) catches the throw from
  `resolveConfidence`, writes a `warning:` line with the same class-plus-code
  summary and the same fixed rebuild hint on an `IndexProvenanceMismatchError`
  (`packages/memory-router/src/cli.ts:806`, again no message, same
  reason), and prints the sync-only hits.
- MCP `memory_search` (`packages/memory-router/src/mcp/server.ts:81-93`)
  has no catch in its handler: the error leaves the tool handler.

## Other `openIndex()` callers

These do not go through `semanticSearch()`. The call sites are the ones
`rg -n 'openIndex\(' packages/memory-router/src` finds at the time of
writing:

- `rebuildIndex()` (`packages/memory-router/src/embed/indexer.ts:186-190`),
  run by `memory-router index`
  (`packages/memory-router/src/cli.ts:593-594`). `runIndex` has no catch;
  the CLI's top-level handler
  (`packages/memory-router/src/cli.ts:1200-1203`) prints the error and
  exits non-zero, so a provider or legacy-provenance mismatch fails the
  command with the rebuild command in its text.
- `lint --conflicts --semantic`
  (`packages/memory-router/src/lint/conflicts.ts:497`) opens the index
  without `opts.meta`, so the provider-mismatch and legacy-provenance
  checks, both conditioned on `opts.meta`, do not run for it. It opens the
  index read-only (`readonly: true`) and passes no `dimensions` hint, so
  the open never creates the vector table or records a width: on an index
  with no recorded width the lookup finds no stored embeddings (the
   `dimensions === null` guard in `getEmbedding`,
   `packages/memory-router/src/embed/index-store.ts:1200`) and the pass
  embeds the pairs fresh, and a later `semanticSearch()` still takes row 3
  under any model width. An `openIndex()` throw at this call site is
  caught (`packages/memory-router/src/lint/conflicts.ts:498-515`): one
  `--semantic: cannot open embedding index, embedding fresh without reuse`
  line, carrying the error message as its reason (with
  ``run `memory-router index <dir>` to rebuild it`` appended unless the
  reason ends in the inconsistent-width repair advice or the
  newer-schema `upgrade memory-router` advice),
  goes to stderr, only the
  reuse of stored embeddings is skipped, and the pairs are embedded fresh
  as when no index exists, so a zero-byte or legacy pre-meta index file is
  left byte-identical and the semantic upgrade still happens; the index is
  only a reuse cache here.
  The read-only open skips `applyMigrations`, so the newer-schema error is
  not currently emitted by this lint path; its warning formatting still
  preserves upgrade advice if that reason is supplied. A path containing
  `rebuild` in a raw error does not suppress the rebuild hint. The same
  readonly rule covers the schema v3 chunk tables: a readonly open neither
  creates nor migrates them, and its chunk reads return nothing when the
  file does not have them
  (`packages/memory-router/src/embed/index-store.ts:1407-1409`), so a
  pre-v3 index file is left byte-identical by such an open too.
- The consolidate near-duplicate pass
  (`packages/memory-router/src/consolidate/near-dupes.ts:141-157`) opens it
  read-only with `opts.meta`, catches an `openIndex()` throw, and reports
  the pass as skipped with the error message as its reason (the lint
  call site above also warns on an open failure, without `opts.meta`, but
  falls back to fresh embedding instead of skipping, since it does not need
  the index).

`packages/memory-router/src/embed/index-store.ts:33-91` states why the
provenance checks throw at all: embeddings from different providers are
never comparable. This doc's own reading of that intent is that a silent
`[]` for a provenance disagreement would look like "nothing indexed yet"
while meaning the index and the active configuration disagree. The
document vector and `getEmbedding` are deliberately unchanged by schema
v3, so the near-duplicate pass and `lint --conflicts --semantic` keep
reading document vectors only and are unaffected by the chunk tables.

Native-dependency note: `packages/memory-router/src/embed/index-store.ts`
loads `better-sqlite3` and `sqlite-vec` at module load; see
[native-deps-and-ci-smoke.md](native-deps-and-ci-smoke.md) in this bundle
for the CI step that loads them before the test run.
