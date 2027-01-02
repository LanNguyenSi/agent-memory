// A destination restore whose write or removal cannot succeed stops before it
// takes its pre-apply copy. The cause is persistent, so a restore that took
// the copy first would write one more generation per retry and rotate the
// older ones away, including the generation it was asked to restore from.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  cloneRemote,
  createSandbox,
  git,
  initBareRemote,
  readText,
  runCli,
  writeProjectConfig,
  writeText
} = require("../helpers/cli.ts");

function setup(name: string, options: { nested?: boolean } = {}) {
  const root = createSandbox(name);
  const remoteDir = initBareRemote(root);
  const workspaceRoot = path.join(root, "workspace");
  const configPath = path.join(root, "config.json");
  const stateDir = path.join(root, "state");
  for (let index = 0; index < 6; index += 1) {
    writeText(path.join(workspaceRoot, "logs", `note-${index}.md`), `entry ${index}\n`);
  }
  if (options.nested) {
    writeText(path.join(workspaceRoot, "logs", "sub", "deep.md"), "deep\n");
  }
  // Two generations is the whole retention, so one more written generation
  // rotates the oldest away.
  writeProjectConfig(configPath, {
    rootDir: workspaceRoot,
    remoteUrl: remoteDir,
    branch: "main",
    repositorySubdir: "shared",
    stateDir,
    snapshotGenerations: 2,
    syncPaths: [{ source: "logs", destination: "logs", kind: "directory" }]
  });
  runCli(["run", "default", "--config", configPath, "--mode", "push", "--output", "json"]);

  // Two pulls that each remove one file, so each takes one generation; the
  // oldest one still holds all six files.
  for (const [label, name] of [
    ["peer-1", "note-0.md"],
    ["peer-2", "note-1.md"]
  ]) {
    const checkout = cloneRemote(remoteDir, root, label);
    fs.rmSync(path.join(checkout, "shared", "logs", name));
    git(["add", "-A"], checkout);
    git(["commit", "-m", `peer removes ${name}`], checkout);
    git(["push", "origin", "HEAD:main"], checkout);
    runCli(["run", "default", "--config", configPath, "--mode", "pull", "--output", "json"]);
  }

  const snapshotDir = path.join(stateDir, "snapshots", "logs");
  const generations = fs.readdirSync(snapshotDir).sort();
  assert.equal(generations.length, 2, "two generations are seeded");

  return {
    workspaceRoot,
    snapshotDir,
    oldest: generations[0],
    generations,
    restore: (expectFailure: boolean) =>
      runCli(
        [
          "restore",
          "default",
          "logs",
          "--config",
          configPath,
          "--from-snapshot",
          generations[0],
          "--yes",
          "--output",
          "json"
        ],
        { expectFailure }
      )
  };
}

test("restore: a read-only destination stops with exit 12 before any snapshot and keeps the source generation", (t: {
  skip: (reason: string) => void;
}) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("a read-only directory does not stop root");
    return;
  }
  const ctx = setup("restore-eacces");
  const logsDir = path.join(ctx.workspaceRoot, "logs");
  const before = fs.readdirSync(logsDir).sort();
  fs.chmodSync(logsDir, 0o555);
  try {
    // snapshotGenerations is 2: a third run that took its copy first would
    // have rotated the oldest generation, the one named below, away.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = ctx.restore(true);
      assert.equal(result.status, 12, `attempt ${attempt}: ${result.stderr}`);
      assert.match(
        result.stderr,
        new RegExp(
          `restore stopped: ${logsDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/note-0\\.md cannot be created: ` +
            `${logsDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not writable`
        )
      );
      assert.match(result.stderr, /No file was written or removed and no pre-apply snapshot was taken/);
      assert.match(result.stderr, /every existing snapshot generation is still there/);
    }
  } finally {
    fs.chmodSync(logsDir, 0o755);
  }

  assert.deepEqual(fs.readdirSync(ctx.snapshotDir).sort(), ctx.generations, "no generation was written or dropped");
  assert.deepEqual(fs.readdirSync(logsDir).sort(), before, "the destination is unchanged");

  // The cause is gone; the generation the operator asked for is still there.
  const restored = ctx.restore(false);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).source.snapshot, ctx.oldest);
  assert.equal(readText(path.join(logsDir, "note-0.md")), "entry 0\n");
});

