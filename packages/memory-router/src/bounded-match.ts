// The one place that runs a pattern taken from a corpus file
// (`triggers.command_pattern`, `topics.yml` `patterns:`) against a text.
//
// V8 backtracks, so a short pattern can run practically for ever on a given
// text, and the gates run synchronously inside the hooks. `node:vm` with a
// timeout interrupts the match. The RegExp is compiled and run inside the
// timed script; source, flags and text enter the context as values, never as
// script source.
const vm = require('node:vm');
const { singleLine } = require('./debug');

const PATTERN_LIMIT_MS = 100;
const EVALUATION_LIMIT_MS = 1000;

// One context and one script for the whole process, created on first use: a
// long-running process (the MCP server) keeps nothing per call.
let sandbox: { script: any; context: any } | undefined;

// A pattern that ran out of time is reported once per process.
const reported = new Set<string>();

type PatternMatcher = (pattern: RegExp, text: string, label: string) => boolean;

// One matcher per gate evaluation: all its calls share one time budget. Once
// that is spent, every further call returns false without running anything.
// `label` names the pattern's topic or file in the stderr line and must not
// carry the text.
function createPatternMatcher(): PatternMatcher {
  let remainingMs = EVALUATION_LIMIT_MS;

  return (pattern, text, label) => {
    // The vm timeout takes whole, positive milliseconds.
    const timeout = Math.min(PATTERN_LIMIT_MS, Math.floor(remainingMs));
    if (timeout < 1) return false;

    sandbox ??= {
      script: new vm.Script('new RegExp(source, flags).test(text)'),
      context: vm.createContext(Object.create(null)),
    };
    const { script, context } = sandbox;
    context.source = pattern.source;
    context.flags = pattern.flags;
    context.text = text;

    const start = performance.now();
    try {
      const matched = script.runInContext(context, { timeout });
      remainingMs -= performance.now() - start;
      return matched;
    } catch (err: any) {
      if (err?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw err;
      const cutByBudget = timeout < PATTERN_LIMIT_MS;
      // A timer can fire a moment early: charge at least what was granted,
      // and a run cut by the budget itself leaves nothing.
      remainingMs = cutByBudget
        ? 0
        : remainingMs - Math.max(timeout, performance.now() - start);
      if (!reported.has(label)) {
        reported.add(label);
        const limit = cutByBudget
          ? `the ${EVALUATION_LIMIT_MS} ms budget of this evaluation`
          : `its ${PATTERN_LIMIT_MS} ms limit`;
        process.stderr.write(
          `memory-router: ${singleLine(label)} ran past ${limit}, treated as no match\n`,
        );
      }
      return false;
    } finally {
      context.text = '';
    }
  };
}

module.exports = { createPatternMatcher };
