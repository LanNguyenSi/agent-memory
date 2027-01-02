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
): { ids: string[]; stderr: string } {
  const write = process.stderr.write;
  let stderr = '';
  process.stderr.write = ((chunk: string) => {
    stderr += chunk;
    return true;
  }) as typeof process.stderr.write;
  try {
    const hits = toolGate.evaluate(
      { tool: { name: 'Bash', args: { command } } },
      memories,
    );
    return {
      ids: hits.map((h: GateHit) => h.memory.id),
      stderr,
    };
  } finally {
    process.stderr.write = write;
  }
}

// The budget is charged from `performance.now()`. The tests below replace that
// clock, so that what a run costs does not depend on the speed of the machine;
// the timeout of each single pattern stays real.
const SPENT_LINE =
  'memory-router: the 1000 ms pattern budget of this evaluation is spent, later patterns of it are not run\n';

function timedOutLine(id: string): string {
  return `memory-router: command_pattern in /corpus/${id}.md ran past its time limit, treated as no match\n`;
}

function slowMemories(prefix: string, count: number): Memory[] {
  return Array.from({ length: count }, (_, n) =>
    commandMemory(`${prefix}_${n}`, SLOW_PATTERN),
  );
}

test('a command_pattern past its time limit is no match, later ones still run, and it is named once without the command', (t: any) => {
  // A stopped clock: a timed-out run costs exactly its limit.
  t.mock.method(performance, 'now', () => 0);
  const memories = [
    ...slowMemories('slow', 5),
    commandMemory('normal', 'git push'),
  ];
  const first = evaluateCommand(SLOW_COMMAND, memories);
  assert.deepEqual(first.ids, ['normal']);
  assert.equal(
    first.stderr,
    [0, 1, 2, 3, 4].map((n) => timedOutLine(`slow_${n}`)).join(''),
  );
  const second = evaluateCommand(SLOW_COMMAND, memories);
  assert.deepEqual(second.ids, ['normal']);
  assert.equal(second.stderr, '');
});

test('one evaluation has a budget for all command_patterns: once spent nothing later runs, one line says so, the next evaluation starts fresh', (t: any) => {
  t.mock.method(performance, 'now', () => 0);
  const normal = commandMemory('normal', 'git push');
  const spent = evaluateCommand(SLOW_COMMAND, [
    ...slowMemories('budget', 12),
    normal,
  ]);
  assert.deepEqual(spent.ids, []);
  assert.equal(
    spent.stderr,
    Array.from({ length: 10 }, (_, n) => timedOutLine(`budget_${n}`)).join('') +
      SPENT_LINE,
  );
  assert.deepEqual(evaluateCommand(SLOW_COMMAND, [normal]).ids, ['normal']);
});

test('the budget also counts matches that finish within their own limit', (t: any) => {
  // Every reading is 300 ms after the one before: each run costs 300 ms.
  let now = 0;
  t.mock.method(performance, 'now', () => (now += 300));
  const result = evaluateCommand(
    'git push',
    [1, 2, 3, 4, 5].map((n) => commandMemory(`finishing_${n}`, 'git push')),
  );
  assert.deepEqual(result.ids, [
    'finishing_1',
    'finishing_2',
    'finishing_3',
    'finishing_4',
  ]);
  assert.equal(result.stderr, SPENT_LINE);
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