test("restore: a read-only file the restore must overwrite stops before any snapshot", (t: {
  skip: (reason: string) => void;
}) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("a read-only file does not stop root");
    return;
  }
  const ctx = setup("restore-readonly-file");
  const target = path.join(ctx.workspaceRoot, "logs", "note-3.md");
  writeText(target, "edited after the snapshot\n");
  fs.chmodSync(target, 0o444);
  try {
    const result = ctx.restore(true);
    assert.equal(result.status, 12, result.stderr);
    assert.match(result.stderr, /restore stopped: .*note-3\.md is not writable\./);
    assert.match(result.stderr, /Fix the permissions or the entry at that path, then run the restore again/);
    assert.doesNotMatch(result.stderr, /symbolic link/);
  } finally {
    fs.chmodSync(target, 0o644);
  }

  assert.deepEqual(fs.readdirSync(ctx.snapshotDir).sort(), ctx.generations, "no generation was written or dropped");
  assert.equal(readText(target), "edited after the snapshot\n");
});

test("restore: a directory where the restore must write a file stops before any snapshot", () => {
  const ctx = setup("restore-eisdir");
  const blocker = path.join(ctx.workspaceRoot, "logs", "note-0.md");
  writeText(path.join(blocker, "inside.md"), "kept\n");

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = ctx.restore(true);
    assert.equal(result.status, 12, `attempt ${attempt}: ${result.stderr}`);
    assert.match(result.stderr, /restore stopped: .*note-0\.md is a directory, not a file the restore can write\./);
  }

  assert.deepEqual(fs.readdirSync(ctx.snapshotDir).sort(), ctx.generations, "no generation was written or dropped");
  assert.equal(readText(path.join(blocker, "inside.md")), "kept\n");
});

test("restore --dry-run reports the same stop instead of previewing a write that cannot happen", () => {
  const ctx = setup("restore-dry-run");
  writeText(path.join(ctx.workspaceRoot, "logs", "note-0.md", "inside.md"), "kept\n");

  const result = runCli(
    [
      "restore",
      "default",
      "logs",
      "--config",
      path.join(path.dirname(ctx.workspaceRoot), "config.json"),
      "--from-snapshot",
      ctx.oldest,
      "--dry-run",
      "--output",
      "json"
    ],
    { expectFailure: true }
  );

  assert.equal(result.status, 12, result.stderr);
  assert.match(result.stderr, /restore stopped: .*note-0\.md is a directory/);
});

test("restore: an extra file in a read-only subfolder stops N+1 runs before any snapshot", (t: {
  skip: (reason: string) => void;
}) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("a read-only directory does not stop root");
    return;
  }
  const ctx = setup("restore-unremovable");
  const folder = path.join(ctx.workspaceRoot, "logs", "extras");
  writeText(path.join(folder, "extra.md"), "not in the snapshot\n");
  fs.chmodSync(folder, 0o555);
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = ctx.restore(true);
      assert.equal(result.status, 12, `attempt ${attempt}: ${result.stderr}`);
      assert.match(
        result.stderr,
        new RegExp(
          `restore stopped: .*extra\\.md cannot be removed: ${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not writable`
        )
      );
    }
  } finally {
    fs.chmodSync(folder, 0o755);
  }

  assert.deepEqual(fs.readdirSync(ctx.snapshotDir).sort(), ctx.generations, "no generation was written or dropped");
  assert.equal(readText(path.join(folder, "extra.md")), "not in the snapshot\n");
});

test("restore: a dangling symlink at a path the restore must write stops before any snapshot", (t: {
  skip: (reason: string) => void;
}) => {
  const ctx = setup("restore-dangling-link");
  const link = path.join(ctx.workspaceRoot, "logs", "note-0.md");
  try {
    fs.symlinkSync(path.join(ctx.workspaceRoot, "nowhere.md"), link);
  } catch {
    t.skip("symlinks are not available on this platform");
    return;
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = ctx.restore(true);
    assert.equal(result.status, 12, `attempt ${attempt}: ${result.stderr}`);
    assert.match(result.stderr, /restore stopped: .*note-0\.md is a symlink whose target does not exist/);
    assert.ok(result.stderr.includes(`${link} is a symbolic link, so replace the link with a`), result.stderr);
    assert.doesNotMatch(result.stderr, /Fix the permissions/);
  }

  assert.deepEqual(fs.readdirSync(ctx.snapshotDir).sort(), ctx.generations, "no generation was written or dropped");
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "the symlink is still there");
});

