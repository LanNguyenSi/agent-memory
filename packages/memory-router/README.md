# memory-router

**Deterministic memory injection for Claude Code.** Loads your `~/.claude/projects/*/memory/*.md` files and injects the relevant ones into a session whenever the prompt or a pending tool call matches their declared triggers. The agent cannot accidentally skip a memory.

## Overview

Most memory tooling loads your notes and hopes the model notices.
memory-router replaces that judgment with deterministic enforcement: when
a trigger fires, the memory is injected, full stop. Critical rules
("never force-push to master", "VPS deploy needs `-f
docker-compose.prod.yml`") stop being suggestions and start being part of
the system prompt. `UserPromptSubmit` and `PreToolUse` Claude Code hooks
inject relevant memories automatically; an MCP server exposes the same
resolver for explicit `memory_search`/`memory_resolve` calls. A CLI adds
tagging, linting, staleness detection, schema migration, and corpus
health reporting on top of the same memory files.

## Key features

- Score-blend resolver: semantic similarity, a deterministic topic
  keyword match, and recency/type tie-breakers combined into one ranked
  result (see [How it works](#how-it-works))
- Keyword gate: an FTS5 exact-token path for identifier tokens
  (`4e7729ab`, `b11905`) that embeddings blur - only tokens passing the
  id rule (letters and digits together, no separators) are queried, so
  ordinary words never enter the path; an admitted memory enters the blend
  at the floor edge and a below-floor cosine is never lifted or blended
  (see
  [docs/scoring.md](docs/scoring.md#the-keyword-gate-schema-v4))
- Tool Gate: deterministic regex match on a pending Bash command or tool
  name, always privileged into the result
- Two Claude Code hook binaries (`UserPromptSubmit`, `PreToolUse`) and an
  MCP server (`memory_search`, `memory_resolve`, `memory_apply`)
- `lint`: MEMORY.md drift, unknown-topic, and feedback-conflict checks
- `stale`: verify-frontmatter and body-regex staleness detection against
  a repo root
- `migrate`/`tag`: mechanical schema v1 backfill and content-heuristic
  frontmatter tagging
- `consolidate`: read-only corpus health report (exact/near duplicates,
  stale references, schema metrics)
- `eval`: precision/recall/MRR measurement against a golden prompt set

## Install / quick start

```bash
npm install -g @lannguyensi/memory-router
```

Or from source:

```bash
git clone https://github.com/LanNguyenSi/agent-memory
cd agent-memory/packages/memory-router
npm install && npm run build
```

The `bin/` entries land in `node_modules/.bin/` (and on `PATH` for a
global install or `npm link`):

| Bin | Purpose |
|-----|---------|
| `memory-router` | CLI: `tag`, `index`, `lint`, `stale`, `test`, `eval`, `migrate`, `consolidate` |
| `memory-router-user-prompt-submit` | Claude Code `UserPromptSubmit` hook |
| `memory-router-pre-tool-use` | Claude Code `PreToolUse` hook |
| `memory-router-mcp` | MCP server for explicit `memory_search` / `memory_resolve` calls |

Try it against a scratch corpus (no embedding index, so this exercises
only the deterministic Topic Gate). Run this from `packages/memory-router`
after the from-source build above; substitute
`memory-router-user-prompt-submit` for `node dist/hooks/user-prompt-submit.js`
after a global install or `npm link`:

```bash
mkdir -p /tmp/memory-router-demo
cat > /tmp/memory-router-demo/feedback_force_push.md <<'EOF'
---
name: No force-push to shared branches
description: Force-push on master/main overwrites history
type: feedback
topics: [destructive_ops]
severity: critical
---

NEVER force-push to master or main. The history is shared; rewriting
it costs every collaborator a hard reset and loses uncommitted work.
For local-branch fixes, prefer a fixup commit + interactive rebase
before push.
EOF

echo '{"prompt":"can I git push --force to master to fix this?"}' \
  | MEMORY_ROUTER_DIR=/tmp/memory-router-demo \
    node dist/hooks/user-prompt-submit.js

# Negative: nothing matches, stdout stays empty (Claude's context stays clean).
echo '{"prompt":"rename foo to bar"}' \
  | MEMORY_ROUTER_DIR=/tmp/memory-router-demo \
    node dist/hooks/user-prompt-submit.js
```

The positive prompt prints one line of JSON on stdout:

```json
{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"**memory-router** — 1 relevant memory applies:\n\n### No force-push to shared branches  _(topic · 1.00)_\nNEVER force-push to master or main. The history is shared; rewriting\nit costs every collaborator a hard reset and loses uncommitted work.\nFor local-branch fixes, prefer a fixup commit + interactive rebase\nbefore push."}}
```

`1.00` is the flat pre-blend topic score for this demo: with no embedding
index, both the semantic path and the score blend contribute nothing, so
the result degrades to exactly the old topic-only resolver (see
[How it works](#how-it-works)). The same corpus also prints a stderr
notice that the embedding index is missing; this is informational, not a
failure. Claude Code consumes the stdout contract on every prompt and
injects `additionalContext` as system context for the model; when no
signal fires, stdout stays empty so the context window stays clean.

## How it works

`UserPromptSubmit` and the MCP server's `memory_resolve` both resolve a
prompt through the **score-blend resolver** (`resolveBlended`): a
semantic score, a topic boost, and small recency/type tie-breakers are
combined into one score per memory, deduped by memory id (highest score
wins), and capped at N (default 5), with a deterministic Tool Gate hit
(`PreToolUse`, against `triggers.command_pattern`/`triggers.tools`)
always privileged into that cap ahead of blend-scored memories. Without
a usable embedding index/provider, or when the search fails, the blend
degrades to the same output the old topic-only resolver would produce.
While the semantic search works, a topic match only boosts a memory the
semantic or keyword path selected; it never selects one by itself, so a
prompt that nothing matches above the relevance floor gets no topic-only
memories. In both cases memories admitted by the keyword gate (an
identifier token from the prompt, e.g. a task id, matching the FTS5 keyword
index) take the first slots. The keyword path
is bounded by design: an admitted memory enters the blend at the floor
edge (`minSemanticScore + 0.01`, plus the usual topic, type and recency
modifiers), a below-floor cosine is never lifted or blended, and
`MEMORY_ROUTER_KEYWORD=off` removes it entirely.

See [docs/scoring.md](docs/scoring.md) for the full signal table, the
degradation behavior, the Tool Gate details, why the resolver is a blend
rather than sequential gates, the calibration measurement history, the
model-conditional relevance floor table, and the embedding provider
reference (selection, overrides, timeout budgets, query cache).

### Calibration

The default `topicBoost` (0.05) and `candidateK` (5) come from a
2026-08-14 calibration run on the reference corpus (289 memories,
golden set of 16 positive prompts + 4 negative controls; Ollama
embeddings, relevance floor swept per model). The recommended operating
floor for that corpus is **0.78** for Ollama `bge-m3` (the only
specifically calibrated model); every other Ollama model defaults to the
same `0.78` as a deliberately conservative, uncalibrated fallback; OpenAI
keeps the original flat `0.5` default. An explicit
`MEMORY_ROUTER_BLEND_MIN_SEMANTIC` always wins over these defaults, on
every provider/model path. See [docs/scoring.md](docs/scoring.md#calibration-measurements)
for the full measurement tables, the model-conditional floor rationale,
and the reproduction recipe.

## Memory frontmatter

memory-router adds four optional fields to a memory's YAML frontmatter:
`topics` (Topic Gate), `severity`, `triggers` (Tool Gate), and `verify`
(stale-marker check on recall). See
[docs/memory-schema.md](docs/memory-schema.md) for the full field
reference, where `type`/`topics` are accepted (top-level vs. `metadata.`),
the corpus-overridable topic vocabulary (`topics.yml`), and the
`verify:` staleness contract.

## Usage

### As a Claude-Code hook

Wire the two hook binaries in your `~/.claude/settings.json`:

```json
{
  "env": {
    "MEMORY_ROUTER_DIR": "/home/you/.claude/projects/YOURPROJECT/memory"
  },
  "hooks": {
    "UserPromptSubmit": [
      {
        "matcher": "",
        "hooks": [{
          "type": "command",
          "command": "memory-router-user-prompt-submit"
        }]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [{
          "type": "command",
          "command": "memory-router-pre-tool-use"
        }]
      }
    ]
  }
}
```

Both binaries consume Claude-Code's hook stdin contract and emit
`{ "hookSpecificOutput": { "additionalContext": "<rendered markdown>" } }`
on stdout. See [docs/scoring.md](docs/scoring.md#embedding-provider) for
the ongoing per-prompt cost once an embedding index/provider are
configured, and how to fall back to the topic-only path.

#### Messages the `UserPromptSubmit` hook skips

Claude Code also fires `UserPromptSubmit` for the message that reports a
finished background task. The hook injects nothing for it and sends no
embedding request. A message counts as one when, surrounding whitespace
aside, it starts with `<task-notification>` and ends with
`</task-notification>`, whatever stands in between; a typed prompt with text
before or after such a block is resolved as usual.

#### What the `UserPromptSubmit` hook injects, and how much

Injecting every hit's whole body made a long memory cost its whole length on
every prompt that touched it. `UserPromptSubmit` therefore injects, per hit:

- the **whole body** when the memory is short (at most 2,000 characters), or
  a `type: feedback` memory up to 3,000 characters, so a rule with its "Why"
  and "How to apply" lines is never cut;
- otherwise the **description**, the **chunk that matched the prompt** (and
  the chunk after it when the matching one is short, under 600 characters),
  and the memory's absolute path as ``_Full memory:_ `<path>` `` (the path in
  backticks, so a copy takes it alone), which the agent can `Read` for the
  rest. The matching chunk is the one the semantic search scored highest, or
  for a keyword hit the chunk that holds the identifier. A hit that comes
  with no chunk information (a topic-only hit, the degraded path, or a memory
  whose document vector won) shows the first chunk, and so does a hit whose
  index is older than the file: the search records where the matching chunk
  started, and when the current body has a different chunk at that position
  the renderer does not trust the stored index.
- a `type: feedback` hit shown in that excerpt form additionally ends with the
  memory's `**How to apply:**` paragraph (from the marker to the next blank
  line, `**Why:**` line or heading, or the end of the body; at most 1,000
  characters, the rest replaced by a ` [...]` marker), and only when the shown
  chunks do not already contain it: that paragraph is the actionable rule and
  the matched chunk typically misses it. The `**Why:**` paragraph is not
  appended, and non-feedback hits are untouched.

The whole injection is held to **16,384 bytes** (UTF-8 bytes of the rendered
text). Each hit has a ladder of forms: the form it starts in (whole body, or
description + chunk + path), then description + chunk + path, then
description + path, each lower form only when it is smaller in bytes than the
form above it, so a short body with a long description, whose shorter forms
would be larger, is never "shortened" into one of them. When every hit fits in
its starting form, nothing changes. Otherwise, among the outputs that fit (the
hits in rank order up to some cut, each in a form of its ladder, and a one-line
note on how many were left out), the renderer picks the best one in this
order: the top hit's form first (fuller wins), then the number of hits kept
(more wins), then the form of hit 2, of hit 3 and so on (fuller wins). In
effect the best match keeps its fullest form whenever it fits alone; as many
lower hits are kept as fit next to it in their shortest forms, and hits are
dropped only from the bottom; and the kept hits get the fullest forms that
fit, best-ranked first, so a lower hit only gets room the hits above it could
not use. The top hit is never dropped: when nothing fits, it is injected alone
in its shortest form, over the budget. No hit is ever injected larger than its
starting form.
Shortening works on whole chunks and blocks, never on character offsets. The
chunker itself splits a line or a code fence that is longer than its
3,000-character cap, and a fence split that way is reopened and closed so the
injected text stays balanced. Set
`MEMORY_ROUTER_INJECT_BUDGET` to a positive integer to change the budget; an
empty, zero, negative, fractional or non-numeric value falls back to the
default with one note on stderr.

`PreToolUse` is unchanged: its Tool Gate hits are few and rule-shaped, and it
still injects each hit's full body. `memory-router test` prints the size in
bytes the `UserPromptSubmit` renderer would inject, and `memory-router eval`
reports the mean and maximum over the golden set.

### As an MCP server (imperative queries)

```json
{
  "mcpServers": {
    "memory-router": {
      "command": "memory-router-mcp",
      "env": {
        "MEMORY_ROUTER_DIR": "/home/you/.claude/projects/YOURPROJECT/memory",
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

| Tool | Use |
|------|-----|
| `memory_search(query, k?)` | Raw semantic hits from the sqlite-vec index, as `{ "hits": [...] }`. The list is empty when the index is missing, or when `MEMORY_ROUTER_EMBED_PROVIDER=openai` is set without `OPENAI_API_KEY`. A failed embedding call (provider unreachable, timeout) returns a tool error instead. |
| `memory_resolve(prompt, cwd?, tool?)` | Same score-blend resolver the `UserPromptSubmit` hook uses, plus the Tool Gate when `tool` is passed. |
| `memory_apply(id)` | Fetch the full body of a single memory by id (filename without extension). `isError: true` when the id doesn't exist. |

All three are stateless and read-only; write tools (`memory_create`,
`memory_update`) stay out of scope until the `tag` CLI is proven enough
to move under an agent. Trust model matches the hook:
`MEMORY_ROUTER_DIR` is treated as author-trusted (see
[Trust Model](#trust-model)). The MCP server surfaces memory bodies
verbatim; any risk from a compromised memory file is identical to what
the hook would inject.

### CLI verbs

Run `memory-router --help` for the full flag reference; see
[docs/commands.md](docs/commands.md) for JSON schemas, the programmatic
API, and operational recipes not covered by `--help`.

```bash
memory-router tag ~/.claude/projects/PROJECT/memory              # propose topics/severity, dry-run
memory-router index ~/.claude/projects/PROJECT/memory            # build the embedding index
memory-router test "rebase the branch onto master" --dir ~/.claude/projects/PROJECT/memory
memory-router eval golden.yml --dir ~/.claude/projects/PROJECT/memory   # precision/recall/MRR, never a gate
memory-router migrate --dir ~/.claude/projects/PROJECT/memory --apply  # mechanical schema v1 backfill
memory-router consolidate --dir ~/.claude/projects/PROJECT/memory      # read-only corpus health report
memory-router lint ~/.claude/projects/PROJECT/memory --drift --fix     # MEMORY.md drift, auto-fixable
memory-router stale ~/.claude/projects/PROJECT/memory --repo-root ~/git/myrepo
```

`test` deliberately dry-runs the OLD sync-gates-first resolver (Topic
Gate then Tool Gate, plus the Confidence Gate only with `--semantic`), NOT
the score-blend resolver the hook and `eval` actually use; use `eval` to
preview what the hook would inject for a golden set of prompts.

## Trust Model

Memory files under `MEMORY_ROUTER_DIR` are treated as **author-trusted
code**. They ship regexes (`triggers.command_pattern`), topic lists, and
markdown bodies that directly shape Claude's context. In the current
deployment they live alongside your Claude-Code session (`~/.claude/...`)
and are synced via [agent-memory-sync](../agent-memory-sync), i.e. you
wrote them.

The tool gate (and the topic vocabulary loader for `topics.yml` patterns)
defends against **author mistakes**, not a malicious author. Both
`command_pattern` and `topics.yml` `patterns:` entries pass two limits:

1. A screen rejects patterns longer than 200 characters or with an obvious
   nested-quantifier shape (`(a+)+`, `(a*)*`, etc.) before they are run.
2. Every remaining pattern is compiled and run under a `node:vm` timeout:
   100 ms for one pattern and 1 s for all patterns of one gate evaluation
   together. A pattern that runs out of time counts as no match and is named
   once per process on stderr, with its topic or file and without the prompt
   or command text. Once the 1 s is spent, no later pattern of that
   evaluation is run or matches, and one line per such evaluation says so.
   A pattern that fails to run (too large for the engine, for one) counts as
   no match for that pattern only and is named with the class of the error.

What remains:

- Slow patterns still delay a hook, by up to 1 s per gate evaluation (the
  Topic Gate and the Tool Gate each have their own budget; `migrate` runs
  one evaluation per memory file).
- A slow pattern can hide others: after the budget is spent, memories that
  would have matched later are not injected; stderr says that later patterns
  were not run, but not which.
- The time limit does not bound the memory a pattern uses, and it does not
  protect against an author who can also write other files.

Don't point `MEMORY_ROUTER_DIR` at untrusted content.

## Non-Goals

- **Storage.** memory-router reads existing memory files;
  [agent-memory-sync](../agent-memory-sync) owns sync.
- **Agent self-confidence.** LLM self-reports are unreliable; ambiguity is
  measured via deterministic proxy signals only.
- **Cross-session memory migration.** Out of scope for this package.

## Development

```bash
git clone https://github.com/LanNguyenSi/agent-memory
cd agent-memory/packages/memory-router
npm install
npm test              # builds first (pretest), then runs tests/**/*.test.ts
npm run test:coverage
npm run typecheck
npm run build
```

Source layout under `src/`:

- `hooks/` and `mcp/`: entry points of the two hook binaries and the MCP
  server (the `bin` entries in `package.json`).
- `router.ts` and `gates/`: resolution (`resolve`, `resolveBlended`), the
  Topic and Tool Gates, and the confidence and blend weights.
- `embed/`: the embedding index (`indexer.ts`), its sqlite-vec store and
  query cache (`index-store.ts`), and embedding provider selection
  (`provider.ts`).
- `memory/` and `vocab/`: loading memory files with their frontmatter, and
  the topic vocabulary (`topics.yml` or the built-in default in
  `topic-patterns.ts`).
- `render.ts`: renders hits as `additionalContext`, with the stale marker
  from `verify-refs.ts` (the `verify:` path check at recall time).
- `cli.ts` and one directory per CLI verb: `tag/`, `lint/` (including
  `lint/stale.ts` for `stale`), `migrate/`, `consolidate/`, `eval/`.
- `index.ts`: programmatic exports.

CI (`.github/workflows/ci.yml`) runs a native-dep smoke check
(`better-sqlite3` + `sqlite-vec`), typecheck, build, lint, and the
coverage-gated test suite on every pull request and push to `master`.

## Documentation

- [docs/scoring.md](docs/scoring.md) - score-blend rationale, full calibration measurements, embedding provider reference
- [docs/memory-schema.md](docs/memory-schema.md) - frontmatter fields, accepted locations, topic vocabulary, `verify:` staleness
- [docs/commands.md](docs/commands.md) - CLI JSON schemas, programmatic API, coverage suite, operational recipes
- [docs/okf/index.md](docs/okf/index.md) - curated knowledge bundle: code anchors behind the cross-file mechanics

## License

MIT. See [LICENSE](LICENSE) for details. v1, scaffold: some verbs
(`consolidate`, `migrate`) are recent and still under active iteration.
