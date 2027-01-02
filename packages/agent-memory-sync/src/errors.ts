class CliError extends Error {
  exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

// A narrow CliError subclass thrown ONLY from the two GitClient operations
// that can fail because the *remote* is unavailable or rejecting (see
// GitClient.lookupRemoteHead / GitClient.push in memory-sync/git-client.ts):
// performPush's catch (memory-sync/push.ts) checks for this specific type
// before converting a failure into a queued-for-replay outcome, so a
// non-network failure elsewhere in the same try block (a full disk, a
// broken commit hook, a corrupted git config, ...) is not misclassified as
// "remote unavailable" and silently swallowed into a benign-looking queue —
// it re-throws instead, preserving fail-loud/supervisor-restart semantics
// for that class of error. A plain CliError (e.g. from GitClient.run's
// generic "git command failed" fallback) is deliberately NOT treated as a
// remote failure by that check, even though it shares the same exitCode 4 —
// the exit code alone does not discriminate why a git subcommand failed,
// only the throw site does.
class RemoteUnavailableError extends CliError {
  constructor(message: string, exitCode = 4) {
    super(message, exitCode);
    this.name = "RemoteUnavailableError";
  }
}

// Thrown when the QUEUE — not any single git operation — has been failing
// to drain for longer than the configured escalation threshold (default
// 24h; see StateStore.oldestQueuedSnapshotAgeMs and push.ts's
// checkQueueEscalation). Deliberately NOT a RemoteUnavailableError subclass:
// push.ts's catch discriminates on `instanceof RemoteUnavailableError` to
// decide "queue quietly, exit 0" vs. "something else is wrong, crash loud"
// (see the RemoteUnavailableError comment above) — a RemoteUnavailableError
// raised on any single tick is exactly that: one tick could not reach the
// remote, which by itself is indistinguishable from a laptop that is
// legitimately, temporarily offline (the case the whole queue-instead-of-
// crash contract exists to protect). This error represents a different,
// higher-level fact instead: the queue has now been failing to drain for so
// long that continuing to report a clean "queued" outcome would itself
// become the failure mode — a permanently misconfigured remote (wrong
// remoteUrl, a renamed repository path, a host that accepts a connection but
// cannot serve the repository) is ALSO classified RemoteUnavailableError and
// would otherwise queue forever, exit 0 every tick, indefinitely. Once the
// threshold is crossed this error must propagate and crash loud exactly
// like a non-network failure does, even though its underlying cause is
// still "the remote is unreachable" — that is the whole point of the
// escalation.
class RemoteQueueEscalationError extends CliError {
  constructor(message: string, exitCode = 6) {
    super(message, exitCode);
    this.name = "RemoteQueueEscalationError";
  }
}

// Thrown when a PUSH plan would delete more of a destination than the
// mass-delete guard allows (src/memory-sync/guards.ts). Deliberately NOT a
// RemoteUnavailableError: performPush's catch queues only that type and
// re-throws everything else, which is exactly what must happen here. A
// refused plan is a fail-loud condition, not something to persist into the
// replay queue and retry every tick. Exit code 5 keeps it distinguishable
// from a usage error (2), a config error (3), a git/remote failure (4) and
// the queue escalation (6) in a launchd/systemd log.
//
// Origin: the memory-corpus wipe (agent-tasks cda5b12c). A sync tick whose pull
// had just emptied the local workspace pushed the deletion of the whole
// tracked corpus, and the peer machine mirrored it one tick later. Nothing
// in the push path asked whether deleting the entire tracked corpus at once
// was plausible.
class MassDeleteRefusedError extends CliError {
  constructor(message: string, exitCode = 5) {
    super(message, exitCode);
    this.name = "MassDeleteRefusedError";
  }
}

// Thrown when the temporary working copy a pull or push just prepared cannot
// be trusted to represent the remote: git reported success, but a sync
// destination the base snapshot knows to hold files came back missing, or
// present but emptied to zero bytes (src/memory-sync/guards.ts). In the
// memory-corpus wipe incident that was the stateDir/tmp wipe race (StateStore.clearTemp
// removes the WHOLE tmp root, and the watch and sync jobs share one
// stateDir), which is indistinguishable from a genuine remote deletion at
// the file level and was read as one; agent-tasks 56e20494 added the
// emptied half, a checkout that truncates every file in place instead of
// removing it.
//
// Exit code 7, and again deliberately not a RemoteUnavailableError: an
// unreliable checkout must stop the run rather than be queued or retried as
// a push. --accept-mass-delete overrides this ONLY for the missing half of
// the finding; an emptied finding has no override at all, flag or no flag
// (src/memory-sync/guards.ts's assertOverridableCheckout).
class UnreliableCheckoutError extends CliError {
  constructor(message: string, exitCode = 7) {
    super(message, exitCode);
    this.name = "UnreliableCheckoutError";
  }
}

// Thrown when a PULL would apply more deletions to the local workspace than
// the mass-delete guard allows (src/memory-sync/guards.ts). The mirror image
// of MassDeleteRefusedError: same thresholds, opposite direction, and a
// different question for the operator, which is why it is a different error
// with a different flag (--accept-mass-delete, "yes, the remote really did
// drop these") and a different exit code.
//
// Exit code 9, distinct from the push-side refusal (5) and from an
// untrustworthy working copy (7), so a launchd/systemd log says which of the
// three happened without parsing the message.
class RemoteDeletionRefusedError extends CliError {
  constructor(message: string, exitCode = 9) {
    super(message, exitCode);
    this.name = "RemoteDeletionRefusedError";
  }
}

// Thrown when another agent-memory-sync process already holds the advisory
// lock on this stateDir (src/memory-sync/lock.ts). Exit code 8, distinct
// from every other refusal so a launchd/systemd log tells "someone else is
// working on this state directory right now" apart from a refused plan (5)
// or an untrustworthy working copy (7).
//
// Not an error condition in the usual sense: the run stopped before reading
// or writing anything, and the same invocation a moment later is expected to
// succeed. `watch` treats it as a deferred tick and keeps watching rather
// than shutting down.
class StateDirLockedError extends CliError {
  constructor(message: string, exitCode = 8) {
    super(message, exitCode);
    this.name = "StateDirLockedError";
  }
}

// Thrown when a restore's source has nothing to restore: the named pre-apply
// snapshot does not exist (src/memory-sync/pre-apply-snapshot.ts), or the
// commit holds no file, or not the named file, under the requested path or
// destination (src/commands/restore.ts). Exit code 10, its own code: a
// source that is not there is neither a refused push plan (5), which the
// exit-code table used to send an operator to --allow-mass-delete for, nor
// a configuration error (3). The operator named a source; the answer is
// "not that one", and the fix is to pick another.
class RestoreSourceNotFoundError extends CliError {
  constructor(message: string, exitCode = 10) {
    super(message, exitCode);
    this.name = "RestoreSourceNotFoundError";
  }
}

// Thrown when `config get <key>` is asked for a key that is syntactically
// supported (see validateConfigKey in src/config/loader.ts) but has no value
// currently persisted (src/commands/config.ts). Deliberately its own code
// rather than sharing 3: an unsupported key is a usage mistake the operator
// can only fix by typing a different key, while an unset supported key is
// fixed by running `config set` (or checking `--config`) - conflating the
// two under exit `3` left a reader unable to tell "you typed the wrong key"
// from "you haven't set that key yet" from the exit code alone.
class ConfigKeyNotSetError extends CliError {
  constructor(message: string, exitCode = 11) {
    super(message, exitCode);
    this.name = "ConfigKeyNotSetError";
  }
}

// Thrown when a run is about to remove or overwrite local files but a
// pre-apply snapshot that must hold their copy is not intact (missing, rotated
// away, or without a stored copy of a file about to change). Two callers:
// `run --accept-mass-delete` on the push side
// (src/memory-sync/accept-remote-deletions.ts) and every pull
// (src/memory-sync/pull.ts). A pull also raises it when its plan would write or
// remove through a symbolic link inside a destination, so no snapshot is
// involved there. Exit code 12, its own code: the run stopped
// before removing or writing anything and before moving the base snapshot, so
// the same invocation can simply be repeated. Not 1, which the exit-code table
// reserves for commander-level usage errors, and not 7, which means the
// fetched working copy cannot be trusted, a different condition.
class AdoptionSnapshotNotIntactError extends CliError {
  constructor(message: string, exitCode = 12) {
    super(message, exitCode);
    this.name = "AdoptionSnapshotNotIntactError";
  }
}

// Thrown when a pull or an accepted mass deletion fails while it is applying
// its plan to the local files, after the pre-apply snapshots were written and
// verified. Some files were already written or removed, so unlike
// AdoptionSnapshotNotIntactError ("nothing was touched") this one names what
// was applied and the snapshot generations that hold the previous content.
// The base snapshot has not moved, so running the same command again after
// the cause is fixed applies the rest, but every rerun takes a new snapshot
// and rotates older generations. Exit code 13.
const PARTIAL_APPLY_RETRY_NOTE =
  "Running the command again applies the rest, but every rerun takes a new snapshot and rotates older " +
  "generations away, so copy the generation named above aside (or pause the scheduled sync) before retrying.";

class PartialApplyError extends CliError {
  constructor(message: string, exitCode = 13) {
    super(message, exitCode);
    this.name = "PartialApplyError";
  }
}

// Thrown when a restore stops before it takes a pre-apply copy or touches a
// file: a destination restore that cannot write or remove a path (a read-only
// directory, a directory where a file is expected, a parent that is not a
// directory) or whose write and removal are one file, and either restore form
// with a symbolic link at a write target or above it inside its configured
// source. Same exit code as AdoptionSnapshotNotIntactError, 12,
// for the same reason: the run stopped before writing or removing anything,
// so repeating it is safe. The cause is persistent, which is the point of
// stopping early: a restore that took its snapshot first and then failed to
// write would add one generation per retry and rotate the older ones away,
// including the generation the operator asked to restore from.
class RestoreDestinationNotWritableError extends CliError {
  constructor(message: string, exitCode = 12) {
    super(message, exitCode);
    this.name = "RestoreDestinationNotWritableError";
  }
}

function isCliError(error: unknown): error is CliError {
  return error instanceof CliError;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return "unexpected error.";
}

module.exports = {
  CliError,
  RemoteUnavailableError,
  RemoteQueueEscalationError,
  MassDeleteRefusedError,
  RemoteDeletionRefusedError,
  UnreliableCheckoutError,
  StateDirLockedError,
  RestoreSourceNotFoundError,
  ConfigKeyNotSetError,
  AdoptionSnapshotNotIntactError,
  PartialApplyError,
  RestoreDestinationNotWritableError,
  PARTIAL_APPLY_RETRY_NOTE,
  isCliError,
  formatErrorMessage
};