test("restore: a regular file where the restore needs a parent directory stops before any snapshot", () => {
  const ctx = setup("restore-parent-file", { nested: true });
  const parent = path.join(ctx.workspaceRoot, "logs", "sub");
  fs.rmSync(parent, { recursive: true });
  writeText(parent, "a file, not a folder\n");

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = ctx.restore(true);
    assert.equal(result.status, 12, `attempt ${attempt}: ${result.stderr}`);
    assert.match(result.stderr, /restore stopped: .*deep\.md cannot be created: .*sub is not a directory/);
  }

  assert.deepEqual(fs.readdirSync(ctx.snapshotDir).sort(), ctx.generations, "no generation was written or dropped");
  assert.equal(readText(parent), "a file, not a folder\n");
});

// A write follows a symbolic link. A link at a write target, or at a directory
// between the target and its configured source, stops both restore forms
// before the first write; a source that is itself a link is configuration.
function listTree(dir: string, prefix = ""): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      found.push(...listTree(path.join(dir, entry.name), relative));
    } else {
      found.push(`${relative}=${readText(path.join(dir, entry.name))}`);
    }
  }
  return found.sort();
}

// A hub holding logs/a.md, logs/sub/deep.md, logs/tree/nest/leaf.md,
// logs/z.md and MEMORY.md, pushed from a workspace whose two sources may be links into `real/`.
function setupRestore(name: string, options: { linkedSources?: boolean } = {}) {
  const root = createSandbox(name);
  const remoteDir = initBareRemote(root);
  const workspaceRoot = path.join(root, "workspace");
  const configPath = path.join(root, "config.json");
  const stateDir = path.join(root, "state");
  const logsDir = path.join(workspaceRoot, "logs");
  const memoryFile = path.join(workspaceRoot, "MEMORY.md");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  if (options.linkedSources) {
    fs.mkdirSync(path.join(root, "real", "logs"), { recursive: true });
    writeText(path.join(root, "real", "MEMORY.md"), "");
    fs.symlinkSync(path.join(root, "real", "logs"), logsDir);
    fs.symlinkSync(path.join(root, "real", "MEMORY.md"), memoryFile);
  }
  writeText(path.join(logsDir, "a.md"), "hub a\n");
  writeText(path.join(logsDir, "sub", "deep.md"), "hub deep\n");
  writeText(path.join(logsDir, "tree", "nest", "leaf.md"), "hub leaf\n");
  writeText(path.join(logsDir, "z.md"), "hub z\n");
  writeText(memoryFile, "hub memory\n");
  writeProjectConfig(configPath, {
    rootDir: workspaceRoot,
    remoteUrl: remoteDir,
    branch: "main",
    repositorySubdir: "shared",
    stateDir,
    syncPaths: [
      { source: "logs", destination: "logs", kind: "directory" },
      { source: "MEMORY.md", destination: "MEMORY.md", kind: "file" }
    ]
  });
  runCli(["run", "default", "--config", configPath, "--mode", "push", "--output", "json"]);
  const sha = git(["rev-parse", "HEAD"], cloneRemote(remoteDir, root, "inspect")).trim();
  const common = ["--config", configPath, "--output", "json"];
  return {
    root,
    logsDir,
    memoryFile,
    stateDir,
    forms: {
      file: [["restore", sha, ...common]],
      singleFile: (hubPath: string) => [["restore", sha, "--path", hubPath, ...common]],
      snapshot: [["restore", "default", "logs", "--from-snapshot", "latest", ...common]],
      destination: [
        ["restore", "default", "logs", "--from-commit", sha, ...common],
        ["restore", "default", "MEMORY.md", "--from-commit", sha, ...common]
      ]
    }
  };
}

