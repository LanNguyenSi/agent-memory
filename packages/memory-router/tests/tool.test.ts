const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { loadMemoriesFromDir } = require('../src/memory/loader');
const { toolGate, isSafePattern } = require('../src/gates/tool');
const { resolve } = require('../src/router');

const fixturesDir = path.join(__dirname, 'fixtures', 'memories');

test('tool gate tolerates non-array triggers.tools from the liberal loader', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-router-tool-'));
  fs.writeFileSync(
    path.join(tmp, 'mapping-tools.md'),
    '---\nname: mapping\ndescription: x\ntype: feedback\ntriggers:\n  tools:\n    Bash: true\n---\nbody\n',
  );
  fs.writeFileSync(
    path.join(tmp, 'scalar-tools.md'),
    '---\nname: scalar\ndescription: x\ntype: feedback\ntriggers:\n  tools: Bash\n---\nbody\n',
  );
  fs.writeFileSync(
    path.join(tmp, 'array-tools.md'),
    '---\nname: ok\ndescription: x\ntype: feedback\ntriggers:\n  tools: [Bash]\n---\nbody\n',
  );
  try {
    const memories = loadMemoriesFromDir(tmp);
    assert.equal(
      memories.length,
      3,
      'loader does not validate triggers shape, all three load',
    );
    // Must not throw: this path runs synchronously in the
    // user-prompt-submit hook, where an exception kills memory context.
    const hits = toolGate.evaluate(
      { tool: { name: 'Bash', args: { command: 'ls' } } },
      memories,
    );
    assert.deepEqual(
      hits.map((h: GateHit) => h.memory.id),
      ['array-tools'],
      'non-array tools match nothing, well-formed memory still fires',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tool gate fires before Bash(git push --force) → destructive memory', () => {
  const memories = loadMemoriesFromDir(fixturesDir);
  const hits = resolve(
    {
      tool: {
        name: 'Bash',
        args: { command: 'git push --force origin master' },
      },
    },
    memories,
    { gates: [toolGate] },
  );

  const ids = hits.map((h: { memory: { id: string } }) => h.memory.id);
  assert.ok(
    ids.includes('feedback_force_push'),
    `expected force-push memory to fire, got: ${ids.join(', ')}`,
  );
});

test('tool gate silent on Bash(ls)', () => {
  const memories = loadMemoriesFromDir(fixturesDir);
  const hits = resolve(
    { tool: { name: 'Bash', args: { command: 'ls -la' } } },
    memories,
    { gates: [toolGate] },
  );
  assert.equal(hits.length, 0);
});

// --- Time limit on command_pattern -------------------------------------

// `(a|a)*$` passes the nested-quantifier screen and backtracks exponentially
// on this command. 28 characters keep an unlimited match in the range of
// seconds, so a missing limit fails these tests instead of hanging them.
const SLOW_PATTERN = '(a|a)*$';
const SLOW_COMMAND = `${'a'.repeat(28)}! git push`;

function commandMemory(id: string, pattern: string): Memory {
  return {
    id,
    path: `/corpus/${id}.md`,
    frontmatter: {
      name: id,
      description: 'x',
      type: 'feedback',
      triggers: { command_pattern: pattern },
    },
    body: 'body',
  };
}

function evaluateCommand(
  command: string,
  memories: Memory[],
): { ids: string[]; stderr: string; elapsedMs: number } {
  const write = process.stderr.write;
  let stderr = '';
  process.stderr.write = ((chunk: string) => {
    stderr += chunk;
    return true;
  }) as typeof process.stderr.write;
  const start = Date.now();
  try {
    const hits = toolGate.evaluate(
      { tool: { name: 'Bash', args: { command } } },
      memories,
    );
    return {
      ids: hits.map((h: GateHit) => h.memory.id),
      stderr,
      elapsedMs: Date.now() - start,
    };
  } finally {
    process.stderr.write = write;
  }
}

test('a command_pattern past its time limit is no match, later ones still run, and it is named once without the command', () => {
  const memories = [
    ...[1, 2, 3, 4, 5].map((n) => commandMemory(`slow_${n}`, SLOW_PATTERN)),
    commandMemory('normal', 'git push'),
  ];
  const first = evaluateCommand(SLOW_COMMAND, memories);
  assert.deepEqual(first.ids, ['normal']);
  assert.equal(
    first.stderr,
    [1, 2, 3, 4, 5]
      .map(
        (n) =>
          `memory-router: command_pattern in /corpus/slow_${n}.md ran past its 100 ms limit, treated as no match\n`,
      )
      .join(''),
  );
  const second = evaluateCommand(SLOW_COMMAND, memories);
  assert.deepEqual(second.ids, ['normal']);
  assert.equal(second.stderr, '');
});

test('one evaluation has a budget for all command_patterns: once spent nothing later matches, the next evaluation starts fresh', () => {
  const normal = commandMemory('normal', 'git push');
  const spent = evaluateCommand(SLOW_COMMAND, [
    ...Array.from({ length: 30 }, (_, n) =>
      commandMemory(`budget_${n}`, SLOW_PATTERN),
    ),
    normal,
  ]);
  assert.deepEqual(spent.ids, []);
  // 30 patterns at 100 ms each would take 3 s without the shared budget.
  assert.ok(spent.elapsedMs < 2500, `took ${spent.elapsedMs}ms`);
  assert.match(
    spent.stderr,
    /ran past the 1000 ms budget of this evaluation, treated as no match\n$/,
  );
  assert.deepEqual(evaluateCommand(SLOW_COMMAND, [normal]).ids, ['normal']);
});

test('the budget also counts matches that finish within their own limit', () => {
  // 22 characters cost this pattern some tens of milliseconds, so most runs
  // finish on their own; 100 of them are still far more than one budget.
  const command = `${'a'.repeat(22)}! git push`;
  const result = evaluateCommand(command, [
    ...Array.from({ length: 100 }, (_, n) =>
      commandMemory(`finishing_${n}`, SLOW_PATTERN),
    ),
    commandMemory('normal', 'git push'),
  ]);
  assert.ok(!result.ids.includes('normal'), 'budget spent, later patterns skipped');
  assert.ok(result.elapsedMs < 2500, `took ${result.elapsedMs}ms`);
});

test('the time limit keeps lookaround, backreference and anchoring semantics of a command_pattern', () => {
  const memories = [
    commandMemory('lookahead', 'git(?= push)'),
    commandMemory('lookbehind', '(?<=git )push'),
    commandMemory('backreference', '(\\w)\\1'),
    commandMemory('anchored_miss', '^push'),
    commandMemory('case_sensitive_miss', 'GIT'),
  ];
  assert.deepEqual(evaluateCommand('git push --all', memories).ids, [
    'lookahead',
    'lookbehind',
    'backreference',
  ]);
});

test('a nested-quantifier command_pattern is filtered out before it is run, also when it would match at once', () => {
  const result = evaluateCommand('xx', [commandMemory('nested', '(x+)+')]);
  assert.deepEqual(result.ids, []);
  assert.equal(
    result.stderr,
    'memory-router: rejected unsafe command_pattern in /corpus/nested.md\n',
  );
});
