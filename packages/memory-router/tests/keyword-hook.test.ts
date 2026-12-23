// Hook-level contract for the keyword path: with MEMORY_ROUTER_KEYWORD=off
// the UserPromptSubmit hook's stdout (and stderr) must be BYTE-IDENTICAL to
// the same hook with the path on but no keyword match. In this fixture every
// semantic candidate is below the floor, so both runs inject nothing although
// one memory shares a topic word with the prompt. With a keyword match and
// the path on, exactly the keyword-admitted memory is injected.
//
// No network: every prompt is a query-cache hit (the vectors below were
// seeded into the index by this file), so the hook never embeds.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const { openIndex } = require('../src/embed/index-store');
const { rebuildIndex, indexPath } = require('../src/embed/indexer');

const MODEL = 'text-embedding-3-small';
const distDir = path.join(__dirname, '..', 'dist', 'hooks');

const NO_MATCH_PROMPT = 'please review and merge this PR';
const MATCH_PROMPT = 'please review and merge this PR 4e7729ab';

function dir2(c: number): number[] {
  const v = new Array(1536).fill(0);
  v[0] = c;
  v[1] = Math.sqrt(1 - c * c);
  return v;
}

function stubFetchOk(): () => void {
  const orig = (globalThis as { fetch?: typeof fetch }).fetch;
  (globalThis as { fetch: typeof fetch }).fetch = (async (
    _url: string,
    init?: { body?: string },
  ) => {
    const body = JSON.parse(init?.body ?? '{}') as { input: string[] };
    const data = body.input.map((_t, idx) => {
      const v = new Array(1536).fill(0);
      v[0] = 0.1;
      v[1] = 0.9;
      return { embedding: v, index: idx };
    });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ data }),
      text: async () => '',
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return () => {
    if (orig) (globalThis as { fetch: typeof fetch }).fetch = orig;
  };
}

function runHook(
  dir: string,
  prompt: string,
  keywordEnv: Record<string, string> | undefined,
): { stdout: string; stderr: string; code: number } {
  const res = spawnSync('node', [path.join(distDir, 'user-prompt-submit.js')], {
    input: JSON.stringify({ prompt }),
    env: {
      ...process.env,
      MEMORY_ROUTER_DIR: dir,
      OPENAI_API_KEY: 'sk-test-not-real',
      MEMORY_ROUTER_EMBED_PROVIDER: 'openai',
      MEMORY_ROUTER_EMBED_MODEL: MODEL,
      MEMORY_ROUTER_BLEND_MIN_SEMANTIC: '0.99',
      MEMORY_ROUTER_KEYWORD: 'on',
      ...(keywordEnv ?? {}),
    },
    encoding: 'utf8',
  });
  return { stdout: res.stdout ?? '', stderr: res.stderr ?? '', code: res.status ?? -1 };
}

test('keyword path is off-switch byte-identical at the hook boundary and a topic match alone injects nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-router-keyword-hook-'));
  const savedEnv: Record<string, string | undefined> = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    MEMORY_ROUTER_EMBED_PROVIDER: process.env.MEMORY_ROUTER_EMBED_PROVIDER,
    MEMORY_ROUTER_EMBED_MODEL: process.env.MEMORY_ROUTER_EMBED_MODEL,
  };
  process.env.OPENAI_API_KEY = 'sk-test-not-real';
  process.env.MEMORY_ROUTER_EMBED_PROVIDER = 'openai';
  process.env.MEMORY_ROUTER_EMBED_MODEL = MODEL;
  const restoreEnv = () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const restore = stubFetchOk();
  try {
    fs.writeFileSync(
      path.join(dir, 'task-memory.md'),
      '---\nname: Task memory 4e7729ab\ndescription: task tracker note\ntype: reference\n---\n\ncarry task 4e7729ab across branches\n',
    );
    fs.writeFileSync(
      path.join(dir, 'workflow-memory.md'),
      '---\nname: Stacked PR base\ndescription: stacked branch base rules\ntype: reference\ntopics: [workflow]\n---\n\nretarget its base to master after landing\n',
    );
    await rebuildIndex(dir);

    // Seed the query cache so the hook resolves both prompts without any
    // embedding HTTP call, and pin every document vector near-orthogonal
    // to the query so the semantic path is silent (everything below the
    // pinned 0.99 floor).
    const store = openIndex({
      path: indexPath(dir),
      meta: { provider: 'openai', model: MODEL },
      cache: { model: MODEL, capacity: 10 },
    });
    try {
      for (const p of [NO_MATCH_PROMPT, MATCH_PROMPT]) store.putCachedQuery(p, dir2(1));
      for (const e of store.listEntries()) {
        store.upsert(e.id, e.mtime, MODEL, dir2(0.1));
      }
    } finally {
      store.close();
    }

    // (a) off vs on-without-any-keyword-match: byte-identical stdout+stderr.
    const off = runHook(dir, NO_MATCH_PROMPT, { MEMORY_ROUTER_KEYWORD: 'off' });
    const onNoMatch = runHook(dir, NO_MATCH_PROMPT, { MEMORY_ROUTER_KEYWORD: 'on' });
    assert.equal(off.code, 0);
    assert.equal(onNoMatch.code, 0);
    assert.equal(
      off.stdout,
      onNoMatch.stdout,
      'hook stdout must be byte-identical between MEMORY_ROUTER_KEYWORD=off and an on-run with no keyword match',
    );
    assert.equal(
      off.stderr,
      onNoMatch.stderr,
      'hook stderr must be byte-identical too',
    );
    // (b) the search ran and found nothing above the floor: the workflow
    // memory matches by topic only and must not be injected.
    assert.equal(off.stdout, '');

    // (c) sanity that the path is actually live when on: the id token
    // in the prompt admits the task memory, and only that one.
    const onMatch = runHook(dir, MATCH_PROMPT, { MEMORY_ROUTER_KEYWORD: 'on' });
    assert.equal(onMatch.code, 0);
    assert.notEqual(onMatch.stdout, off.stdout, 'the keyword match must change the ON output');
    const parsedOn = JSON.parse(onMatch.stdout) as {
      hookSpecificOutput: { additionalContext: string };
    };
    const ctxOn = parsedOn.hookSpecificOutput.additionalContext;
    assert.match(ctxOn, /Task memory 4e7729ab/);
    // The hook renders "<gate> · <score>" per block (reasons are an API
    // surface, not injected text), so the distinguishable gate label is
    // what the hook output can and must show.
    assert.match(ctxOn, /keyword · \d/);
    assert.ok(!ctxOn.includes('Stacked PR base'), 'no topic-only memory next to it');
  } finally {
    restore();
    restoreEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