// `link` is the path below logs/ that becomes a link, `target` what it points
// at below outside/, `written` the file below logs/ a restore would write
// through it. `dangling` is the text the destination restores already had for
// a dangling link, which their writability check still reports first.
const linkCases: Array<{
  label: string;
  link: string;
  target: string;
  files: string[];
  written: string;
  dangling?: boolean;
}> = [
  { label: "a link to an existing file", link: "z.md", target: "z.md", files: ["z.md"], written: "z.md" },
  {
    label: "a linked directory with an existing file",
    link: "sub",
    target: "dir",
    files: ["dir/deep.md"],
    written: "sub/deep.md"
  },
  {
    label: "a linked directory with a file not there yet",
    link: "sub",
    target: "dir",
    files: ["dir/other.md"],
    written: "sub/deep.md"
  },
  {
    label: "a linked directory above the parent of the target",
    link: "tree",
    target: "dir",
    files: ["dir/nest/leaf.md"],
    written: "tree/nest/leaf.md"
  },
  { label: "a dangling link", link: "z.md", target: "nowhere.md", files: [], written: "z.md", dangling: true }
];

for (const linkCase of linkCases) {
  for (const form of ["file", "singleFile", "destination", "snapshot"] as const) {
    test(`restore (${form} form) does not write through ${linkCase.label}`, (t: { skip: (reason: string) => void }) => {
      const ctx = setupRestore("restore-linked-target");
      const outside = path.join(ctx.root, "outside");
      fs.mkdirSync(path.join(outside, "dir"), { recursive: true });
      // The generation the snapshot form restores from, taken before any link.
      if (form === "snapshot") {
        runCli([...(ctx.forms.destination[0] as string[]), "--yes"]);
      }
      const snapshots = path.join(ctx.stateDir, "snapshots");
      const generations = () => (fs.existsSync(snapshots) ? listTree(snapshots) : []);
      const generationsBefore = generations();
      for (const file of linkCase.files) {
        writeText(path.join(outside, file), "outside\n");
      }
      // Sorts before the linked path, so a restore that stops late has
      // already overwritten it.
      writeText(path.join(ctx.logsDir, "a.md"), "local edit\n");
      writeText(path.join(ctx.logsDir, "extra.md"), "local only\n");
      const link = path.join(ctx.logsDir, linkCase.link);
      fs.rmSync(link, { recursive: true });
      try {
        fs.symlinkSync(path.join(outside, linkCase.target), link);
      } catch {
        t.skip("symlinks are not available on this platform");
        return;
      }
      const outsideBefore = listTree(outside);

      const forms = form === "singleFile" ? ctx.forms.singleFile(`logs/${linkCase.written}`) : ctx.forms[form];
      const args = forms[0] as string[];
      for (const extra of [["--dry-run"], ["--yes"]]) {
        const result = runCli([...args, ...extra], { expectFailure: true });
        assert.equal(result.status, 12, `${extra[0]}: ${result.stderr}`);
        if (linkCase.dangling && (form === "destination" || form === "snapshot")) {
          assert.ok(result.stderr.includes(`${link} is a symlink whose target does not exist`), result.stderr);
        } else {
          assert.ok(result.stderr.includes(`restore stopped: ${link} is a symbolic link`), result.stderr);
          assert.match(result.stderr, /Replace the link/);
        }
      }

      assert.deepEqual(listTree(outside), outsideBefore);
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      assert.equal(readText(path.join(ctx.logsDir, "a.md")), "local edit\n");
      assert.equal(readText(path.join(ctx.logsDir, "extra.md")), "local only\n");
      assert.deepEqual(generations(), generationsBefore);
    });
  }
}

