# Log

<!-- Add new entries at the top, newest first. -->

- 2027-01-02T14:54:58Z, read against the link check of the pull; the statements hold. Re-stamped: base-snapshot-lifecycle.md, config-resolution.md, destructive-write-safety-chain.md, offline-queue-and-lock.md, overview.md, stopped-run-runbook.md.

- 2027-01-02T07:31:47Z, read against the link check of the directory restore; the statements still hold. Re-stamped: base-snapshot-lifecycle.md, config-resolution.md, destructive-write-safety-chain.md, offline-queue-and-lock.md, overview.md, stopped-run-runbook.md.

- 2026-12-15T10:49:04Z, okf-staleness workflow re-synced from the okf-kit 0.29.0
  template, so text a pull request controls (file names, messages) reaches the
  job summary and the annotations only escaped; the pin moved from
  okf-kit@0.18.0 to okf-kit@0.29.0. The two-bundle matrix deviation is kept.
  Measured on this bundle before the change with
  `okf-kit check --json --require-anchors packages/agent-memory-sync/docs/okf`:
  at okf-kit@0.18.0, 0 errors, 0 warnings, 0 notices (exit 0); at
  okf-kit@0.29.0, 0 errors, 4 warnings, 0 notices (exit 0). Difference by rule:
  reserved-files-structure warnings 0 -> 4. No error is new.

- 2026-10-13T19:30:31Z, re-pointed every citation into `run.ts`, `watch.ts` and
  `restore.ts` after the output-flag handling of the three commands moved
  into the shared `src/commands/cli-options.ts` (`colorFromCli`,
  `outputOverrides`). `config-resolution.md` now cites that helper for
  `--output`, `--verbose`, `--quiet` and `--no-color` instead of the
  per-command `getOptionValueSource` sites, and lists it as a source.
  `stopped-run-runbook.md` exit-code text re-checked and unchanged. Verified
  with `okf-kit check --json --require-anchors packages/agent-memory-sync/docs/okf`.

- 2026-10-13T16:28:37Z, re-pointed and corrected after the CLI behaviour pass on `run`,
  `watch`, `restore` and the config loader: every citation into
  `restore.ts`, `run.ts`, `watch.ts` and `loader.ts` moved to its current
  lines. `config-resolution.md` now states the merge order defaults, config
  file, environment, CLI (environment beats the config file), that
  `--output`, `--verbose`, `--quiet`, `--no-color` and the `[profile]`
  positional carry no commander default and so only override when passed,
  the `NO_COLOR` and non-TTY rule in `applyColor`, and the exit-3 report of
  invalid JSON; `overview.md` lists invalid JSON under exit 3. The stopped-run
  runbook's exit-code text (5, 6, 7, 8, 9, 12, 13) is unchanged and still
  true. Verified with
  `okf-kit check --json --require-anchors packages/agent-memory-sync/docs/okf`
  (no errors, no warnings) and `npm run format:check` in
  `packages/agent-memory-sync` (passes).

- 2026-10-11T16:31:20Z, corrected and re-verified against the current sources:
  `destructive-write-safety-chain.md` states that the push threshold
  applies per snapshot, so a run replaying queued snapshots can publish more
  than `maxFiles` deletions in total, names the preview as
  `run --mode push --dry-run`, notes that a locked `watch` tick is deferred,
  and labels the checkout refusal as thresholded. `overview.md` and
  `base-snapshot-lifecycle.md` describe the push's base advance against the
  final hub tree, the base marker written for every path, and the
  conflict-marker exception of pull; `overview.md` now lists `restore.ts`
  as a source. `config-resolution.md` notes that `restore --from-snapshot`
  skips `requireRemoteUrl` and that the agent id is sanitized whichever
  source it comes from. Verified with
  `okf-kit check --json --require-anchors packages/agent-memory-sync/docs/okf`
  (no errors, no warnings) and `npm run format:check` in
  `packages/agent-memory-sync` (passes).

- 2026-10-11T16:16:43Z, corrected and re-verified against the current sources:
  `destructive-write-safety-chain.md` now states its threshold rule for
  runs without an override flag and names what `--allow-mass-delete` and
  `--accept-mass-delete` let through, including the adoption's
  unthresholded local removals; the pre-apply snapshot rule still covers
  the adoption. `config-resolution.md` names both flags as per-run
  overrides of the mass-delete guard. Verified with
  `okf-kit check --json --require-anchors packages/agent-memory-sync/docs/okf`
  (no errors, no warnings) and `npm run format:check` in
  `packages/agent-memory-sync` (passes).

- 2026-10-11T16:02:50Z, corrected and re-verified against the current sources:
  `base-snapshot-lifecycle.md` now states the base rule per writer (pull
  records the hub content it merged against whatever the local result,
  push only where local equals the hub, and an `--accept-mass-delete`
  adoption stays when the push after it stops), with the matching wording
  in `overview.md`; `destructive-write-safety-chain.md` scopes its
  invariant to pull and push and adds a "Restore writes" section for
  `restore <sha>` (no pre-apply snapshot) and the destination restore's
  unchecked snapshot and unthresholded removals, linked from
  `stopped-run-runbook.md`. Tables and emphasis reformatted with the
  package's prettier config. Verified with
  `okf-kit check --json --require-anchors packages/agent-memory-sync/docs/okf`
  (no errors, no warnings) and `npm run format:check` in
  `packages/agent-memory-sync` (passes).
- 2026-10-11T12:47:47Z, bundle introduced with `okf-kit init` (okf-kit 0.16.0) and
  written against the current sources: `overview.md`,
  `config-resolution.md`, `base-snapshot-lifecycle.md`,
  `destructive-write-safety-chain.md`, `offline-queue-and-lock.md` and
  `stopped-run-runbook.md`; the unused scaffold templates were removed.
  Every code citation carries a string anchor on its last line. The
  `okf-staleness` workflow now runs once per bundle through a matrix over
  `packages/memory-router/docs/okf` and `packages/agent-memory-sync/docs/okf`,
  documented as a deviation from the okf-kit template next to its
  REPO-SPECIFIC marker; the okf-kit pin stays at 0.16.0. Verified with
  `okf-kit check --json --require-anchors packages/agent-memory-sync/docs/okf`:
  no errors, no warnings.
