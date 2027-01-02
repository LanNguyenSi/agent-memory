const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const fixturesDir = path.join(__dirname, 'fixtures', 'memories');
const distDir = path.join(__dirname, '..', 'dist', 'hooks');

// Preload that turns one dist/router.js export into a thrower whose Error
// message carries the marker phrase; see that file for why the two defensive
// catches in the hooks can only be reached through such a seam.
const PRELOAD = path.join(__dirname, 'fixtures', 'stub-router-preload.cjs');

// Only ever appears inside a thrown error's message (or, for the malformed
// payload cases, inside the payload itself); a leak into stderr means the catch
// printed the message instead of the error summary.
const MARKER = 'PROMPT-MARKER-xyz';

interface RunOptions {
  /** Extra node CLI args, prepended before the script path (e.g. --require). */
  nodeArgs?: string[];
  /** Extra env, applied on top of the hermetic base below. */
  env?: Record<string, string>;
}

function runHook(
  script: string,
  input: unknown,
  opts: RunOptions = {},
): { stdout: string; stderr: string; code: number } {
  // A string input is fed through raw: the malformed-payload cases below must
  // reach JSON.parse inside the hook, which JSON.stringify would undo.
  const payload = typeof input === 'string' ? input : JSON.stringify(input);
  const res = spawnSync(
    'node',
    [...(opts.nodeArgs ?? []), path.join(distDir, script)],
    {
      input: payload,
      env: {
        ...process.env,
        MEMORY_ROUTER_DIR: fixturesDir,
        ...(opts.env ?? {}),
      },
      encoding: 'utf8',
    },
  );
  return {
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    code: res.status ?? -1,
  };
}