for (const form of ["file", "destination"] as const) {
  test(`restore (${form} form) writes into configured sources that are links`, (t: {
    skip: (reason: string) => void;
  }) => {
    let ctx: ReturnType<typeof setupRestore>;
    try {
      ctx = setupRestore("restore-linked-source", { linkedSources: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") {
        throw error;
      }
      t.skip("symlinks are not available on this platform");
      return;
    }
    writeText(path.join(ctx.logsDir, "sub", "deep.md"), "local edit\n");
    writeText(ctx.memoryFile, "local edit\n");

    for (const args of ctx.forms[form]) {
      const result = runCli([...args, "--yes"]);
      assert.equal(result.status, 0, result.stderr);
    }

    assert.equal(readText(path.join(ctx.root, "real", "logs", "sub", "deep.md")), "hub deep\n");
    assert.equal(readText(path.join(ctx.root, "real", "MEMORY.md")), "hub memory\n");
    assert.equal(fs.lstatSync(ctx.logsDir).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(ctx.memoryFile).isSymbolicLink(), true);
  });
}

// A component the link check cannot look at is not taken for a plain one.
test("restore (file form) writes nothing when a directory on the way to a target cannot be searched", (t: {
  skip: (reason: string) => void;
}) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("a directory without permissions does not stop root");
    return;
  }
  const ctx = setupRestore("restore-unsearchable");
  writeText(path.join(ctx.logsDir, "a.md"), "local edit\n");
  const sub = path.join(ctx.logsDir, "sub");
  fs.chmodSync(sub, 0o000);
  try {
    const result = runCli([...(ctx.forms.file[0] as string[]), "--yes"], { expectFailure: true });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /EACCES/);
  } finally {
    fs.chmodSync(sub, 0o755);
  }
  assert.equal(readText(path.join(ctx.logsDir, "a.md")), "local edit\n");
});

test("restore (destination form) names a linked directory behind a read-only file, not its permissions", (t: {
  skip: (reason: string) => void;
}) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("a read-only file does not stop root");
    return;
  }
  const ctx = setupRestore("restore-linked-readonly");
  const link = path.join(ctx.logsDir, "sub");
  const outside = path.join(ctx.root, "outside");
  fs.renameSync(link, outside);
  try {
    fs.symlinkSync(outside, link);
  } catch {
    t.skip("symlinks are not available on this platform");
    return;
  }
  const target = path.join(outside, "deep.md");
  fs.chmodSync(target, 0o444);
  try {
    const result = runCli([...(ctx.forms.destination[0] as string[]), "--yes"], { expectFailure: true });
    assert.equal(result.status, 12, result.stderr);
    assert.match(result.stderr, /deep\.md is not writable\./);
    assert.ok(result.stderr.includes(`${link} is a symbolic link, so replace the link with a`), result.stderr);
    assert.doesNotMatch(result.stderr, /Fix the permissions/);
  } finally {
    fs.chmodSync(target, 0o644);
  }
});

// pull passes a configured source nested in another entry's source; restore
// refuses that layout, whichever entry claims the path.
for (const form of ["file", "destination"] as const) {
  test(`restore (${form} form) refuses a linked source nested in an earlier entry`, (t: {
    skip: (reason: string) => void;
  }) => {
    restoreIntoNestedSource(t, form);
  });
}

function restoreIntoNestedSource(t: { skip: (reason: string) => void }, form: "file" | "destination"): void {
  const root = createSandbox("restore-nested-source");
  const remoteDir = initBareRemote(root);
  const workspaceRoot = path.join(root, "workspace");
  const configPath = path.join(root, "config.json");
  const link = path.join(workspaceRoot, "notes", "sub");
  writeText(path.join(root, "real", "a.md"), "hub a\n");
  writeText(path.join(workspaceRoot, "notes", "n0.md"), "notes 0\n");
  try {
    fs.symlinkSync(path.join(root, "real"), link);
  } catch {
    t.skip("symlinks are not available on this platform");
    return;
  }
  writeProjectConfig(configPath, {
    rootDir: workspaceRoot,
    remoteUrl: remoteDir,
    branch: "main",
    repositorySubdir: "shared",
    stateDir: path.join(root, "state"),
    syncPaths: [
      { source: "notes", destination: "notes", kind: "directory" },
      { source: "notes/sub", destination: "notes/sub", kind: "directory" }
    ]
  });
  runCli(["run", "default", "--config", configPath, "--mode", "push", "--output", "json"]);
  const sha = git(["rev-parse", "HEAD"], cloneRemote(remoteDir, root, "inspect")).trim();

  const selected = form === "file" ? [sha] : ["default", "notes", "--from-commit", sha];
  const result = runCli(["restore", ...selected, "--config", configPath, "--yes", "--output", "json"], {
    expectFailure: true
  });

  assert.equal(result.status, 12, result.stderr);
  assert.ok(result.stderr.includes(`restore stopped: ${link} is a symbolic link`), result.stderr);
}
