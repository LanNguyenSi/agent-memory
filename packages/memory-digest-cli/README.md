# memory-digest-cli

Agents that keep daily memory files accumulate pages of notes, and after a
restart nobody wants to read all of them to learn what happened and what
was decided. `memory-digest-cli` condenses the last few days of those
files into one short digest of events, decisions, insights and open
actions. It is for agents recovering context after a restart and for
developers skimming daily logs.

> **Internal tool: not published to npm.** This CLI is used from source
> within this repo and is intentionally not a published package
> (`private: true`); this repo publishes only `@lannguyensi/memory-router`.
> Build and run it from the monorepo rather than installing from npm.

## Overview

`memory-digest-cli` scans a directory of daily memory files
(`YYYY-MM-DD.md`), extracts lines that look like events, decisions, or
insights using marker-based heuristics, and renders a Markdown or JSON
digest. Given two small daily files, `generate --dir <directory> --days 3`
prints (progress messages go to stderr; the heading dates follow the
machine's time zone, this run used `TZ=UTC`):

```markdown
# Memory Digest

**Generated:** 2026-12-02T17:31:21.496Z
**Period:** 2026-12-01 - 2026-12-02

## Summary

- **Total Insights:** 5
- **Average Importance:** 38.0%

**By Type:**
- insight: 2
- action: 1
- decision: 1
- event: 1

## Insights

### 2026-12-02

💡 **[insight]** IMPORTANT: never edit the hub copy by hand. (50%)
💡 **[insight]** Learned that a stale lock is taken over after thirty minutes. (30%)

### 2026-12-01

📝 **[action]** TODO: check the lock timeout on the laptop. (50%)
🎯 **[decision]** Decided to keep the sync hub as a plain Git repository. (30%)
✅ **[event]** Deployed the new queue replay to the staging machine. (30%)
```

## Key features

- Scans `YYYY-MM-DD.md` files within a configurable day range
- Recursive subdirectory scanning (`--recursive`)
- Marker-based importance scoring and event/decision/insight/action
  classification
- Markdown or JSON output, to stdout or a file

## Install / quick start

Requires Node.js 20 or newer. Not published to npm; build from source:

```bash
git clone https://github.com/LanNguyenSi/agent-memory
cd agent-memory/packages/memory-digest-cli
npm install
npm run build
```

Run the built CLI, or run the sources through tsx without building:

```bash
node dist/main.js generate --help
npx tsx src/main.ts generate --help
```

## Usage

```bash
# Scan the current directory for the last 7 days (defaults)
node dist/main.js generate

# Scan a specific directory for the last 3 days, JSON output
node dist/main.js generate --dir ./memory --days 3 --json

# Save the digest to a file instead of stdout
node dist/main.js generate --dir ./memory --output digest.md
```

See [docs/reference.md](docs/reference.md) for the full `generate` option
list, the memory file format, and the importance/type heuristics.

## Documentation

- [docs/reference.md](docs/reference.md) - CLI options, memory file format, importance scoring, type detection, example output
- [docs/architecture.md](docs/architecture.md) - internal module structure and design principles
- [docs/ways-of-working.md](docs/ways-of-working.md) - contribution conventions and definition of done

## Development

```bash
npm install
npx tsx src/main.ts generate --dir <directory with YYYY-MM-DD.md files>
npm run typecheck
npm run build
npm test
```

See [docs/ways-of-working.md](docs/ways-of-working.md) for contribution
guidelines.

## License

MIT. See [LICENSE](../../LICENSE).