test('user-prompt-submit emits hookSpecificOutput.additionalContext for a topic hit', () => {
  const { stdout, code } = runHook('user-prompt-submit.js', {
    prompt: 'merge PR 42',
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.ok(parsed.hookSpecificOutput);
  assert.equal(parsed.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(parsed.hookSpecificOutput.additionalContext, /Stacked PR base/);
  assert.match(
    parsed.hookSpecificOutput.additionalContext,
    /retarget its base to master/,
  );
  // The hook resolves through resolveBlended. This fixtures dir
  // has no `.memory-router` index, so the semantic path contributes
  // nothing and resolveBlended must degrade to EXACTLY the old sync-only
  // topic-only score (flat 1.00), a post-hoc fix: an earlier version of
  // resolveBlended kept applying the topic-boost/recency/type modifiers
  // even in this degraded case, which is the "identical to today's
  // topic-only degradation" acceptance criterion this pins (see
  // src/router.ts, tests/blend.test.ts's degradation-pinning test).
  assert.match(
    parsed.hookSpecificOutput.additionalContext,
    /topic · 1\.00/,
    'degraded (no index/provider) topic hits must render the exact pre-blend flat 1.00 score',
  );
});

test('user-prompt-submit emits no stdout when no hits', () => {
  const { stdout, code } = runHook('user-prompt-submit.js', {
    prompt: 'rename this variable to fooBar',
  });
  assert.equal(code, 0);
  assert.equal(stdout, '');
});

// The preload makes the resolver throw, so a prompt that reaches it leaves the
// "memory resolution failed" line: its absence proves that no resolution, and
// with it no embedding request, was started.
test('user-prompt-submit: a background-task notification is not resolved, a typed prompt quoting one is', () => {
  const block =
    '<task-notification>\n<status>completed</status>\n<summary>merge PR 42</summary>\n</task-notification>';
  const rows: Array<[name: string, prompt: string | undefined, resolved: boolean]> = [
    ['notification', block, false],
    ['notification with surrounding whitespace', `\n  ${block}\n`, false],
    ['text before the block', `merge PR 42\n${block}`, true],
    ['text after the block', `${block}\nmerge PR 42`, true],
    ['opening tag only', '<task-notification> merge PR 42', true],
    ['closing tag only', 'merge PR 42 </task-notification>', true],
    ['another tag before the block', `<b>merge</b> ${block}`, true],
    ['another tag after the block', `${block} <b>merge</b>`, true],
    ['longer opening tag name', block.replace('<task-notification>', '<task-notification-log>'), true],
    ['closing tag without the slash', block.replace('</task', '<task'), true],
    ['text between two blocks', `${block} merge PR 42 ${block}`, false],
    ['payload without a prompt', undefined, true],
  ];
  for (const [name, prompt, resolved] of rows) {
    const { stdout, stderr, code } = runHook(
      'user-prompt-submit.js',
      { prompt },
      {
        nodeArgs: ['--require', PRELOAD],
        env: { MEMORY_ROUTER_TEST_STUB_EXPORT: 'resolveBlended' },
      },
    );
    assert.equal(code, 0, name);
    assert.equal(stdout, '', name);
    if (resolved) assert.match(stderr, /memory resolution failed/, name);
    else assert.equal(stderr, '', name);
  }
});

test('user-prompt-submit: without a memory directory every payload is a silent no-op, a null one included', () => {
  for (const payload of [{ prompt: 'merge PR 42' }, null]) {
    const res = runHook('user-prompt-submit.js', payload, { env: { MEMORY_ROUTER_DIR: '' } });
    assert.deepEqual(res, { stdout: '', stderr: '', code: 0 }, JSON.stringify(payload));
  }
});

test('pre-tool-use emits hookSpecificOutput for git push --force', () => {
  const { stdout, code } = runHook('pre-tool-use.js', {
    tool_name: 'Bash',
    tool_input: { command: 'git push --force origin master' },
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(
    parsed.hookSpecificOutput.additionalContext,
    /No force-push to shared branches/,
  );
});

test('pre-tool-use emits no stdout for Bash(ls)', () => {
  const { stdout, code } = runHook('pre-tool-use.js', {
    tool_name: 'Bash',
    tool_input: { command: 'ls -la' },
  });
  assert.equal(code, 0);
  assert.equal(stdout, '');
});

// --- stderr hygiene on the prompt/tool-input path (src/error-summary.ts) -----
//
// Three catches, three lines, one rule: name the error class (plus its code when
// it carries one) and never the message, because every error reachable here
// arrives with the prompt or the tool input in flight. An SQLite FTS message
// quotes back the phrase it was given, and that phrase is built from the prompt;
// a JSON.parse SyntaxError quotes the stdin payload, i.e. the prompt or the tool
// input itself. The hook's stderr is collected next to the transcript, so
// echoing a message copied that text into the log.

// Premise check for the malformed-payload cases: the payload must actually make
// JSON.parse throw with the marker inside the message, or the assertion below
// would pass for the wrong reason (a V8 message-format change would otherwise
// silently turn this into a no-op).
function assertPayloadCarriesMarker(payload: string): void {
  let message = '';
  try {
    JSON.parse(payload);
  } catch (err: unknown) {
    message = err instanceof Error ? err.message : String(err);
  }
  assert.ok(
    message.includes(MARKER),
    `test premise broken: JSON.parse of ${JSON.stringify(payload)} does not put ${MARKER} in its message, got ${JSON.stringify(message)}`,
  );
}

test('user-prompt-submit: a resolver failure names the error class and code, never the message', () => {
  const { stdout, stderr, code } = runHook(
    'user-prompt-submit.js',
    { prompt: 'merge PR 42' },
    {
      nodeArgs: ['--require', PRELOAD],
      env: {
        MEMORY_ROUTER_TEST_STUB_EXPORT: 'resolveBlended',
        MEMORY_ROUTER_TEST_STUB_MARKER: MARKER,
      },
    },
  );
  assert.match(
    stderr,
    /memory-router: memory resolution failed, no context injected: RouterFailure \(SQLITE_ERROR\)/,
  );
  assert.ok(
    !stderr.includes(MARKER),
    `the resolver error message leaked into stderr: ${JSON.stringify(stderr)}`,
  );
  assert.ok(
    !stderr.includes('if the embedding provider or model changed'),
    `a non-provenance error must not print the rebuild hint: ${JSON.stringify(stderr)}`,
  );
  // The failure still degrades instead of blocking the prompt.
  assert.equal(code, 0);
  assert.equal(stdout, '', 'no hits to inject after the failed resolution');
});

test('user-prompt-submit: an index provenance mismatch appends the fixed rebuild hint with the memory dir', () => {
  const { stdout, stderr, code } = runHook(
    'user-prompt-submit.js',
    { prompt: 'merge PR 42' },
    {
      nodeArgs: ['--require', PRELOAD],
      env: {
        MEMORY_ROUTER_TEST_STUB_EXPORT: 'resolveBlended',
        MEMORY_ROUTER_TEST_STUB_MARKER: MARKER,
        MEMORY_ROUTER_TEST_STUB_PROVENANCE: '1',
      },
    },
  );
  assert.match(
    stderr,
    /memory-router: memory resolution failed, no context injected: IndexProvenanceMismatchError; if the embedding provider or model changed, run `memory-router index \/.*` to rebuild\n/,
  );
  assert.ok(
    stderr.includes(`memory-router index ${fixturesDir}\` to rebuild`),
    `expected the hint to name the hook's own memory dir (${fixturesDir}): ${JSON.stringify(stderr)}`,
  );
  assert.ok(
    !stderr.includes(MARKER),
    `the provenance error message leaked into stderr: ${JSON.stringify(stderr)}`,
  );
  assert.equal(code, 0);
  assert.equal(stdout, '', 'the hint does not change the degraded no-inject contract');
});

test('user-prompt-submit: a pre-resolver failure names the error class, never the stdin payload it failed to parse', () => {
  // Not JSON at all: V8's SyntaxError message quotes the offending input, which
  // is exactly the prompt payload.
  const payload = MARKER;
  assertPayloadCarriesMarker(payload);
  const { stderr, code } = runHook('user-prompt-submit.js', payload);
  assert.match(stderr, /^memory-router user-prompt-submit failed: SyntaxError\n/);
  assert.ok(
    !stderr.includes(MARKER),
    `the stdin payload leaked into stderr: ${JSON.stringify(stderr)}`,
  );
  assert.equal(code, 1);
});

test('pre-tool-use: a pre-resolver failure names the error class, never the tool input it failed to parse', () => {
  const payload = MARKER;
  assertPayloadCarriesMarker(payload);
  const { stderr, code } = runHook('pre-tool-use.js', payload);
  assert.match(stderr, /^memory-router pre-tool-use failed: SyntaxError\n/);
  assert.ok(
    !stderr.includes(MARKER),
    `the stdin payload leaked into stderr: ${JSON.stringify(stderr)}`,
  );
  assert.equal(code, 1);
});

// A pattern of the corpus that backtracks without end (it passes the
// nested-quantifier screen) must not stall a hook. The spawn timeout bounds
// the test should the limit be missing.
const ENDLESS_TEXT = `${'a'.repeat(60)}! shipit`;

function runHookOnEndlessCorpus(
  script: string,
  files: Record<string, string>,
  input: unknown,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-router-slow-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    const res = spawnSync('node', [path.join(distDir, script)], {
      input: JSON.stringify(input),
      env: { ...process.env, MEMORY_ROUTER_DIR: dir },
      encoding: 'utf8',
      timeout: 20_000,
    });
    return { ...res, dir };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function endlessMemory(name: string, extra: string): string {
  return `---\nname: ${name}\ndescription: ${name}\ntype: feedback\n${extra}\n---\nbody of ${name}\n`;
}

test('user-prompt-submit: an endless topics.yml pattern is cut off and the normal topic is still injected', () => {
  const res = runHookOnEndlessCorpus(
    'user-prompt-submit.js',
    {
      'topics.yml':
        "- name: slow\n  patterns:\n    - '(a|a)*$'\n- name: shipping\n  patterns:\n    - 'shipit'\n",
      'normal.md': endlessMemory('Normal topic memory', 'topics: [shipping]'),
    },
    { prompt: ENDLESS_TEXT },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Normal topic memory/);
  assert.match(
    res.stderr,
    /memory-router: topics\.yml: topic 'slow' pattern "\(a\|a\)\*\$" ran past its 100 ms limit/,
  );
  assert.ok(!res.stderr.includes('aaaa'), res.stderr);
});

test('pre-tool-use: an endless command_pattern is cut off and the next memory is still injected', () => {
  const res = runHookOnEndlessCorpus(
    'pre-tool-use.js',
    {
      'a_slow.md': endlessMemory(
        'Slow pattern memory',
        "triggers:\n  command_pattern: '(a|a)*$'",
      ),
      'b_normal.md': endlessMemory(
        'Normal command memory',
        'triggers:\n  command_pattern: shipit',
      ),
    },
    { tool_name: 'Bash', tool_input: { command: ENDLESS_TEXT } },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Normal command memory/);
  assert.ok(!res.stdout.includes('Slow pattern memory'), res.stdout);
  assert.equal(
    res.stderr,
    `memory-router: command_pattern in ${path.join(res.dir, 'a_slow.md')} ran past its 100 ms limit, treated as no match\n`,
  );
});
